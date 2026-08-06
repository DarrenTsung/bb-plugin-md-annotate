// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/client/markdown.js";
import { applyHighlights, applyPendingHighlight } from "../src/client/highlight.js";
import { selectionToSourceOffset, buildSourceMap } from "../src/client/offsets.js";
import type { Annotation } from "../src/types.js";

const DOC = `# Title

Some **bold** text and \`inline code\` here.

- list item with [a link](https://example.com)

| a | b |
|---|---|
| 1 | 2 |
`;

function annotation(over: Partial<Annotation>): Annotation {
  return {
    id: "ann_1",
    fileKey: "host:/doc.md",
    filePath: "doc.md",
    selectedText: "bold",
    startOffset: DOC.indexOf("bold"),
    endOffset: DOC.indexOf("bold") + "bold".length,
    contextBefore: "**",
    contextAfter: "**",
    status: "open",
    stale: false,
    working: false,
    comments: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  };
}

describe("markdown renderer", () => {
  it("adds data-source offsets to block elements", () => {
    const html = renderMarkdown(DOC);
    const container = document.createElement("div");
    container.innerHTML = html;
    const els = container.querySelectorAll("[data-source-start]");
    expect(els.length).toBeGreaterThan(0);
    const start = parseInt(els[0].getAttribute("data-source-start") || "", 10);
    const end = parseInt(els[0].getAttribute("data-source-end") || "", 10);
    expect(end).toBeGreaterThan(start);
  });

  it("renders tables, links, code and lists", () => {
    const html = renderMarkdown(DOC);
    const container = document.createElement("div");
    container.innerHTML = html;
    // Elements carry data-source-* attributes, so query the DOM rather than
    // matching literal tag strings.
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelector("code")?.textContent).toBe("inline code");
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
    expect(container.querySelectorAll("li").length).toBeGreaterThan(0);
  });

  it("renders task lists without enabling them", () => {
    const html = renderMarkdown("- [x] done\n- [ ] todo\n");
    expect(html).toContain("task-list-item");
    expect(html).toContain('type="checkbox"');
  });
});

