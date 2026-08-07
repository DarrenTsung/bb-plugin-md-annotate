/**
 * Injects <mark> elements into rendered HTML to highlight annotated ranges.
 * Ported from md-annotate's src/client/src/lib/highlight.ts (text highlights
 * only — no Mermaid). Positioning uses the block's data-source offsets to pick
 * the block, then matches the annotation's selectedText within that block's
 * rendered text; cross-block selections fall back to the raw→rendered source
 * map.
 */
import type { Annotation } from "../types.js";
import { buildSourceMap } from "./offsets.js";
import {
  looseNormalizeNeedle,
  looseNormalizeWithMap,
  normalizeNeedle,
  normalizeWithMap,
} from "../textNormalize.js";

interface HighlightRange {
  annotationId: string;
  startOffset: number;
  endOffset: number;
  selectedText?: string;
  status: string;
  stale?: boolean;
  working?: boolean;
  className?: string;
}

/**
 * Given a container element and annotations, inject <mark> highlights and an
 * inline comment card below each highlighted block. Returns a cleanup
 * function that removes them.
 *
 * `pending` optionally adds a selection-in-progress highlight (the text stays
 * visibly marked while the comment popover is open). It is applied together
 * with the annotation marks in one pass so the two never re-wrap each
 * other's text nodes (which made marks flicker and disappear).
 */
export function applyHighlights(
  container: HTMLElement,
  annotations: Annotation[],
  rawMarkdown?: string,
  pending?: { startOffset: number; endOffset: number; selectedText?: string } | null,
): () => void {
  const ranges: HighlightRange[] = annotations.map((a) => ({
    annotationId: a.id,
    startOffset: a.startOffset,
    endOffset: a.endOffset,
    selectedText: a.selectedText,
    status: a.status,
    stale: a.stale,
    working: a.working,
  }));
  if (pending) {
    ranges.push({
      annotationId: "__pending__",
      startOffset: pending.startOffset,
      endOffset: pending.endOffset,
      selectedText: pending.selectedText,
      status: "pending",
      className: "pending-highlight",
    });
  }

  const cleanupText = applyHighlightRanges(container, ranges, rawMarkdown);
  // Inline comment cards are intentionally NOT injected into the document:
  // the text stays clean, just the highlight marks. Clicking a highlight
  // opens its comment thread in the sidebar (handled by the component via
  // `[data-annotation-id]` delegation).
  return cleanupText;
}

/** Highlight a pending selection (distinct class, e.g. before creating). */
export function applyPendingHighlight(
  container: HTMLElement,
  startOffset: number,
  endOffset: number,
  selectedText?: string,
  rawMarkdown?: string,
): () => void {
  return applyHighlightRanges(
    container,
    [
      {
        annotationId: "__pending__",
        startOffset,
        endOffset,
        selectedText,
        status: "pending",
        className: "pending-highlight",
      },
    ],
    rawMarkdown,
  );
}

interface HighlightRangeWithClass extends HighlightRange {
  className?: string;
}

function applyHighlightRanges(
  container: HTMLElement,
  ranges: HighlightRangeWithClass[],
  rawMarkdown?: string,
): () => void {
  ranges.sort((a, b) => a.startOffset - b.startOffset);
  const marks: Element[] = [];

  for (const range of ranges) {
    const blockElements = Array.from(
      container.querySelectorAll("[data-source-start]"),
    );
    const overlapping = blockElements.filter((el) => {
      const blockStart = parseInt(el.getAttribute("data-source-start") || "0", 10);
      const blockEnd = parseInt(el.getAttribute("data-source-end") || "0", 10);
      return range.startOffset < blockEnd && range.endOffset > blockStart;
    });
    // Keep only the most specific blocks.
    const leafBlocks = overlapping.filter(
      (block) => !overlapping.some((o) => o !== block && block.contains(o)),
    );
    for (const el of leafBlocks) {
      const blockStart = parseInt(el.getAttribute("data-source-start") || "0", 10);
      highlightTextInElement(el, range, blockStart, marks, rawMarkdown);
    }
  }

  return () => {
    for (const mark of marks) {
      const parent = mark.parentNode;
      if (!parent) continue;
      while (mark.firstChild) {
        parent.insertBefore(mark.firstChild, mark);
      }
      parent.removeChild(mark);
    }
  };
}

