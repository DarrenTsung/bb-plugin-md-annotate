/**
 * Whitespace-normalized text matching, shared by the server's re-anchoring
 * (store.ts) and the client's highlight placement (client/highlight.ts).
 *
 * A selection made across a soft-wrapped markdown line stores the DOM's text,
 * whose whitespace never byte-matches the raw file (the wrap indentation is
 * gone, newlines may differ) — so exact matching strands the annotation as
 * stale even though the text is untouched. Collapsing every whitespace run to
 * a single space on both sides makes them comparable, and the index map turns
 * a normalized hit back into raw offsets.
 */

/**
 * Collapse every whitespace run to a single space (leading runs dropped),
 * keeping a map from each normalized character back to its original index.
 */
export function normalizeWithMap(s: string): { text: string; map: number[] } {
  let text = "";
  const map: number[] = [];
  let pendingWs = -1;
  for (let i = 0; i < s.length; i++) {
    if (/\s/.test(s[i])) {
      if (pendingWs === -1) pendingWs = i;
    } else {
      if (pendingWs !== -1 && text.length > 0) {
        text += " ";
        map.push(pendingWs);
      }
      pendingWs = -1;
      text += s[i];
      map.push(i);
    }
  }
  return { text, map };
}

/** The needle-side normalization matching `normalizeWithMap`'s haystack. */
export function normalizeNeedle(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}