describe("highlight injection", () => {
  it("wraps the selected text in a mark element", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(DOC);
    const cleanup = applyHighlights(container, [annotation({})], DOC);
    const mark = container.querySelector("mark.annotation-highlight");
    expect(mark).not.toBeNull();
    expect(mark?.textContent).toBe("bold");
    expect(mark?.getAttribute("data-annotation-id")).toBe("ann_1");
    cleanup();
    expect(container.querySelector("mark.annotation-highlight")).toBeNull();
    expect(container.textContent).toContain("Some **bold** text".replace("**", "").replace("**", ""));
  });

  it("marks resolved and stale variants with classes", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(DOC);
    applyHighlights(container, [
      annotation({ id: "r", status: "resolved" }),
      annotation({ id: "s", selectedText: "missing text", startOffset: 99999, endOffset: 99999 + 12, stale: true }),
    ], DOC);
    const resolved = container.querySelector('mark[data-annotation-id="r"]');
    expect(resolved?.className).toContain("resolved");
    // A stale annotation with text that doesn't exist renders no mark.
    expect(container.querySelector('mark[data-annotation-id="s"]')).toBeNull();
  });

  it("pending highlight uses the pending class", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(DOC);
    const idx = DOC.indexOf("inline code");
    applyPendingHighlight(container, idx, idx + "inline code".length, "inline code", DOC);
    const mark = container.querySelector("mark.pending-highlight");
    expect(mark).not.toBeNull();
    expect(mark?.textContent).toBe("inline code");
  });

  it("a pending selection containing an existing highlight keeps both marks", () => {
    // Own fixture: the selection spans a plain sentence (no inline markers),
    // so raw offsets line up with rendered text.
    const doc = `# Title\n\nA plain paragraph with bold text and more words here.\n`;
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(doc);
    const a = annotation({
      id: "overlap-1",
      selectedText: "bold text",
      startOffset: doc.indexOf("bold text"),
      endOffset: doc.indexOf("bold text") + "bold text".length,
    });
    // The new selection spans the whole sentence, containing the annotation.
    const sel = "A plain paragraph with bold text and more words";
    const selIdx = doc.indexOf(sel);
    const cleanup = applyHighlights(container, [a], doc, {
      startOffset: selIdx,
      endOffset: selIdx + sel.length,
      selectedText: sel,
    });
    // Both must coexist: the annotation mark (nested inside the pending
    // mark) and the pending mark. This was the "all highlights disappear
    // while composing" bug — a guard skipped re-wrapping text already
    // inside the pending mark, so the annotation never reappeared.
    const annMarks = container.querySelectorAll(
      "mark.annotation-highlight[data-annotation-id=\"overlap-1\"]",
    );
    const pending = container.querySelector("mark.pending-highlight");
    expect(annMarks.length, "annotation survives overlap").toBe(1);
    expect(pending, "pending mark present").not.toBeNull();
    expect(pending?.textContent).toContain("bold text");
    cleanup();
    // Cleanup unwinds nested marks without losing text.
    expect(container.textContent).toContain("A plain paragraph with bold text and more words here.");
    expect(container.querySelector("mark")).toBeNull();
  });

  it("keeps the document clean: only the highlight, no inline comment cards", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(DOC);
    const a = annotation({
      id: "inline-1",
      comments: [
        { id: "c1", author: "user", text: "Why is this bold?", createdAt: new Date().toISOString() },
      ],
    });
    const cleanup = applyHighlights(container, [a], DOC);
    // The comment thread lives in the sidebar; the document shows only the
    // highlight mark, with no card inserted after the block.
    const mark = container.querySelector("mark.annotation-highlight[data-annotation-id=\"inline-1\"]");
    expect(mark).not.toBeNull();
    expect(container.querySelector(".annotation-inline")).toBeNull();
    cleanup();
    expect(container.querySelector("mark.annotation-highlight")).toBeNull();
  });
});

describe("source map + selection mapping", () => {
  it("maps bold markers and links to the right raw offsets", () => {
    // "**bold**" → rendered "bold"; the source map must skip the ** markers.
    const block = "Some **bold** text\n";
    const map = buildSourceMap(block);
    const boldAt = block.indexOf("bold");
    const renderedBoldIndex = map.indexOf(boldAt);
    expect(renderedBoldIndex).toBe(5); // "Some " is 5 chars
    // The fourth rendered char of "bold" ('d') maps back to boldAt + 3.
    expect(map[renderedBoldIndex + 3]).toBe(boldAt + 3);
  });

  it("selectionToSourceOffset maps a rendered selection back to raw offsets", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(DOC);
    document.body.appendChild(container); // jsdom needs ranges attached to the doc
    // Find the rendered "bold" text node.
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let node: Text | null;
    let target: Text | null = null;
    while ((node = walker.nextNode() as Text | null)) {
      if (node.textContent === "bold") {
        target = node;
        break;
      }
    }
    expect(target).not.toBeNull();

    const range = document.createRange();
    range.setStart(target!, 0);
    range.setEnd(target!, 4);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    const offset = selectionToSourceOffset(selection, DOC);
    expect(offset).not.toBeNull();
    expect(DOC.slice(offset!.startOffset, offset!.endOffset)).toBe("bold");
    selection.removeAllRanges();
    container.remove();
  });

  it("selectionToSourceOffset ignores selections inside footnote controls", () => {
    const html = renderMarkdown("Text with a footnote[^1].\n\n[^1]: The note body.\n");
    const container = document.createElement("div");
    container.innerHTML = html;
    const ref = container.querySelector(".footnote-ref");
    expect(ref).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(ref!);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const offset = selectionToSourceOffset(selection, "Text with a footnote[^1].\n\n[^1]: The note body.\n");
    expect(offset).toBeNull();
    selection.removeAllRanges();
  });
});
