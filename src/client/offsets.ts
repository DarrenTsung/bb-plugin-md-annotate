/**
 * DOM selection → raw markdown offset mapping. Ported from md-annotate's
 * src/client/src/lib/offsets.ts (minus Mermaid support): block elements carry
 * `data-source-start`/`data-source-end` from the markdown-it renderer; a
 * selection is located within its block, then fuzzy-matched against the raw
 * source near the estimated position.
 */
import { looseNormalizeNeedle, looseNormalizeWithMap } from "../textNormalize.js";

export interface SourceOffset {
  startOffset: number;
  endOffset: number;
  selectedText: string;
  contextBefore: string;
  contextAfter: string;
}

const CONTEXT_LENGTH = 30;
const GENERATED_CONTROL_SELECTOR = ".footnote-ref, .footnote-backref";

export interface SourceMapOptions {
  footnoteReferenceLabels?: string[];
  skipFootnoteDefinitionPrefix?: boolean;
  codeBlock?: boolean;
}

/** Find the nearest ancestor (or self) element that has data-source-start. */
function findSourceElement(node: Node): Element | null {
  let el: Node | null = node;
  while (el) {
    if (el instanceof Element && el.hasAttribute("data-source-start")) {
      return el;
    }
    el = el.parentElement;
  }
  return null;
}

function findClosestElement(node: Node, selector: string): Element | null {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest(selector) ?? null;
}

/**
 * Get the text offset of a point within an element. Uses a Range so that
 * element endpoints (e.g. `endContainer = <li>, endOffset = 1`) resolve
 * correctly where a text-node walk would miss them.
 */
function getTextOffsetInElement(
  container: Node,
  targetNode: Node,
  targetOffset: number,
): number {
  const range = document.createRange();
  range.selectNodeContents(container);
  try {
    range.setEnd(targetNode, targetOffset);
  } catch {
    return 0;
  }
  return getRangeText(range).length;
}

function getRangeText(range: Range): string {
  const contents = range.cloneContents();
  contents
    .querySelectorAll(GENERATED_CONTROL_SELECTOR)
    .forEach((element) => element.remove());
  return contents.textContent ?? "";
}

function isInsideGeneratedControl(node: Node): boolean {
  return Boolean(findClosestElement(node, GENERATED_CONTROL_SELECTOR));
}

function sourceMapOptionsForElement(element: Element): SourceMapOptions {
  return {
    footnoteReferenceLabels: Array.from(
      element.querySelectorAll(".footnote-ref[data-footnote-label]"),
    ).flatMap((reference) => {
      const label = reference.getAttribute("data-footnote-label");
      return label ? [label] : [];
    }),
    skipFootnoteDefinitionPrefix: Boolean(element.closest(".footnote-item")),
    codeBlock: Boolean(element.closest("pre")),
  };
}

/**
 * Fuzzy-find selectedText in the raw markdown near an approximate position.
 * Returns the best match position or null.
 */
function fuzzyFindInSource(
  rawMarkdown: string,
  selectedText: string,
  approximateStart: number,
): { start: number; end: number } | null {
  if (!selectedText.trim()) return null;

  const windowSize = 500;
  const searchStart = Math.max(0, approximateStart - windowSize);
  const searchEnd = Math.min(
    rawMarkdown.length,
    approximateStart + selectedText.length + windowSize,
  );
  const searchRegion = rawMarkdown.slice(searchStart, searchEnd);

  // Exact match — nearest occurrence to the approximate position.
  let exactIdx = -1;
  let bestDistance = Infinity;
  let searchFrom = 0;
  while (true) {
    const idx = searchRegion.indexOf(selectedText, searchFrom);
    if (idx === -1) break;
    const absPos = searchStart + idx;
    const distance = Math.abs(absPos - approximateStart);
    if (distance < bestDistance) {
      bestDistance = distance;
      exactIdx = idx;
    }
    searchFrom = idx + 1;
  }
  if (exactIdx !== -1) {
    const start = searchStart + exactIdx;
    return { start, end: start + selectedText.length };
  }

  // Match with whitespace normalization.
  const normalizedSelected = selectedText.replace(/\s+/g, "\\s+");
  try {
    const regex = new RegExp(
      normalizedSelected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\s\+/g, "\\s+"),
    );
    const match = regex.exec(searchRegion);
    if (match) {
      const start = searchStart + match.index;
      return { start, end: start + match[0].length };
    }
  } catch {
    // fall through
  }

  // Loose match: the DOM text has the renderer's transforms applied (emphasis
  // markers consumed, curly quotes) while the raw has the markdown syntax —
  // drop the markers and fold the quotes on both sides, then map the hit back
  // to raw offsets. This returns the *exact* raw span, unlike the first-words
  // guess below, so selections across italics land precisely.
  {
    const needle = looseNormalizeNeedle(selectedText);
    if (needle) {
      const loose = looseNormalizeWithMap(searchRegion);
      let bestIdx = -1;
      let bestDist = Infinity;
      let from = 0;
      while (true) {
        const idx = loose.text.indexOf(needle, from);
        if (idx === -1) break;
        const absPos = searchStart + loose.map[idx];
        const dist = Math.abs(absPos - approximateStart);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = idx;
        }
        from = idx + 1;
      }
      if (bestIdx !== -1) {
        return {
          start: searchStart + loose.map[bestIdx],
          end: searchStart + loose.map[bestIdx + needle.length - 1] + 1,
        };
      }
    }
  }

  // First-words fallback.
  const stripped = selectedText.replace(/\s+/g, " ").trim();
  if (stripped.length < 3) return null;
  const firstWords = stripped.slice(0, Math.min(30, stripped.length));
  const idx = searchRegion.indexOf(firstWords);
  if (idx !== -1) {
    const start = searchStart + idx;
    const lastChars = stripped.slice(-Math.min(20, stripped.length));
    const endRegion = rawMarkdown.slice(start, start + stripped.length + 100);
    const endIdx = endRegion.lastIndexOf(lastChars);
    if (endIdx !== -1) {
      return { start, end: start + endIdx + lastChars.length };
    }
    return { start, end: start + stripped.length };
  }

  return null;
}

