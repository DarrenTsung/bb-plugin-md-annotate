import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useBbContext, useRealtime, useRpc } from "@bb/plugin-sdk/app";
import type { PluginFileOpenerProps } from "@bb/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { Annotation, AnnotateSource, FileState } from "../types";
import { normalizeLineEndings } from "../textNormalize.js";
import { isPendingAnnotation, pendingAnnotationBadge, reviewAnnotationsButton } from "../review.js";
import { renderMarkdown } from "./markdown.js";
import { applyHighlights, flashHighlight } from "./highlight.js";
import { useTextSelection } from "./useTextSelection.js";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

const POLL_MS = 15_000;

function sourceKey(source: AnnotateSource): string {
  return JSON.stringify(source);
}

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);

/** The submit shortcut, shown inside the Comment buttons. */
const SubmitKeys = () => (
  <span className="btn-kbd" aria-label={IS_MAC ? "Command Enter" : "Control Enter"}>
    <kbd>{IS_MAC ? "⌘" : "Ctrl"}</kbd>
    <kbd>↵</kbd>
  </span>
);

// ---------------------------------------------------------------------------
// Selection popover
// ---------------------------------------------------------------------------

function SelectionPopover(props: {
  /** Selection rect in doc coordinates (relative to the scroll content). */
  selectionTop: number;
  selectionBottom: number;
  selectionLeft: number;
  selectedText: string;
  scrollRef: React.RefObject<HTMLElement | null>;
  onSubmit: (text: string) => Promise<boolean>;
  onCancel: () => void;
  busy: boolean;
}) {
  const { selectionTop, selectionBottom, selectionLeft, selectedText, scrollRef, onSubmit, onCancel, busy } = props;
  const [text, setText] = useState("");
  const popoverRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; below: boolean } | null>(null);

  // autoFocus fires while the popover is still visibility: hidden (before the
  // placement pass), and a hidden element silently refuses focus — so focus
  // explicitly once it is placed.
  useEffect(() => {
    if (pos) textareaRef.current?.focus();
  }, [pos !== null]);

  // Place the popover BELOW the selected text so it never covers what the
  // user is commenting on. Flip above when there is no room below, and clamp
  // horizontally to the visible scroll area.
  useLayoutEffect(() => {
    const el = popoverRef.current;
    const scroll = scrollRef.current;
    if (!el || !scroll) return;
    const GAP = 10;
    const h = el.offsetHeight;
    const w = el.offsetWidth;
    const visibleTop = scroll.scrollTop;
    const visibleBottom = scroll.scrollTop + scroll.clientHeight;
    const visibleLeft = scroll.scrollLeft;
    const visibleRight = scroll.scrollLeft + scroll.clientWidth;

    let top = selectionBottom + GAP;
    let below = true;
    if (top + h > visibleBottom && selectionTop - h - GAP >= visibleTop) {
      top = selectionTop - h - GAP;
      below = false;
    }
    top = Math.max(visibleTop + 4, top);
    const left = Math.min(
      Math.max(selectionLeft, visibleLeft + 8),
      Math.max(visibleLeft + 8, visibleRight - w - 8),
    );
    setPos({ top, left, below });
  }, [selectionTop, selectionBottom, selectionLeft, scrollRef]);

  return (
    <div
      ref={popoverRef}
      className={`annotation-popover${pos ? (pos.below ? " caret-down" : " caret-up") : ""}`}
      style={pos ? { top: pos.top, left: Math.max(0, pos.left) } : { top: 0, left: 0, visibility: "hidden" }}
    >
      <div className="annotation-popover-title">Comment on selection</div>
      <div className="annotation-popover-selected" title={selectedText}>
        “{selectedText.length > 50 ? selectedText.slice(0, 47) + "..." : selectedText}”
      </div>
      <textarea
        ref={textareaRef}
        className="annotation-textarea"
        placeholder="Add a comment…"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && text.trim()) {
            void onSubmit(text);
          }
        }}
      />
      <div className="annotation-popover-actions">
        <button type="button" className="btn btn-secondary btn-sm" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busy || !text.trim()}
          onClick={() => void onSubmit(text)}
        >
          {busy ? "Sending…" : "Comment"}
          {!busy && <SubmitKeys />}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Comment thread / sidebar item
// ---------------------------------------------------------------------------

