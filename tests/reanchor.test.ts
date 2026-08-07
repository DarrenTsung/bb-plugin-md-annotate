import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { AnnotationStore, MIGRATIONS } from "../src/store.js";
import { normalizeNeedle, normalizeWithMap } from "../src/textNormalize.js";

const FILE_KEY = "host_1:/work/docs/wrap.md";

// A list item hard-wrapped in the source: the rendered DOM shows
// "…placeholder and I do not love it." but the raw file carries the wrap
// newline plus continuation indentation.
const DOC = `# Doc

1. The name. "Placeholder" is a placeholder and I do not
   love it.
2. Something else entirely.
`;

function makeStore() {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.exec(sql);
  return new AnnotationStore(db);
}

describe("normalizeWithMap", () => {
  it("collapses whitespace runs and maps back to raw offsets", () => {
    const raw = "a  b\n   c";
    const { text, map } = normalizeWithMap(raw);
    expect(text).toBe("a b c");
    expect(raw[map[0]]).toBe("a");
    expect(raw[map[2]]).toBe("b");
    expect(raw[map[4]]).toBe("c");
  });

  it("drops leading whitespace", () => {
    expect(normalizeWithMap("   x y").text).toBe("x y");
  });
});

describe("reanchor with soft-wrapped selections", () => {
  it("heals a DOM-captured selection that never byte-matched the raw file", () => {
    const store = makeStore();
    // What the browser selection produced: rendered text, wrap indentation
    // gone, trailing newline included. Never equal to any raw slice.
    const domText = " do not\nlove it.\n";
    const rawStart = DOC.indexOf(" do not");
    const a = store.create(FILE_KEY, "docs/wrap.md", {
      selectedText: domText,
      startOffset: rawStart,
      endOffset: rawStart + domText.length + 3, // raw span includes "   " indent
      contextBefore: "is a placeholder and I",
      contextAfter: "2. Something else entirely.",
      commentText: "testing",
      kind: "comment",
    });

    store.reanchor(FILE_KEY, DOC);
    const after = store.getAnnotation(FILE_KEY, a.id)!;
    expect(after.stale).toBe(false);
    // Healed to the exact raw slice, so the next pass matches byte-for-byte.
    expect(DOC.slice(after.startOffset, after.endOffset)).toBe(after.selectedText);
    expect(normalizeNeedle(after.selectedText)).toBe(normalizeNeedle(domText));

    // And it stays anchored on a second pass with no changes.
    store.reanchor(FILE_KEY, DOC);
    expect(store.getAnnotation(FILE_KEY, a.id)!.stale).toBe(false);
  });

  it("still marks truly deleted text stale", () => {
    const store = makeStore();
    const a = store.create(FILE_KEY, "docs/wrap.md", {
      selectedText: "Something else entirely.",
      startOffset: DOC.indexOf("Something else"),
      endOffset: DOC.indexOf("Something else") + "Something else entirely.".length,
      contextBefore: "love it.\n2. ",
      contextAfter: "\n",
      commentText: "gone soon",
      kind: "comment",
    });
    const edited = DOC.replace("2. Something else entirely.\n", "");
    store.reanchor(FILE_KEY, edited);
    expect(store.getAnnotation(FILE_KEY, a.id)!.stale).toBe(true);
  });
});