/**
 * Insert a compact comment card below the block containing each annotation,
 * so a comment reads attached to the text it was left on. Clicking a card
 * focuses the thread in the sidebar (handled by the component via
 * `[data-annotation-id]` delegation).
 */
/**
 * Insert a compact comment card below the block containing each annotation,
 * so a comment reads attached to the text it was left on. Clicking a card
 * focuses the thread in the sidebar (handled by the component via
 * `[data-annotation-id]` delegation).
 *
 * NOTE: no longer called — the document shows only highlight marks, and the
 * comment thread lives in the sidebar. Kept around in case the inline cards
 * come back; delete once the experiment is settled.
 */
function applyInlineComments(container: HTMLElement, annotations: Annotation[]): () => void {
  const cards: Element[] = [];
  for (const a of annotations) {
    const blocks = Array.from(container.querySelectorAll("[data-source-start]"));
    const overlapping = blocks.filter((el) => {
      const blockStart = parseInt(el.getAttribute("data-source-start") || "0", 10);
      const blockEnd = parseInt(el.getAttribute("data-source-end") || "0", 10);
      return a.startOffset < blockEnd && a.endOffset > blockStart;
    });
    const leaf = overlapping.filter(
      (block) => !overlapping.some((o) => o !== block && block.contains(o)),
    )[0];
    if (!leaf) continue;

    const last = a.comments[a.comments.length - 1];
    const card = document.createElement("div");
    card.className =
      `annotation-inline ${a.status === "resolved" ? "resolved" : ""} ${a.working ? "working" : ""}`.trim();
    card.setAttribute("data-annotation-id", a.id);

    const head = document.createElement("div");
    head.className = "annotation-inline-head";
    const count = a.comments.length === 1 ? "1 comment" : `${a.comments.length} comments`;
    const state = a.status === "resolved" ? " · resolved" : a.working ? " · in progress" : "";
    head.textContent = `${count}${state}`;
    card.appendChild(head);

    if (last) {
      const body = document.createElement("div");
      body.className = "annotation-inline-text";
      body.textContent = `${last.author === "user" ? "You" : "Agent"}: ${last.text}`;
      card.appendChild(body);
    }

    leaf.parentNode?.insertBefore(card, leaf.nextSibling);
    cards.push(card);
  }

  return () => {
    for (const card of cards) card.parentNode?.removeChild(card);
  };
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const indices: number[] = [];
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    indices.push(idx);
    pos = idx + 1;
  }
  return indices;
}

/**
 * Find `needle` in `haystack` with whitespace collapsed on both sides,
 * returning the raw haystack range of the first hit. Rescues selections made
 * across soft-wrapped markdown lines, whose stored text never byte-matches.
 */
function findNormalizedMatch(
  haystack: string,
  needle: string,
): { start: number; end: number } | null {
  const normNeedle = normalizeNeedle(needle);
  if (!normNeedle) return null;
  const norm = normalizeWithMap(haystack);
  const idx = norm.text.indexOf(normNeedle);
  if (idx !== -1) {
    return { start: norm.map[idx], end: norm.map[idx + normNeedle.length - 1] + 1 };
  }
  // Loose tier: the stored text may be a *raw* slice (italic markers, straight
  // quotes) while the haystack is rendered text (markers consumed, curly
  // quotes) — drop the markup and fold the quotes on both sides.
  const looseNeedle = looseNormalizeNeedle(needle);
  if (!looseNeedle) return null;
  const loose = looseNormalizeWithMap(haystack);
  const looseIdx = loose.text.indexOf(looseNeedle);
  if (looseIdx === -1) return null;
  return {
    start: loose.map[looseIdx],
    end: loose.map[looseIdx + looseNeedle.length - 1] + 1,
  };
}