/**
 * Build a position map from rendered-text indices to raw-source indices by
 * stripping markdown syntax that doesn't appear in rendered output.
 */
export function buildSourceMap(rawBlock: string, options: SourceMapOptions = {}): number[] {
  const map: number[] = [];
  const len = rawBlock.length;

  function skipFootnotePrefix(position: number): number {
    let next = position;
    if (options.skipFootnoteDefinitionPrefix) {
      const footnotePrefix = rawBlock.slice(next).match(/^\[\^[^\]\s]+\]:[ \t]*/);
      if (footnotePrefix) {
        next += footnotePrefix[0].length;
      } else {
        const continuationIndent = rawBlock.slice(next).match(/^(?: {4}|\t)/);
        if (continuationIndent) next += continuationIndent[0].length;
      }
    }
    return next;
  }

  function lineEnd(position: number): number {
    const newline = rawBlock.indexOf("\n", position);
    return newline === -1 ? len : newline;
  }

  function buildCodeBlockMap(): number[] {
    type CodeContainer = { kind: "blockquote" } | { kind: "list"; width: number };

    function skipOpeningContainers(position: number): {
      position: number;
      containers: CodeContainer[];
    } {
      let next = position;
      const containers: CodeContainer[] = [];
      while (next < len) {
        const blockquote = rawBlock.slice(next).match(/^ {0,3}>[ \t]?/);
        if (blockquote) {
          next += blockquote[0].length;
          containers.push({ kind: "blockquote" });
          continue;
        }
        const list = rawBlock.slice(next).match(/^(?: {0,3})(?:[-+*]|\d+[.)])[ \t]+/);
        if (list) {
          next += list[0].length;
          containers.push({ kind: "list", width: list[0].length });
          continue;
        }
        break;
      }
      return { position: next, containers };
    }

    function skipContinuationContainers(position: number, containers: CodeContainer[]): number {
      let next = position;
      for (const container of containers) {
        if (container.kind === "blockquote") {
          const blockquote = rawBlock.slice(next).match(/^ {0,3}>[ \t]?/);
          if (blockquote) next += blockquote[0].length;
          continue;
        }
        let remaining = container.width;
        while (remaining > 0 && (rawBlock[next] === " " || rawBlock[next] === "\t")) {
          next++;
          remaining--;
        }
      }
      return next;
    }

    const codeMap: number[] = [];
    const firstLine = skipOpeningContainers(skipFootnotePrefix(0));
    const firstContentStart = firstLine.position;
    const firstLineEnd = lineEnd(firstContentStart);
    const openingFence = rawBlock
      .slice(firstContentStart, firstLineEnd)
      .match(/^( {0,3})(`{3,}|~{3,})/);
    let position = 0;

    if (openingFence) {
      const fenceIndent = openingFence[1].length;
      const fenceCharacter = openingFence[2][0];
      const fenceLength = openingFence[2].length;
      position = firstLineEnd < len ? firstLineEnd + 1 : len;

      while (position < len) {
        let contentStart = skipFootnotePrefix(position);
        contentStart = skipContinuationContainers(contentStart, firstLine.containers);
        const contentEnd = lineEnd(contentStart);
        const closingFence = rawBlock
          .slice(contentStart, contentEnd)
          .match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (
          closingFence &&
          closingFence[1][0] === fenceCharacter &&
          closingFence[1].length >= fenceLength
        ) {
          break;
        }

        let remainingIndent = fenceIndent;
        while (remainingIndent > 0 && rawBlock[contentStart] === " ") {
          contentStart++;
          remainingIndent--;
        }
        for (let sourceIndex = contentStart; sourceIndex < contentEnd; sourceIndex++) {
          codeMap.push(sourceIndex);
        }
        if (contentEnd < len) codeMap.push(contentEnd);
        position = contentEnd + 1;
      }

      return codeMap;
    }

    while (position < len) {
      let contentStart = skipFootnotePrefix(position);
      contentStart = skipContinuationContainers(contentStart, firstLine.containers);
      const codeIndent = rawBlock.slice(contentStart).match(/^(?: {4}|\t)/);
      if (codeIndent) contentStart += codeIndent[0].length;
      const contentEnd = lineEnd(contentStart);
      for (let sourceIndex = contentStart; sourceIndex < contentEnd; sourceIndex++) {
        codeMap.push(sourceIndex);
      }
      if (contentEnd < len) codeMap.push(contentEnd);
      position = contentEnd + 1;
    }

    return codeMap;
  }

  if (options.codeBlock) return buildCodeBlockMap();

  function skipLinePrefixes(position: number): number {
    let next = skipFootnotePrefix(position);
    while (next < len) {
      const blockPrefix = rawBlock.slice(next).match(
        /^(?:[ \t]*>[ \t]*|[ \t]*[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|[ \t]*\d+[.)][ \t]+(?:\[[ xX]\][ \t]+)?|[ \t]{0,3}#{1,6}[ \t]+)/,
      );
      if (!blockPrefix) break;
      next += blockPrefix[0].length;
    }
    return next;
  }

  let i = skipLinePrefixes(0);

  while (i < len) {
    const ch = rawBlock[i];

    if (ch === "\n" && i === len - 1) {
      i++;
      continue;
    }
    if (ch === "\n") {
      map.push(i);
      i = skipLinePrefixes(i + 1);
      continue;
    }

    // Escaped char: skip the backslash, keep the escaped char.
    if (ch === "\\" && i + 1 < len && /[\\`*_{}[\]()#+\-.!~>|]/.test(rawBlock[i + 1])) {
      i++;
      map.push(i);
      i++;
      continue;
    }

    // Image: ![alt](url) → keep alt text.
    if (ch === "!" && i + 1 < len && rawBlock[i + 1] === "[") {
      const closeBracket = rawBlock.indexOf("]", i + 2);
      if (closeBracket !== -1 && closeBracket + 1 < len && rawBlock[closeBracket + 1] === "(") {
        const closeParen = rawBlock.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          for (let j = i + 2; j < closeBracket; j++) map.push(j);
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Footnote reference: [^label] — not rendered text.
    if (ch === "[" && rawBlock[i + 1] === "^") {
      const closeBracket = rawBlock.indexOf("]", i + 2);
      const label = rawBlock.slice(i + 2, closeBracket);
      if (options.footnoteReferenceLabels?.includes(label)) {
        i = closeBracket + 1;
        continue;
      }
    }

    // Link: [text](url) / [text][ref] → keep text.
    if (ch === "[") {
      const closeBracket = rawBlock.indexOf("]", i + 1);
      if (closeBracket !== -1 && closeBracket + 1 < len && rawBlock[closeBracket + 1] === "(") {
        const closeParen = rawBlock.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          for (let j = i + 1; j < closeBracket; j++) map.push(j);
          i = closeParen + 1;
          continue;
        }
      }
      if (closeBracket !== -1 && closeBracket + 1 < len && rawBlock[closeBracket + 1] === "[") {
        const closeRef = rawBlock.indexOf("]", closeBracket + 2);
        if (closeRef !== -1) {
          for (let j = i + 1; j < closeBracket; j++) map.push(j);
          i = closeRef + 1;
          continue;
        }
      }
    }

    // Strikethrough: ~~text~~ → skip markers.
    if (ch === "~" && i + 1 < len && rawBlock[i + 1] === "~") {
      i += 2;
      continue;
    }

    // Bold/italic markers.
    if (ch === "*" || ch === "_") {
      let count = 0;
      while (i + count < len && rawBlock[i + count] === ch) count++;
      if (count <= 3) {
        i += count;
        continue;
      }
    }

    // Inline code: skip backtick delimiters, map content.
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < len && rawBlock[i + ticks] === "`") ticks++;
      i += ticks;
      while (i < len) {
        let closeTicks = 0;
        while (i + closeTicks < len && rawBlock[i + closeTicks] === "`") closeTicks++;
        if (closeTicks === ticks) {
          i += ticks;
          break;
        }
        if (closeTicks > 0) {
          for (let j = 0; j < closeTicks; j++) map.push(i + j);
          i += closeTicks;
        } else {
          map.push(i);
          i++;
        }
      }
      continue;
    }

    // HTML tags.
    if (ch === "<" && i + 1 < len && (rawBlock[i + 1] === "/" || /[a-zA-Z]/.test(rawBlock[i + 1]))) {
      const closeAngle = rawBlock.indexOf(">", i + 1);
      if (closeAngle !== -1) {
        i = closeAngle + 1;
        continue;
      }
    }

    map.push(i);
    i++;
  }

  return map;
}