function formatTime(iso: string): string {
  const d = new Date(iso);
  const diff = Date.now() - d.getTime();
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/**
 * Lightweight inline markdown renderer for comment text (ported from the
 * original md-annotate ThreadComments): fenced code blocks, inline code,
 * bold, italic, line breaks. HTML is escaped first.
 */
export function renderCommentMarkdown(text: string): string {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const blocks: string[] = [];
  const withPlaceholders = text.replace(/```(\w*)\n([\s\S]*?)```/g, (_m, _lang, code) => {
    blocks.push(`<pre><code>${esc(code.replace(/\n$/, ""))}</code></pre>`);
    return `\x00BLOCK${blocks.length - 1}\x00`;
  });

  return withPlaceholders
    .split(/(\x00BLOCK\d+\x00)/)
    .map((part) => {
      const blockMatch = part.match(/^\x00BLOCK(\d+)\x00$/);
      if (blockMatch) return blocks[parseInt(blockMatch[1], 10)];
      return esc(part)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
        .replace(/\*(.+?)\*/g, "<em>$1</em>")
        .replace(/\n/g, "<br>");
    })
    .join("");
}

const CheckIcon = (props: { size?: number; className?: string }) => (
  <svg
    className={props.className}
    width={props.size ?? 16}
    height={props.size ?? 16}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
  </svg>
);

function ReplyForm(props: {
  onSubmit: (text: string) => void;
  busy: boolean;
  autoFocus?: boolean;
}) {
  const { onSubmit, busy, autoFocus } = props;
  const [text, setText] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!autoFocus) return;
    // Don't steal focus from another textarea/input the user is typing in.
    const active = document.activeElement;
    if (active && (active.tagName === "TEXTAREA" || active.tagName === "INPUT")) return;
    textareaRef.current?.focus();
  }, [autoFocus]);

  const submit = () => {
    if (!text.trim() || busy) return;
    onSubmit(text.trim());
    setText("");
  };

  return (
    <form
      className="comment-form"
      onSubmit={(e) => {
        e.preventDefault();
        e.stopPropagation();
        submit();
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <textarea
        ref={textareaRef}
        className="comment-textarea"
        placeholder="Reply..."
        value={text}
        rows={2}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <div className="comment-form-actions">
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !text.trim()}>
          Comment
          <SubmitKeys />
        </button>
      </div>
    </form>
  );
}

/** The one-line summary a resolved thread collapses to: check, quote, meta. */
function ResolvedCollapsedBody({ annotation: a }: { annotation: Annotation }) {
  const quote = a.selectedText.length > 40 ? a.selectedText.slice(0, 37) + "..." : a.selectedText;
  const firstUserComment = a.comments.find((c) => c.author === "user");
  const firstMessage = firstUserComment?.text ?? "";
  const truncatedMessage =
    firstMessage.length > 80 ? firstMessage.slice(0, 77) + "..." : firstMessage;
  const lastComment = a.comments[a.comments.length - 1];
  const updatedAt = lastComment?.createdAt ?? a.comments[0]?.createdAt;
  return (
    <>
      <div className="collapsed-top">
        <CheckIcon className="collapsed-check" size={14} />
        <span className="collapsed-quote" title={a.selectedText}>
          {quote}
        </span>
        <span className="collapsed-meta">
          {a.comments.length} {a.comments.length === 1 ? "msg" : "msgs"}
          {updatedAt && <> · {formatTime(updatedAt)}</>}
        </span>
      </div>
      {truncatedMessage && <div className="collapsed-message">{truncatedMessage}</div>}
    </>
  );
}