function highlightTextInElement(
  element: Element,
  range: HighlightRangeWithClass,
  blockStartOffset: number,
  marks: Element[],
  rawMarkdown?: string,
): void {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (
        node.parentElement?.closest(".footnote-ref, .footnote-backref")
      ) {
        return NodeFilter.FILTER_REJECT;
      }
      // Whitespace directly inside table structure can't hold a <mark>.
      const parentTag = node.parentElement?.tagName;
      if (
        parentTag === "TR" ||
        parentTag === "TABLE" ||
        parentTag === "THEAD" ||
        parentTag === "TBODY" ||
        parentTag === "TFOOT"
      ) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const textNodes: Text[] = [];
  let fullText = "";
  let node: Text | null;
  while ((node = walker.nextNode() as Text | null)) {
    textNodes.push(node);
    fullText += node.textContent || "";
  }

  let matchStart: number;
  let matchEnd: number;
  const normalizedMatch =
    range.selectedText && range.selectedText.length > 0
      ? findNormalizedMatch(fullText, range.selectedText)
      : null;

  const blockEnd = parseInt(
    element.getAttribute("data-source-end") || String(blockStartOffset + fullText.length),
    10,
  );

  if (range.selectedText && range.selectedText.length > 0) {
    const occurrences = findAllOccurrences(fullText, range.selectedText);

    if (occurrences.length === 1) {
      matchStart = occurrences[0];
      matchEnd = matchStart + range.selectedText.length;
    } else if (occurrences.length > 1) {
      // Pick the occurrence closest to the expected position.
      const rawBlockLength = blockEnd - blockStartOffset;
      const relativePos =
        rawBlockLength > 0 ? (range.startOffset - blockStartOffset) / rawBlockLength : 0;
      const expectedPos = Math.round(relativePos * fullText.length);
      let bestIdx = occurrences[0];
      let bestDist = Math.abs(bestIdx - expectedPos);
      for (let i = 1; i < occurrences.length; i++) {
        const dist = Math.abs(occurrences[i] - expectedPos);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = occurrences[i];
        }
      }
      matchStart = bestIdx;
      matchEnd = matchStart + range.selectedText.length;
    } else if (normalizedMatch) {
      // A selection across a soft-wrapped markdown line stores text whose
      // whitespace never byte-matches the rendered text — match with
      // whitespace collapsed on both sides and map back.
      matchStart = normalizedMatch.start;
      matchEnd = normalizedMatch.end;
    } else {
      if (range.stale) return; // offsets unreliable — don't guess.
      // Selection may span multiple blocks: highlight the overlapping raw range.
      const overlapStart = Math.max(range.startOffset, blockStartOffset);
      const overlapEnd = Math.min(range.endOffset, blockEnd);
      if (overlapStart >= overlapEnd) return;

      if (rawMarkdown) {
        const rawBlock = rawMarkdown.slice(blockStartOffset, blockEnd);
        const srcMap = buildSourceMap(rawBlock, {
          footnoteReferenceLabels: Array.from(
            element.querySelectorAll(".footnote-ref[data-footnote-label]"),
          ).flatMap((reference) => {
            const label = reference.getAttribute("data-footnote-label");
            return label ? [label] : [];
          }),
          skipFootnoteDefinitionPrefix: Boolean(element.closest(".footnote-item")),
          codeBlock: Boolean(element.closest("pre")),
        });
        const rawToText = (rawOff: number): number => {
          const relRaw = rawOff - blockStartOffset;
          for (let idx = 0; idx < srcMap.length; idx++) {
            if (srcMap[idx] >= relRaw) return idx;
          }
          return srcMap.length;
        };
        matchStart = rawToText(overlapStart);
        matchEnd = rawToText(overlapEnd);
      } else {
        const rawBlockLength = blockEnd - blockStartOffset;
        const ratio = rawBlockLength > 0 ? fullText.length / rawBlockLength : 1;
        matchStart = Math.round((overlapStart - blockStartOffset) * ratio);
        matchEnd = Math.round((overlapEnd - blockStartOffset) * ratio);
      }
    }
  } else {
    matchStart = range.startOffset - blockStartOffset;
    matchEnd = range.endOffset - blockStartOffset;
  }

  matchStart = Math.max(0, Math.min(matchStart, fullText.length));
  matchEnd = Math.max(matchStart, Math.min(matchEnd, fullText.length));
  if (matchStart >= matchEnd) return;

  const nodesToWrap: { node: Text; start: number; end: number }[] = [];
  let currentPos = 0;
  for (const textNode of textNodes) {
    const text = textNode.textContent || "";
    const nodeStart = currentPos;
    const nodeEnd = currentPos + text.length;
    const overlapStart = Math.max(matchStart, nodeStart);
    const overlapEnd = Math.min(matchEnd, nodeEnd);
    if (overlapStart < overlapEnd) {
      nodesToWrap.push({ node: textNode, start: overlapStart - nodeStart, end: overlapEnd - nodeStart });
    }
    currentPos = nodeEnd;
  }

  for (let i = nodesToWrap.length - 1; i >= 0; i--) {
    const { node: textNode, start, end } = nodesToWrap[i];
    const text = textNode.textContent || "";
    const before = text.slice(0, start);
    const middle = text.slice(start, end);
    const after = text.slice(end);
    const parent = textNode.parentNode;
    if (!parent) continue;

    const mark = document.createElement("mark");
    mark.setAttribute("data-annotation-id", range.annotationId);
    mark.setAttribute(
      "class",
      range.className ??
        `annotation-highlight ${range.status === "resolved" ? "resolved" : ""} ${range.stale ? "stale" : ""} ${range.working ? "working" : ""}`.trim(),
    );
    mark.textContent = middle;
    marks.push(mark);

    if (after) {
      const afterNode = document.createTextNode(after);
      parent.insertBefore(afterNode, textNode.nextSibling);
    }
    parent.insertBefore(mark, textNode.nextSibling);
    if (before) {
      textNode.textContent = before;
    } else {
      parent.removeChild(textNode);
    }
  }
}

