import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { AnnotationStore, MIGRATIONS } from "../src/store.js";
import { normalizeLineEndings } from "../src/textNormalize.js";
import { Queue } from "../src/queue.js";
import { isQuestion } from "../src/format.js";

const FILE_KEY = "host_1:/work/docs/test.md";
const THREAD = "thr_1";

const DOC = `# Title

This is the first paragraph with some interesting content in it.

## Section two

Another paragraph here for context.
`;

function makeHarness() {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.exec(sql);
  const store = new AnnotationStore(db);
  let content = DOC;
  const queue = new Queue({
    store,
    ensureFresh: async (fileKey) => {
      const changed = store.reanchor(fileKey, content);
      void changed;
      return { content, displayPath: "docs/test.md" };
    },
    broadcast: () => {},
  });
  store.linkFile(FILE_KEY, THREAD, "docs/test.md", "proj_1");
  return {
    store,
    queue,
    setContent(next: string) {
      content = normalizeLineEndings(next);
      store.reanchor(FILE_KEY, content);
    },
  };
}

function annotate(h: ReturnType<typeof makeHarness>, text: string, kind: "comment" | "question" = "comment") {
  const idx = DOC.indexOf(text);
  return h.store.create(FILE_KEY, "docs/test.md", {
    selectedText: text,
    startOffset: idx,
    endOffset: idx + text.length,
    contextBefore: DOC.slice(Math.max(0, idx - 20), idx),
    contextAfter: DOC.slice(idx + text.length, idx + text.length + 20),
    commentText: `Comment on ${text}`,
    kind,
  });
}

describe("thread ownership", () => {
  it("an annotation is only visible to the thread it was created in", async () => {
    const db = new Database(":memory:");
    for (const sql of MIGRATIONS) db.exec(sql);
    const store = new AnnotationStore(db);
    const queue = new Queue({
      store,
      ensureFresh: async () => ({ content: DOC, displayPath: "docs/test.md" }),
      broadcast: () => {},
    });
    // The same file is linked to two threads (both opened it), but the
    // annotation is created in thread A only.
    store.linkFile(FILE_KEY, "thr_a", "docs/test.md", "proj_1");
    store.linkFile(FILE_KEY, "thr_b", "docs/test.md", "proj_1");
    const idx = DOC.indexOf("first paragraph");
    store.create(
      FILE_KEY,
      "docs/test.md",
      {
        selectedText: "first paragraph",
        startOffset: idx,
        endOffset: idx + "first paragraph".length,
        contextBefore: "",
        contextAfter: "",
        commentText: "Created in A",
      },
      "thr_a",
    );

    const statusA = await queue.status("thr_a");
    expect(statusA.text).toContain("first paragraph");
    const statusB = await queue.status("thr_b");
    expect(statusB.text).not.toContain("first paragraph");
    expect(statusB.text).toContain("No pending annotations");
  });

  it("legacy annotations without a thread stay reachable through file links", async () => {
    const db = new Database(":memory:");
    for (const sql of MIGRATIONS) db.exec(sql);
    const store = new AnnotationStore(db);
    const queue = new Queue({
      store,
      ensureFresh: async () => ({ content: DOC, displayPath: "docs/test.md" }),
      broadcast: () => {},
    });
    store.linkFile(FILE_KEY, "thr_c", "docs/test.md", "proj_1");
    const idx = DOC.indexOf("first paragraph");
    store.create(FILE_KEY, "docs/test.md", {
      selectedText: "first paragraph",
      startOffset: idx,
      endOffset: idx + "first paragraph".length,
      contextBefore: "",
      contextAfter: "",
      commentText: "Legacy",
    });
    const status = await queue.status("thr_c");
    expect(status.text).toContain("first paragraph");
  });
});