function textOffsetToSourceOffset(
  textOffset: number,
  rawMarkdown: string,
  blockSourceStart: number,
  blockSourceEnd: number,
  options: SourceMapOptions,
): number {
  const rawBlock = rawMarkdown.slice(blockSourceStart, blockSourceEnd);
  const posMap = buildSourceMap(rawBlock, options);
  if (textOffset < posMap.length) {
    return blockSourceStart + posMap[textOffset];
  }
  return blockSourceEnd;
}

/** Convert a browser Selection to raw markdown source offsets. */
export function selectionToSourceOffset(
  selection: Selection,
  rawMarkdown: string,
): SourceOffset | null {
  if (selection.rangeCount === 0) return null;

  const range = selection.getRangeAt(0);
  if (
    isInsideGeneratedControl(range.startContainer) ||
    isInsideGeneratedControl(range.endContainer)
  ) {
    return null;
  }
  const selectedText = getRangeText(range);
  if (!selectedText.trim()) return null;

  const startEl = findSourceElement(range.startContainer);
  const endEl = findSourceElement(range.endContainer);
  if (!startEl) return null;

  const startBlockStart = parseInt(startEl.getAttribute("data-source-start") || "0", 10);
  const startBlockEnd = parseInt(
    startEl.getAttribute("data-source-end") || String(rawMarkdown.length),
    10,
  );
  const effectiveEndEl = endEl || startEl;
  const endBlockStart = parseInt(effectiveEndEl.getAttribute("data-source-start") || "0", 10);
  const endBlockEnd = parseInt(
    effectiveEndEl.getAttribute("data-source-end") || String(rawMarkdown.length),
    10,
  );

  const startTextOffset = getTextOffsetInElement(startEl, range.startContainer, range.startOffset);

  // Single-block selection: fuzzy match.
  if (startEl === effectiveEndEl) {
    const approximateStart = startBlockStart + startTextOffset;
    const match = fuzzyFindInSource(rawMarkdown, selectedText, approximateStart);
    if (match) {
      return {
        startOffset: match.start,
        endOffset: match.end,
        selectedText: rawMarkdown.slice(match.start, match.end),
        contextBefore: rawMarkdown.slice(Math.max(0, match.start - CONTEXT_LENGTH), match.start),
        contextAfter: rawMarkdown.slice(match.end, match.end + CONTEXT_LENGTH),
      };
    }
  }

  // Cross-block (or fuzzy match failed): map each endpoint through the
  // syntax-stripping source map.
  const startSourceOffset = textOffsetToSourceOffset(
    startTextOffset,
    rawMarkdown,
    startBlockStart,
    startBlockEnd,
    sourceMapOptionsForElement(startEl),
  );

  const endTextOffset = getTextOffsetInElement(effectiveEndEl, range.endContainer, range.endOffset);
  const endSourceOffset =
    endTextOffset === 0 && startEl !== effectiveEndEl
      ? endBlockStart
      : textOffsetToSourceOffset(
          endTextOffset,
          rawMarkdown,
          endBlockStart,
          endBlockEnd,
          sourceMapOptionsForElement(effectiveEndEl),
        );

  return {
    startOffset: startSourceOffset,
    endOffset: endSourceOffset,
    selectedText,
    contextBefore: rawMarkdown.slice(Math.max(0, startSourceOffset - CONTEXT_LENGTH), startSourceOffset),
    contextAfter: rawMarkdown.slice(endSourceOffset, endSourceOffset + CONTEXT_LENGTH),
  };
}