/** Vertical position of a highlight, for scrolling the sidebar into view. */
export function getHighlightPosition(annotationId: string): number | null {
  const mark = document.querySelector(
    `.annotation-highlight[data-annotation-id="${annotationId}"]`,
  );
  if (!mark) return null;
  const rect = mark.getBoundingClientRect();
  const scrollTop = document.documentElement.scrollTop || document.body.scrollTop;
  return rect.top + scrollTop;
}

/**
 * Smooth-scroll an annotation's highlight to the center of its view, like
 * `scrollIntoView({block: "center"})` — but computed by hand so the
 * destination is known up front. Returns how far `shiftTarget`'s viewport
 * position will have moved *up* (px) once the scroll lands: the sum of the
 * applied deltas of every scrolled container that also contains it (plus the
 * window). A caller placing UI relative to the post-scroll view subtracts
 * this from a rect measured now instead of waiting out the animation.
 */
export function scrollToHighlight(annotationId: string, shiftTarget?: Element | null): number {
  const mark = document.querySelector(
    `.annotation-highlight[data-annotation-id="${annotationId}"]`,
  );
  if (!mark) return 0;
  let shift = 0;
  const rect = mark.getBoundingClientRect();
  // Viewport-coordinate center of the mark, updated as each ancestor's
  // pending scroll is accounted for.
  let markCenter = rect.top + rect.height / 2;

  for (let el = mark.parentElement; el; el = el.parentElement) {
    const s = getComputedStyle(el);
    if (!/(auto|scroll|overlay)/.test(s.overflowY) || el.scrollHeight <= el.clientHeight) continue;
    const r = el.getBoundingClientRect();
    const viewCenter = r.top + el.clientHeight / 2;
    const target = Math.max(
      0,
      Math.min(el.scrollTop + (markCenter - viewCenter), el.scrollHeight - el.clientHeight),
    );
    const applied = target - el.scrollTop;
    if (applied !== 0) el.scrollTo({ top: target, behavior: "smooth" });
    markCenter -= applied;
    if (shiftTarget && el.contains(shiftTarget)) shift += applied;
  }

  const maxY = document.documentElement.scrollHeight - window.innerHeight;
  if (maxY > 0) {
    const target = Math.max(
      0,
      Math.min(window.scrollY + (markCenter - window.innerHeight / 2), maxY),
    );
    const applied = target - window.scrollY;
    if (applied !== 0) window.scrollTo({ top: target, behavior: "smooth" });
    if (shiftTarget) shift += applied;
  }
  return shift;
}

/** Pulse an annotation's highlight so the user sees which text the thread is
 *  about. Scrolling there is separate (`scrollToHighlight`), because the
 *  caller placing the focused card needs the scroll's predicted destination. */
export function flashHighlight(annotationId: string): void {
  const mark = document.querySelector(
    `.annotation-highlight[data-annotation-id="${annotationId}"]`,
  );
  if (!mark) return;
  mark.classList.add("flash");
  window.setTimeout(() => mark.classList.remove("flash"), 900);
}