describe("queue one-at-a-time discipline", () => {
  it("next takes the oldest pending annotation and marks it working", async () => {
    const h = makeHarness();
    annotate(h, "first paragraph");
    annotate(h, "Section two");

    const out = await h.queue.next(THREAD);
    expect(out.text).toContain("first paragraph");
    expect(out.text).toContain("annotations_reply");
    expect(out.text).toContain("Remaining: 1");

    // The oldest (first paragraph) should be the one marked working.
    const all = h.store.listAnnotations(FILE_KEY);
    const working = all.filter((a) => a.working);
    expect(working).toHaveLength(1);
    expect(working[0].selectedText).toBe("first paragraph");
  });

  it("refuses to advance while an annotation is in progress", async () => {
    const h = makeHarness();
    annotate(h, "first paragraph");
    annotate(h, "Section two");
    await h.queue.next(THREAD);

    const second = await h.queue.next(THREAD);
    expect(second.text).toContain("Cannot advance");
    expect(second.text).toContain("still in progress");
  });

  it("reply clears working; next then advances", async () => {
    const h = makeHarness();
    annotate(h, "first paragraph");
    annotate(h, "Section two");
    await h.queue.next(THREAD);
    const id = h.store.inProgressForThread(THREAD)[0].annotation.id;

    const reply = await h.queue.reply(THREAD, id, "Reworded it.", true);
    expect(reply.text).toContain("replied + resolved");
    const after = h.store.getAnnotation(FILE_KEY, id)!;
    expect(after.status).toBe("resolved");
    expect(after.working).toBe(false);
    expect(after.comments.at(-1)).toMatchObject({ author: "agent", text: "Reworded it." });

    const next = await h.queue.next(THREAD);
    expect(next.text).toContain("Section two");
  });

  it("blocks reply when the user added comments after the agent read it", async () => {
    const h = makeHarness();
    const a = annotate(h, "first paragraph");
    await h.queue.next(THREAD); // marks read
    // Ensure the new comment lands strictly after the agent's read cursor.
    await new Promise((r) => setTimeout(r, 5));
    h.store.addComment(FILE_KEY, a.id, "user", "Actually, also fix the heading.");
    const reply = await h.queue.reply(THREAD, a.id, "Done.", false);
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("new user comment(s)");
    // The block surfaces the new comments inline, then marks them read, so
    // the agent can address them and retry the same reply.
    expect(reply.text).toContain("Actually, also fix the heading.");
    const reply2 = await h.queue.reply(THREAD, a.id, "Done now.", true);
    expect(reply2.isError).toBeFalsy();
    expect(reply2.text).toContain("replied + resolved");
  });

  it("re-shows an in-progress annotation that gained new user comments", async () => {
    const h = makeHarness();
    const a = annotate(h, "first paragraph");
    await h.queue.next(THREAD);
    await new Promise((r) => setTimeout(r, 5));
    h.store.addComment(FILE_KEY, a.id, "user", "Follow-up question");
    const out = await h.queue.next(THREAD);
    expect(out.text).toContain("re-showing an in-progress annotation");
    expect(out.text).toContain("Follow-up question");
  });

  it("resolve requires a reply first", async () => {
    const h = makeHarness();
    const a = annotate(h, "first paragraph");
    const out = await h.queue.resolve(THREAD, a.id);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("Cannot resolve without replying first");
  });
});

describe("question vs comment", () => {
  it("formats a question as answer-only", async () => {
    const h = makeHarness();
    const a = annotate(h, "first paragraph", "question");
    expect(isQuestion(a)).toBe(true);
    await h.queue.next(THREAD);
    const out = await h.queue.show(THREAD, a.id);
    expect(out.text).toContain("QUESTION");
    expect(out.text).toContain("Do NOT edit the document");
  });
});

describe("re-anchoring", () => {
  it("re-anchors offsets after an edit above the selection", () => {
    const h = makeHarness();
    const a = annotate(h, "Another paragraph");
    const newContent =
      "# Title\n\nPrefixed text.\n\n## Section two\n\nAnother paragraph here for context.\n";
    h.setContent(newContent);
    const moved = h.store.getAnnotation(FILE_KEY, a.id)!;
    expect(moved.stale).toBe(false);
    expect(newContent.slice(moved.startOffset, moved.endOffset)).toBe("Another paragraph");
  });

  it("marks stale when the selected text disappears", () => {
    const h = makeHarness();
    const a = annotate(h, "Another paragraph");
    h.setContent("# Title\n\nThis paragraph is gone now.\n");
    const s = h.store.getAnnotation(FILE_KEY, a.id)!;
    expect(s.stale).toBe(true);
  });
});

describe("status and no-pending", () => {
  it("reports no pending when the thread has no linked files", async () => {
    const db = new Database(":memory:");
    for (const sql of MIGRATIONS) db.exec(sql);
    const store = new AnnotationStore(db);
    const queue = new Queue({
      store,
      ensureFresh: async () => null,
      broadcast: () => {},
    });
    const out = await queue.next("thr_unlinked");
    expect(out.text).toContain("No pending annotations");
    expect(out.text).toContain("No files linked to this thread");
  });
});