function CommentCard(props: {
  annotation: Annotation;
  active: boolean;
  /** Show the full thread without entering focused mode — the top search match. */
  forceOpen?: boolean;
  onActivate: () => void;
  onDeactivate: () => void;
  onQuoteClick: () => void;
  onResolveToggle: (a: Annotation, resolved: boolean) => void;
  onDelete: (a: Annotation) => void;
  onReply: (a: Annotation, text: string) => Promise<boolean>;
  busy: boolean;
}) {
  const {
    annotation: a,
    active,
    forceOpen,
    onActivate,
    onDeactivate,
    onQuoteClick,
    onResolveToggle,
    onDelete,
    onReply,
    busy,
  } = props;

  const isResolved = a.status === "resolved";
  const pending = isPendingAnnotation(a);
  const expanded = active || !!forceOpen;

  // Resolved threads collapse to a one-line summary unless open.
  if (isResolved && !expanded) {
    return (
      <div
        className="comment-thread resolved collapsed"
        data-annotation-id={a.id}
        tabIndex={0}
        onClick={onActivate}
      >
        <ResolvedCollapsedBody annotation={a} />
      </div>
    );
  }

  return (
    <div
      className={`comment-thread ${active ? "active" : ""} ${isResolved ? "resolved" : ""} ${a.stale ? "stale" : ""} ${a.working ? "working" : ""}`}
      data-annotation-id={a.id}
      tabIndex={0}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button, textarea, a")) return;
        if (active) onDeactivate();
        else onActivate();
      }}
    >
      <div className="thread-icons">
        {isResolved && (
          <button
            type="button"
            className="thread-icon-btn thread-collapse"
            title="Collapse"
            onClick={(e) => {
              e.stopPropagation();
              onDeactivate();
            }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 6.5L8 10.5L12 6.5" />
            </svg>
          </button>
        )}
        <button
          type="button"
          className={`thread-icon-btn ${isResolved ? "thread-unresolve" : "thread-resolve"}`}
          title={isResolved ? "Reopen" : "Resolve"}
          disabled={busy}
          onClick={(e) => {
            e.stopPropagation();
            onResolveToggle(a, !isResolved);
          }}
        >
          <CheckIcon size={16} />
        </button>
        <button
          type="button"
          className="thread-icon-btn thread-delete"
          title="Delete"
          disabled={busy}
          onClick={(e) => {
            e.stopPropagation();
            onDelete(a);
          }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
            <path d="M11 1.5v1h3.5a.5.5 0 0 1 0 1h-.538l-.853 10.66A2 2 0 0 1 11.115 16h-6.23a2 2 0 0 1-1.994-1.84L2.038 3.5H1.5a.5.5 0 0 1 0-1H5v-1A1.5 1.5 0 0 1 6.5 0h3A1.5 1.5 0 0 1 11 1.5m-5 0v1h4v-1a.5.5 0 0 0-.5-.5h-3a.5.5 0 0 0-.5.5M4.5 5.029l.5 8.5a.5.5 0 1 0 .998-.06l-.5-8.5a.5.5 0 1 0-.998.06m6.53-.528a.5.5 0 0 0-.528.47l-.5 8.5a.5.5 0 0 0 .998.058l.5-8.5a.5.5 0 0 0-.47-.528M8 4.5a.5.5 0 0 0-.5.5v8.5a.5.5 0 0 0 1 0V5a.5.5 0 0 0-.5-.5" />
          </svg>
        </button>
      </div>

      {(() => {
        // Inactive cards stay compact: first and last comment only, with the
        // hidden middle summarized as a clickable "⋯ N more". Active shows all.
        const visible =
          expanded || a.comments.length <= 2
            ? a.comments
            : [a.comments[0], a.comments[a.comments.length - 1]];
        const hiddenCount = a.comments.length - visible.length;
        return (
          <div className="thread-comments">
            {visible.map((c, index) => (
              <div key={c.id} className="thread-comment-slot">
                {index === 1 && hiddenCount > 0 && (
                  <button
                    type="button"
                    className="thread-gap"
                    onClick={(e) => {
                      e.stopPropagation();
                      onActivate();
                    }}
                  >
                    ⋯ {hiddenCount} more {hiddenCount === 1 ? "comment" : "comments"}
                  </button>
                )}
                <div
                  className={`thread-comment ${c.author === "agent" ? "claude-comment" : "user-comment"}`}
                >
                  <div className="comment-header">
                    <span className="comment-author">{c.author === "agent" ? "Agent" : "You"}</span>
                    <span className="comment-time">{formatTime(c.createdAt)}</span>
                    {index === 0 && a.working && (
                      <span className="working-dot" title="The agent is working on this" />
                    )}
                    {index === 0 && !a.working && pending && (
                      <span className="pending-dot" title="Waiting for the agent" />
                    )}
                  </div>
                  {index === 0 && (
                    <blockquote
                      className="comment-quote"
                      title="Flash the highlighted text"
                      onClick={(e) => {
                        e.stopPropagation();
                        onQuoteClick();
                      }}
                    >
                      {!expanded && a.selectedText.length > 60
                        ? a.selectedText.slice(0, 57) + "..."
                        : a.selectedText}
                    </blockquote>
                  )}
                  <div
                    className={`comment-text${expanded ? "" : " clamped"}`}
                    dangerouslySetInnerHTML={{ __html: renderCommentMarkdown(c.text) }}
                  />
                </div>
              </div>
            ))}
            {a.working && (
              <div
                className="thread-comment claude-comment typing-indicator"
                aria-label="Agent is typing"
              >
                <div className="typing-dots">
                  <span />
                  <span />
                  <span />
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {active && (
        <div className="thread-actions">
          <ReplyForm busy={busy} onSubmit={(text) => void onReply(a, text)} />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main fileOpener component
// ---------------------------------------------------------------------------

async function copyMarkdown(content: string) {
  try {
    await navigator.clipboard.writeText(content);
    toast.success("Markdown copied");
  } catch {
    toast.error("Could not copy Markdown to the clipboard");
  }
}

function downloadMarkdown(path: string, content: string) {
  const link = document.createElement("a");
  link.download = path.split(/[\\/]/).pop() || "document.md";
  link.href = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function AnnotatedMarkdown({ path, source }: PluginFileOpenerProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ctx = useBbContext();
  const [state, setState] = useState<FileState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  // The annotation whose highlight the pointer is over — its card echoes the
  // hover so the eye can find the conversation before committing to a click.
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  // And the mirror image: the card the pointer is over lights its highlight
  // (all of them, for a cluster card).
  const [cardHoverKey, setCardHoverKey] = useState<string | null>(null);
  // Header search: filters the margin cards and scrolls the doc to the
  // topmost match while typing.
  const [raw, setRaw] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const docRef = useRef<HTMLDivElement>(null);
  // The comment margin: cards are absolutely positioned inside it, level with
  // their highlights.
  const marginRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const [cardTops, setCardTops] = useState<Record<string, number>>({});
  // Card `top` transitions are enabled only after the first placement, so the
  // initial layout doesn't animate every card sliding in from 0.
  const [cardsPlaced, setCardsPlaced] = useState(false);
  // Bumped whenever a card's rendered size changes (reply form animating in,
  // fonts landing) — heights measured mid-animation would leave overlaps.
  const [measureNonce, setMeasureNonce] = useState(0);
  // Keys that have held their measured top for at least one frame. Transitions
  // start from the *after-change* style, so a card given `top` and `.placed`
  // in the same commit would still animate top from 0 — the fly-in. Instead a
  // card is positioned while hidden, and revealed (with transitions) a frame
  // later.
  const [placedKeys, setPlacedKeys] = useState<ReadonlySet<string>>(new Set());
  const fileKeyRef = useRef<string | null>(null);

  const sourceMemo = useMemo(
    () => ({
      kind: source.kind,
      threadId: ctx.threadId ?? source.threadId,
      environmentId: source.environmentId,
      projectId: source.projectId ?? ctx.projectId,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sourceKey(source), ctx.threadId, ctx.projectId],
  );

  const load = useCallback(async () => {
    const res = await rpc.call("loadFile", { path, source: sourceMemo });
    if (!res.ok) {
      setError(res.error ?? "Failed to load file");
      return;
    }
    setError(null);
    fileKeyRef.current = res.fileKey ?? null;
    setState(res);
  }, [rpc, path, sourceMemo]);

  useEffect(() => {
    void load();
  }, [load]);

  // The host's file-opener pane doesn't always constrain our height — when it
  // sizes to content, .annotate-scroll never engages and the host scrolls the
  // whole surface, header included. Clamp the root to the visible viewport so
  // the internal scroller always owns the scrolling.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let raf = 0;
    const apply = () => {
      // Clear first so the measurement reflects the content's real demand
      // (both writes land in one task, so nothing paints in between).
      const prev = root.style.height;
      root.style.height = "";
      const top = root.getBoundingClientRect().top;
      const avail = Math.max(240, window.innerHeight - top);
      const next = root.getBoundingClientRect().height > avail + 1 ? `${avail}px` : "";
      if (next !== prev) root.style.height = next;
      else root.style.height = prev;
    };
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(apply);
    };
    apply();
    window.addEventListener("resize", schedule);
    const ro = new ResizeObserver(schedule);
    ro.observe(document.documentElement);
    // Observing the root itself is what catches the doc content arriving
    // inside a fixed-size pane: the pane never resizes, the root does.
    ro.observe(root);
    if (root.parentElement) ro.observe(root.parentElement);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", schedule);
      ro.disconnect();
    };
  }, []);

  // Floating header: if a host ancestor scrolls the panel anyway, translate
  // the header down so it keeps to the top of the visible region — the CSS
  // transition makes it glide into place as the scroll settles.
  useEffect(() => {
    const root = rootRef.current;
    const header = headerRef.current;
    if (!root || !header) return;
    let raf = 0;
    const hostOf = (el: Element): Element | null => {
      if (el.parentElement) return el.parentElement;
      const r = el.getRootNode();
      return r instanceof ShadowRoot ? r.host : null;
    };
    const findScroller = (): Element | null => {
      for (let el = hostOf(root); el; el = hostOf(el)) {
        const cs = getComputedStyle(el);
        if (/(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1) {
          return el;
        }
      }
      return null;
    };
    const apply = () => {
      const scroller = findScroller();
      const pinTop = scroller ? scroller.getBoundingClientRect().top : 0;
      const rootRect = root.getBoundingClientRect();
      const maxDown = Math.max(0, rootRect.height - header.offsetHeight);
      const offset = Math.min(Math.max(0, pinTop - rootRect.top), maxDown);
      header.style.transform = offset > 0.5 ? `translateY(${offset}px)` : "";
    };
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(apply);
    };
    // Scroll doesn't bubble but does capture; wheel is composed, so it also
    // covers scrolling ancestors on the far side of a shadow boundary.
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("wheel", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("wheel", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, []);

  // Live updates: annotation changes broadcast by the server, plus polling
  // for external edits (the agent editing the doc while reviewing).
  useRealtime("annotations", (payload) => {
    const p = payload as { fileKey?: string };
    if (p?.fileKey && p.fileKey === fileKeyRef.current) void load();
  });

  useEffect(() => {
    const onFocus = () => void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [load]);

  const content = state?.rawMarkdown;
  // Annotation offsets use LF. File actions keep the original line endings.
  const markdown = useMemo(() => normalizeLineEndings(content ?? ""), [content]);
  const html = useMemo(() => renderMarkdown(markdown), [markdown]);
  // Memoized so re-renders (activeId, busy, …) hand React the *same* object.
  // React 19 diffs dangerouslySetInnerHTML by identity, and re-setting
  // innerHTML destroys the highlight <mark>s injected by applyHighlights —
  // which is exactly "click a highlight and every highlight disappears",
  // since clicking sets activeId and the highlight effect has no reason to
  // re-run.
  const htmlProp = useMemo(() => ({ __html: html }), [html]);

  const { selection, clearSelection } = useTextSelection(scrollRef, markdown);

  // The margin's item list: annotations filtered by the search query, in
  // document order, one card each. The render key survives the optimistic →
  // real swap (clientKeys maps a server id back to the temp key it replaced),
  // so the card's DOM node is reused and nothing crossfades.
  const clientKeys = useRef(new Map<string, string>());
  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (state?.annotations ?? [])
      .filter(
        (a) =>
          !q ||
          a.selectedText.toLowerCase().includes(q) ||
          a.comments.some((c) => c.text.toLowerCase().includes(q)),
      )
      .slice()
      .sort((a, b) => a.startOffset - b.startOffset)
      .map((a) => ({ key: clientKeys.current.get(a.id) ?? a.id, anns: [a] as Annotation[] }));
  }, [state?.annotations, query]);

  const hoverKey = hoveredId;

  // Which highlights light up for the hovered card.
  const litMarkIds = useMemo(
    () => new Set(cardHoverKey ? [cardHoverKey] : []),
    [cardHoverKey],
  );

  // Apply highlight marks (annotations + the in-progress selection) after
  // each render of the doc. One effect for both: applying them separately
  // let the pending mark and the annotation marks re-wrap each other's text
  // nodes when a reload landed mid-compose, which made existing highlights
  // vanish.
  useEffect(() => {
    const el = docRef.current;
    if (!el || !state) return;
    return applyHighlights(
      el,
      state.annotations ?? [],
      markdown,
      selection
        ? {
            startOffset: selection.offset.startOffset,
            endOffset: selection.offset.endOffset,
            selectedText: selection.offset.selectedText,
          }
        : null,
    );
  }, [html, state, selection]);

  // Reflect the active thread on its highlight marks (clicking a highlight
  // recolors it, so resolved gray and open amber both visibly change). Runs
  // after the applyHighlights effect above, so freshly created marks get the
  // class too.
  useEffect(() => {
    const el = docRef.current;
    if (!el) return;
    for (const m of Array.from(
      el.querySelectorAll("mark.annotation-highlight[data-annotation-id]"),
    )) {
      m.classList.toggle("active", m.getAttribute("data-annotation-id") === activeId);
      m.classList.toggle("hovered", litMarkIds.has(m.getAttribute("data-annotation-id") ?? ""));
    }
  }, [activeId, litMarkIds, html, state, selection]);

  // Re-layout when any card's size settles differently than measured — the
  // reply form animates open, so the height at effect time undershoots.
  useEffect(() => {
    const ro = new ResizeObserver(() => setMeasureNonce((n) => n + 1));
    for (const el of cardRefs.current.values()) ro.observe(el);
    return () => ro.disconnect();
  }, [state, html, activeId, items]);

  // Float each card level with its highlight, pushing colliders apart.
  //
  // Runs *after* the applyHighlights effect above (declaration order), so the
  // marks are in the DOM when anchors are measured. An annotation with no
  // mark (stale, text deleted) anchors to the markdown block containing its
  // startOffset — the comment stays roughly where its text was instead of
  // getting lost. The active card is pinned exactly at its anchor and
  // neighbors are pushed up/down; otherwise a top-down greedy pass keeps
  // cards in document order without overlaps.
  useEffect(() => {
    const margin = marginRef.current;
    if (!margin || !state) return;
    if (items.length === 0) {
      if (Object.keys(cardTops).length > 0) setCardTops({});
      return;
    }
    const baseTop = margin.getBoundingClientRect().top;
    const doc = docRef.current;
    const anchorFor = (a: Annotation): number | null => {
      const mark = doc?.querySelector(
        `mark.annotation-highlight[data-annotation-id="${a.id}"]`,
      );
      if (mark) return mark.getBoundingClientRect().top - baseTop;
      if (!doc) return null;
      // Lost highlight: approximate with the block holding startOffset.
      // Later (deeper) matches win, so the anchor is the innermost block.
      let found: number | null = null;
      for (const el of Array.from(doc.querySelectorAll("[data-source-start]"))) {
        const s = parseInt(el.getAttribute("data-source-start") || "0", 10);
        const e = parseInt(el.getAttribute("data-source-end") || "0", 10);
        if (a.startOffset >= s && a.startOffset < e) {
          found = el.getBoundingClientRect().top - baseTop;
        }
      }
      return found;
    };
    // A cluster anchors at its first member's highlight.
    const entries = items
      .map((it) => ({
        id: it.key,
        annId: it.anns[0].id,
        anchor: Math.max(0, anchorFor(it.anns[0]) ?? 0),
      }))
      .sort((x, y) => x.anchor - y.anchor);

    const GAP = 10;
    const heights = entries.map((e) => cardRefs.current.get(e.id)?.offsetHeight ?? 0);
    const tops: number[] = new Array(entries.length);
    const activeIdx = entries.findIndex((e) => e.annId === activeId);
    if (activeIdx >= 0) {
      tops[activeIdx] = entries[activeIdx].anchor;
      for (let i = activeIdx - 1; i >= 0; i--) {
        tops[i] = Math.min(entries[i].anchor, tops[i + 1] - heights[i] - GAP);
      }
      for (let i = activeIdx + 1; i < entries.length; i++) {
        tops[i] = Math.max(entries[i].anchor, tops[i - 1] + heights[i - 1] + GAP);
      }
    } else {
      let prevBottom = -Infinity;
      for (let i = 0; i < entries.length; i++) {
        tops[i] = Math.max(entries[i].anchor, prevBottom + GAP);
        prevBottom = tops[i] + heights[i];
      }
    }

    const next: Record<string, number> = {};
    entries.forEach((e, i) => {
      next[e.id] = Math.max(0, Math.round(tops[i]));
    });
    const same =
      Object.keys(next).length === Object.keys(cardTops).length &&
      Object.entries(next).every(([k, v]) => cardTops[k] === v);
    if (!same) setCardTops(next);
    else if (!cardsPlaced) setCardsPlaced(true);
  }, [state, html, activeId, items, cardTops, cardsPlaced, selection, measureNonce]);

  // Promote positioned cards to .placed one frame after their top lands.
  useEffect(() => {
    const keys = Object.keys(cardTops);
    if (keys.length === placedKeys.size && keys.every((k) => placedKeys.has(k))) return;
    const raf = requestAnimationFrame(() => setPlacedKeys(new Set(keys)));
    return () => cancelAnimationFrame(raf);
  }, [cardTops, placedKeys]);

  // While a search is being typed, bring the doc to the topmost match so the
  // filtered cards and their text arrive together.
  useEffect(() => {
    const q = query.trim();
    if (!q) return;
    const scroll = scrollRef.current;
    const doc = docRef.current;
    const first = items[0]?.anns[0];
    if (!scroll || !doc || !first) return;
    let target: Element | null = doc.querySelector(
      `mark.annotation-highlight[data-annotation-id="${first.id}"]`,
    );
    if (!target) {
      for (const el of Array.from(doc.querySelectorAll("[data-source-start]"))) {
        const s = parseInt(el.getAttribute("data-source-start") || "0", 10);
        const e = parseInt(el.getAttribute("data-source-end") || "0", 10);
        if (first.startOffset >= s && first.startOffset < e) target = el;
      }
    }
    if (!target) return;
    const top =
      target.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
    scroll.scrollTo({ top: Math.max(0, top - 90), behavior: "smooth" });
  }, [query, items]);

  // Paint the query inside the visible cards with the CSS Custom Highlight
  // API — ranges over live text nodes, so React's DOM is never touched.
  // No dependency array: any re-render (hover echo, activation, layout) can
  // replace the cards' text nodes, and ranges die with their nodes, so the
  // registration must follow every render — before paint, or the frame
  // between render and re-registration flashes unhighlighted.
  useLayoutEffect(() => {
    const highlights = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
    const HighlightCtor = (globalThis as Record<string, unknown>).Highlight as
      | (new (...ranges: Range[]) => unknown)
      | undefined;
    if (!highlights || !HighlightCtor) return;
    highlights.delete("annotate-search");
    const q = query.trim().toLowerCase();
    const margin = marginRef.current;
    if (!q || !margin) return;
    const ranges: Range[] = [];
    const walker = document.createTreeWalker(margin, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const lower = (n.nodeValue ?? "").toLowerCase();
      for (let i = lower.indexOf(q); i !== -1; i = lower.indexOf(q, i + q.length)) {
        const r = new Range();
        r.setStart(n, i);
        r.setEnd(n, i + q.length);
        ranges.push(r);
      }
    }
    if (ranges.length) highlights.set("annotate-search", new HighlightCtor(...ranges));
    return () => {
      highlights.delete("annotate-search");
    };
  });

  // Clicking a highlight focuses its thread in the sidebar; clicking plain
  // markdown (not a highlight) unselects whatever thread is active.
  useEffect(() => {
    const el = docRef.current;
    if (!el) return;
    const onClick = (e: MouseEvent) => {
      const target = (e.target as HTMLElement).closest?.(
        "mark.annotation-highlight[data-annotation-id]",
      );
      if (target) {
        const id = target.getAttribute("data-annotation-id");
        if (!id) return;
        setActiveId(id);
      } else {
        setActiveId(null);
      }
    };
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  }, [html]);

  // Hovering a highlight echoes onto its comment card in the margin.
  useEffect(() => {
    const el = docRef.current;
    if (!el) return;
    const onOver = (e: MouseEvent) => {
      const mark = (e.target as HTMLElement).closest?.(
        "mark.annotation-highlight[data-annotation-id]",
      );
      setHoveredId(mark?.getAttribute("data-annotation-id") ?? null);
    };
    const onLeave = () => setHoveredId(null);
    el.addEventListener("mouseover", onOver);
    el.addEventListener("mouseleave", onLeave);
    return () => {
      el.removeEventListener("mouseover", onOver);
      el.removeEventListener("mouseleave", onLeave);
    };
  }, [html]);
  const createAnnotation = useCallback(
    async (text: string) => {
      if (!selection) return false;
      const offset = selection.offset;
      // Optimistic: the mark and its card appear the moment the popover
      // closes; the reload after the server answers swaps in the real row.
      // No focused mode — the agent isn't going to reply instantly, so
      // fading every other card out just reads as something going wrong.
      const tempId = `optimistic-${Date.now()}`;
      const nowIso = new Date().toISOString();
      const temp: Annotation = {
        createdAt: nowIso,
        updatedAt: nowIso,
        id: tempId,
        fileKey: fileKeyRef.current ?? "",
        filePath: path,
        selectedText: offset.selectedText,
        startOffset: offset.startOffset,
        endOffset: offset.endOffset,
        contextBefore: offset.contextBefore,
        contextAfter: offset.contextAfter,
        status: "open",
        stale: false,
        working: false,
        comments: [
          {
            id: `${tempId}-comment`,
            author: "user",
            text,
            kind: "comment",
            createdAt: nowIso,
          },
        ],
      };
      clearSelection();
      setState((s) => (s ? { ...s, annotations: [...(s.annotations ?? []), temp] } : s));
      setBusy(true);
      try {
        const res = await rpc.call("createAnnotation", {
          path,
          source: sourceMemo,
          selectedText: offset.selectedText,
          startOffset: offset.startOffset,
          endOffset: offset.endOffset,
          contextBefore: offset.contextBefore,
          contextAfter: offset.contextAfter,
          commentText: text,
          kind: "comment",
        });
        if (!res.ok) {
          toast.error(res.error ?? "Failed to create annotation");
          setState((s) =>
            s ? { ...s, annotations: (s.annotations ?? []).filter((a) => a.id !== tempId) } : s,
          );
          return false;
        }
        // Keep the render key across the swap: the server row inherits the
        // optimistic card's key, so React reuses the node — no crossfade.
        if (res.annotation) clientKeys.current.set(res.annotation.id, tempId);
        await load();
        // If the optimistic card got clicked before the real row arrived,
        // its id no longer exists — a dangling activeId would background
        // every card.
        setActiveId((cur) => (cur === tempId ? null : cur));
        return true;
      } finally {
        setBusy(false);
      }
    },
    [rpc, path, sourceMemo, selection, clearSelection, load],
  );

  const addComment = useCallback(
    async (a: Annotation, text: string) => {
      setBusy(true);
      try {
        const res = await rpc.call("addComment", {
          path,
          source: sourceMemo,
          annotationId: a.id,
          text,
          kind: "comment",
        });
        if (!res.ok) toast.error(res.error ?? "Failed to add comment");
        await load();
        return res.ok;
      } finally {
        setBusy(false);
      }
    },
    [rpc, path, sourceMemo, load],
  );

  const resolveToggle = useCallback(
    async (a: Annotation, resolved: boolean) => {
      setBusy(true);
      try {
        const res = await rpc.call("updateAnnotation", {
          path,
          source: sourceMemo,
          annotationId: a.id,
          status: resolved ? "resolved" : "open",
        });
        if (!res.ok) toast.error(res.error ?? "Failed to update annotation");
        await load();
      } finally {
        setBusy(false);
      }
    },
    [rpc, path, sourceMemo, load],
  );

  const deleteAnnotation = useCallback(
    async (a: Annotation) => {
      if (!window.confirm("Delete this annotation thread?")) return;
      setBusy(true);
      try {
        const res = await rpc.call("deleteAnnotation", {
          path,
          source: sourceMemo,
          annotationId: a.id,
        });
        if (!res.ok) toast.error(res.error ?? "Failed to delete annotation");
        if (activeId === a.id) setActiveId(null);
        await load();
      } finally {
        setBusy(false);
      }
    },
    [rpc, path, sourceMemo, load, activeId],
  );

  const deleteResolved = useCallback(async () => {
    const resolved = (state?.annotations ?? []).filter((a) => a.status === "resolved");
    if (resolved.length === 0) return;
    const noun = resolved.length === 1 ? "thread" : "threads";
    if (!window.confirm(`Delete ${resolved.length} resolved ${noun}? This cannot be undone.`)) {
      return;
    }
    setBusy(true);
    try {
      for (const a of resolved) {
        const res = await rpc.call("deleteAnnotation", {
          path,
          source: sourceMemo,
          annotationId: a.id,
        });
        if (!res.ok) toast.error(res.error ?? "Failed to delete annotation");
      }
      if (activeId && resolved.some((a) => a.id === activeId)) setActiveId(null);
      await load();
    } finally {
      setBusy(false);
    }
  }, [rpc, path, sourceMemo, load, state?.annotations, activeId]);

  const reviewButton = useMemo(
    () => reviewAnnotationsButton(state?.annotations),
    [state?.annotations],
  );

  const pendingBadge = useMemo(
    () => pendingAnnotationBadge(state?.annotations),
    [state?.annotations],
  );

  const requestReview = useCallback(async () => {
    if (reviewAnnotationsButton(state?.annotations).disabled) return;
    try {
      const res = await rpc.call("reviewAnnotations", { path, source: sourceMemo });
      if (!res.ok) toast.error(res.error ?? "Could not start the review.");
    } catch {
      toast.error("Could not start the review.");
    }
  }, [rpc, path, sourceMemo, state?.annotations]);

  const resolvedCount = useMemo(
    () => state?.annotations?.filter((a) => a.status === "resolved").length ?? 0,
    [state?.annotations],
  );

  const selectionPos = useMemo(() => {
    if (!selection || !scrollRef.current || !docRef.current) return null;
    const docRect = docRef.current.getBoundingClientRect();
    return {
      top: selection.rect.top - docRect.top,
      bottom: selection.rect.bottom - docRect.top,
      left: selection.rect.left - docRect.left,
    };
  }, [selection]);

  return (
    <div className="annotate-root" ref={rootRef}>
      <div className="annotate-header" ref={headerRef}>
        <div className="annotate-file">
          <span className="annotate-filename" title={state?.absolutePath}>
            {state?.displayPath ?? path}
          </span>
          {content !== undefined && !error && (
            <div className="annotate-actions">
              <button type="button" title="Download file" aria-label="Download file"
                onClick={() => downloadMarkdown(path, content)}>
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M8 2v8m-3-3 3 3 3-3M3 11v2h10v-2" />
                </svg>
              </button>
              <button type="button" title="Copy Markdown" aria-label="Copy Markdown"
                onClick={() => void copyMarkdown(content)}>
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor">
                  <rect x="5" y="5" width="9" height="9" rx="2" />
                  <path d="M10 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h1" />
                </svg>
              </button>
            </div>
          )}
          {error ? (
            <span className="annotate-error">{error}</span>
          ) : pendingBadge ? (
            <span className="annotate-pending">{pendingBadge.label}</span>
          ) : null}
        </div>
        {!raw && (
          <button
            type="button"
            className="btn btn-sm review-annotations-btn"
            disabled={reviewButton.disabled}
            onClick={() => void requestReview()}
          >
            {reviewButton.label}
          </button>
        )}
        <input
          hidden={raw}
          type="search"
          className="annotate-search"
          placeholder="Search comments…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setQuery("");
          }}
        />
        {!raw && resolvedCount > 0 && (
          <button
            type="button"
            className="btn btn-sm delete-resolved-btn"
            disabled={busy}
            onClick={() => void deleteResolved()}
          >
            Delete {resolvedCount} Resolved
          </button>
        )}
        {content !== undefined && (
          <div className="annotate-mode" role="group" aria-label="View mode">
            <button type="button" aria-pressed={!raw} onClick={() => setRaw(false)}>Preview</button>
            <button type="button" aria-pressed={raw} onClick={() => setRaw(true)}>Raw</button>
          </div>
        )}
      </div>

      {raw && <pre className="annotate-raw">{content}</pre>}
      <div className="annotate-body" hidden={raw}>
        <div className="annotate-scroll" ref={scrollRef}>
          <div className="annotate-layout">
            <div className="annotate-doc-wrap" ref={docRef}>
              {content !== undefined ? (
                <div className="md-doc" dangerouslySetInnerHTML={htmlProp} />
              ) : error ? (
                <div className="annotate-error-block">
                  <p>Could not open this file for annotation.</p>
                  <p className="annotate-error">{error}</p>
                </div>
              ) : (
                <div className="annotate-loading">Loading…</div>
              )}
              {selection && selectionPos && (
                <SelectionPopover
                  selectionTop={selectionPos.top}
                  selectionBottom={selectionPos.bottom}
                  selectionLeft={selectionPos.left}
                  selectedText={selection.offset.selectedText}
                  scrollRef={scrollRef}
                  onSubmit={createAnnotation}
                  onCancel={clearSelection}
                  busy={busy}
                />
              )}
            </div>

            {/* Free-floating comment cards, each level with its highlight. */}
            <div className="annotate-margin" ref={marginRef}>
              {state?.rawMarkdown !== undefined && (state.annotations?.length ?? 0) === 0 && !error && (
                <div className="annotation-empty">
                  Select text in the document to comment on it. The comment is
                  queued to the linked thread and the agent answers it in place.
                </div>
              )}
              {state?.rawMarkdown !== undefined &&
                (state.annotations?.length ?? 0) > 0 &&
                items.length === 0 && (
                  <div className="annotation-empty">No comments match “{query.trim()}”.</div>
                )}
              {items.map((it) => {
                const single = it.anns[0];
                const isActive = single.id === activeId;
                return (
                  <div
                    key={it.key}
                    data-thread-id={single.id}
                    ref={(el) => {
                      if (el) cardRefs.current.set(it.key, el);
                      else cardRefs.current.delete(it.key);
                    }}
                    className={`comment-card${isActive ? " active" : ""}${activeId && !isActive ? " backgrounded" : ""}${single.id === hoverKey && !isActive ? " hovered" : ""}${cardsPlaced && placedKeys.has(it.key) ? " placed" : ""}`}
                    onMouseEnter={() => setCardHoverKey(single.id)}
                    onMouseLeave={() => setCardHoverKey((cur) => (cur === single.id ? null : cur))}
                    style={
                      cardTops[it.key] !== undefined
                        ? { top: cardTops[it.key] }
                        : { top: 0, visibility: "hidden" }
                    }
                  >
                    <CommentCard
                      annotation={single}
                      active={isActive}
                      forceOpen={query.trim() !== "" && it.key === items[0]?.key}
                      onActivate={() => {
                        setActiveId(single.id);
                        flashHighlight(single.id);
                      }}
                      onDeactivate={() => setActiveId(null)}
                      onQuoteClick={() => flashHighlight(single.id)}
                      onResolveToggle={resolveToggle}
                      onDelete={deleteAnnotation}
                      onReply={addComment}
                      busy={busy}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
