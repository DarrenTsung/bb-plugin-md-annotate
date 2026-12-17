import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { formatInstructions } from "../src/format.js";
import {
  createDocumentReviewRequests,
  pendingAnnotationBadge,
  requestDocumentReview,
  reviewAnnotationsButton,
  snapshotDocumentReview,
  type DocumentReviewThreadView,
  type DocumentReviewTimelineRow,
} from "../src/review.js";
import { AnnotationStore, MIGRATIONS } from "../src/store.js";
import type { Annotation } from "../src/types.js";

function annotation(over: Partial<Annotation> = {}): Annotation {
  return {
    id: "ann_1",
    fileKey: "host_1:/work/docs/test.md",
    filePath: "docs/test.md",
    selectedText: "paragraph",
    startOffset: 0,
    endOffset: 9,
    contextBefore: "",
    contextAfter: "",
    status: "open",
    stale: false,
    working: false,
    comments: [
      { id: "c1", author: "user", text: "Please look", createdAt: "2020-01-01T00:00:00.000Z" },
    ],
    createdAt: "2020-01-01T00:00:00.000Z",
    updatedAt: "2020-01-01T00:00:00.000Z",
    ...over,
  };
}

describe("review annotations button", () => {
  it("reads Review annotations (0) and is unavailable before the document is open", () => {
    expect(reviewAnnotationsButton(null)).toEqual({
      count: 0,
      label: "Review annotations (0)",
      disabled: true,
    });
    expect(reviewAnnotationsButton(undefined)).toEqual({
      count: 0,
      label: "Review annotations (0)",
      disabled: true,
    });
    expect(reviewAnnotationsButton([])).toEqual({
      count: 0,
      label: "Review annotations (0)",
      disabled: true,
    });
  });

  it("counts every open annotation and leaves accepted and deleted ones out", () => {
    const loaded = [
      annotation({ id: "open-user" }),
      annotation({
        id: "in-progress",
        working: true,
        threadId: "thr_other",
      }),
      annotation({
        id: "answered",
        comments: [
          { id: "c1", author: "user", text: "Please look", createdAt: "2020-01-01T00:00:00.000Z" },
          { id: "c2", author: "agent", text: "Done", createdAt: "2020-01-02T00:00:00.000Z" },
        ],
      }),
      annotation({ id: "other-thread", threadId: "thr_other" }),
      annotation({ id: "accepted", status: "resolved" }),
      annotation({ id: "removed", status: "deleted" }),
    ];

    expect(reviewAnnotationsButton(loaded)).toEqual({
      count: 4,
      label: "Review annotations (4)",
      disabled: false,
    });
    expect(reviewAnnotationsButton([annotation({ id: "reopened", status: "open" })])).toEqual({
      count: 1,
      label: "Review annotations (1)",
      disabled: false,
    });
    expect(reviewAnnotationsButton([annotation({ status: "resolved" })])).toEqual({
      count: 0,
      label: "Review annotations (0)",
      disabled: true,
    });
  });

  it("keeps the pending badge on pending annotations only, beside an enabled review button", () => {
    const pending = annotation({ id: "pending" });
    const inProgress = annotation({ id: "in-progress", working: true });
    const answered = annotation({
      id: "answered",
      comments: [
        { id: "c1", author: "user", text: "Please look", createdAt: "2020-01-01T00:00:00.000Z" },
        { id: "c2", author: "agent", text: "Done", createdAt: "2020-01-02T00:00:00.000Z" },
      ],
    });
    const otherThread = annotation({ id: "other-thread", threadId: "thr_other", working: true });
    const loaded = [pending, inProgress, answered, otherThread];

    expect(reviewAnnotationsButton(loaded)).toEqual({
      count: 4,
      label: "Review annotations (4)",
      disabled: false,
    });
    expect(pendingAnnotationBadge(loaded)).toEqual({ count: 1, label: "1 pending" });
    expect(pendingAnnotationBadge([inProgress, answered, otherThread])).toBeNull();
    expect(pendingAnnotationBadge(null)).toBeNull();
    expect(pendingAnnotationBadge([])).toBeNull();
  });
});

const FILE_KEY = "host_1:/work/docs/guide.md";
const OTHER_FILE = "host_1:/work/docs/other.md";
const PANEL_THREAD = "thr_panel";
const OTHER_THREAD = "thr_neighbor";

function openStore() {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.exec(sql);
  const store = new AnnotationStore(db);
  store.linkFile(FILE_KEY, PANEL_THREAD, "docs/guide.md", "proj_1");
  store.linkFile(FILE_KEY, OTHER_THREAD, "docs/guide.md", "proj_1");
  store.linkFile(OTHER_FILE, PANEL_THREAD, "docs/other.md", "proj_1");
  return { db, store };
}

function createAt(
  db: Database.Database,
  store: AnnotationStore,
  fileKey: string,
  filePath: string,
  createdAt: string,
  threadId: string | null,
  commentText: string,
) {
  const annotation = store.create(
    fileKey,
    filePath,
    {
      selectedText: "paragraph",
      startOffset: 0,
      endOffset: 9,
      contextBefore: "",
      contextAfter: "",
      commentText,
    },
    threadId,
  );
  db.prepare("UPDATE annotations SET created_at = ? WHERE id = ?").run(createdAt, annotation.id);
  return annotation.id;
}

function fingerprint(store: AnnotationStore, fileKey: string, id: string) {
  const annotation = store.getAnnotation(fileKey, id);
  if (!annotation) return null;
  return {
    status: annotation.status,
    working: annotation.working,
    comments: annotation.comments.map((comment) => ({
      author: comment.author,
      text: comment.text,
    })),
  };
}

describe("document review snapshot", () => {
  it("lists reply ids and do-not-reply ids oldest first without changing annotations", () => {
    const { db, store } = openStore();
    const newerReply = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-03T00:00:00.000Z",
      PANEL_THREAD,
      "Newer user comment",
    );
    const legacyReply = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      null,
      "Legacy comment with no thread",
    );
    const inProgressReply = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-02T00:00:00.000Z",
      PANEL_THREAD,
      "Taken but still needs a reply",
    );
    store.setWorking(FILE_KEY, inProgressReply, true);
    const answered = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-04T00:00:00.000Z",
      PANEL_THREAD,
      "Already answered by the agent",
    );
    store.addComment(FILE_KEY, answered, "agent", "The agent already replied");
    const otherThread = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      OTHER_THREAD,
      "Owned by the neighbor thread",
    );
    const otherDocument = createAt(
      db,
      store,
      OTHER_FILE,
      "docs/other.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Another document stays on the queue",
    );
    const accepted = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Accepted as done",
    );
    store.updateStatus(FILE_KEY, accepted, "resolved");
    const removed = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Deleted annotation",
    );
    store.softDelete(FILE_KEY, removed);

    const before = [legacyReply, inProgressReply, newerReply, answered, otherThread, accepted, removed].map(
      (id) => fingerprint(store, FILE_KEY, id),
    );

    expect(snapshotDocumentReview(store, PANEL_THREAD, FILE_KEY)).toEqual({
      replyIds: [legacyReply, inProgressReply, newerReply],
      doNotReplyIds: [answered],
    });

    const after = [legacyReply, inProgressReply, newerReply, answered, otherThread, accepted, removed].map(
      (id) => fingerprint(store, FILE_KEY, id),
    );
    expect(after).toEqual(before);
    expect(fingerprint(store, OTHER_FILE, otherDocument)?.comments[0]?.text).toBe(
      "Another document stays on the queue",
    );
  });

  it("can have an empty reply list while the document still has open annotations", () => {
    const { db, store } = openStore();
    const answered = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-02T00:00:00.000Z",
      PANEL_THREAD,
      "Answered",
    );
    store.addComment(FILE_KEY, answered, "agent", "Already replied");
    const otherThread = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      OTHER_THREAD,
      "Neighbor",
    );

    expect(snapshotDocumentReview(store, PANEL_THREAD, FILE_KEY)).toEqual({
      replyIds: [],
      doNotReplyIds: [answered],
    });
    expect(reviewAnnotationsButton(store.listAnnotations(FILE_KEY)).count).toBe(2);
    expect(store.getAnnotation(FILE_KEY, otherThread)?.status).toBe("open");
  });
});

const REVIEW_INSTRUCTIONS = `This is a document review of this document only. Other documents linked to this thread stay on the normal queue. Answer only the reply ids. Use annotations_show and annotations_reply. Do not call annotations_next, annotations_start, or annotations_resolve. Do not mark an annotation in progress.

Read each reply id before replying. Skip a reply id whose latest comment is already the agent's. Answer a newer user comment. Put the full answer in the reply and pass resolve: false. Leave the annotation open. You may call annotations_show on a do-not-reply id only to read the user's wording. Do not reply to those ids.

End with exactly one chat message, in the language of the user comments on this thread's open annotations of this document, including the do-not-reply ids. If there are no such user comments, write that message in English. Do not repeat each reply in the chat.`;

function expectedReviewMessage(displayPath: string, replyIds: string[], doNotReplyIds: string[]): string {
  const lines = (ids: string[]) => (ids.length === 0 ? "(none)" : ids.join("\n"));
  return `Review annotations on \`${displayPath}\`.

Document: ${displayPath}
Reply to these annotation ids:
${lines(replyIds)}
Do not reply to these open annotation ids:
${lines(doNotReplyIds)}

${REVIEW_INSTRUCTIONS}`;
}

describe("sending a document review", () => {
  it("sends one queue-if-active request to the panel thread and does not change annotations", async () => {
    const { db, store } = openStore();
    const older = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "SECRET_OLDER_COMMENT",
    );
    const newer = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-02T00:00:00.000Z",
      PANEL_THREAD,
      "SECRET_NEWER_COMMENT",
    );
    const answered = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-03T00:00:00.000Z",
      PANEL_THREAD,
      "SECRET_ANSWERED_COMMENT",
    );
    store.addComment(FILE_KEY, answered, "agent", "SECRET_AGENT_REPLY");
    const before = [older, newer, answered].map((id) => fingerprint(store, FILE_KEY, id));
    const writes: Array<{ threadId: string; mode: string; text: string }> = [];

    const result = await requestDocumentReview(
      store,
      {
        panelThreadId: PANEL_THREAD,
        fileKey: FILE_KEY,
        displayPath: "docs/guide.md",
      },
      async (message) => {
        writes.push(message);
      },
    );

    expect(result).toEqual({ sent: true });
    expect(writes).toEqual([
      {
        threadId: PANEL_THREAD,
        mode: "queue-if-active",
        text: expectedReviewMessage("docs/guide.md", [older, newer], [answered]),
      },
    ]);
    expect(writes[0].text).not.toContain("SECRET_OLDER_COMMENT");
    expect(writes[0].text).not.toContain("SECRET_NEWER_COMMENT");
    expect(writes[0].text).not.toContain("SECRET_ANSWERED_COMMENT");
    expect(writes[0].text).not.toContain("SECRET_AGENT_REPLY");
    expect([older, newer, answered].map((id) => fingerprint(store, FILE_KEY, id))).toEqual(before);

    const sent = writes[0].text;
    const createdLater = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-02-01T00:00:00.000Z",
      PANEL_THREAD,
      "SECRET_LATER_COMMENT",
    );
    store.updateStatus(FILE_KEY, older, "resolved");
    store.updateStatus(FILE_KEY, newer, "resolved");
    store.updateStatus(FILE_KEY, answered, "resolved");
    store.updateStatus(FILE_KEY, createdLater, "resolved");
    expect(reviewAnnotationsButton(store.listAnnotations(FILE_KEY)).count).toBe(0);
    expect(writes).toHaveLength(1);
    expect(writes[0].text).toBe(sent);
    expect(sent).not.toContain(createdLater);
  });

  it("still sends when the reply list is empty and writes both empty lists as (none)", async () => {
    const { db, store } = openStore();
    const answered = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "SECRET_ANSWERED_COMMENT",
    );
    store.addComment(FILE_KEY, answered, "agent", "SECRET_AGENT_REPLY");
    const writes: Array<{ threadId: string; mode: string; text: string }> = [];

    const answeredResult = await requestDocumentReview(
      store,
      {
        panelThreadId: PANEL_THREAD,
        fileKey: FILE_KEY,
        displayPath: "docs/guide.md",
      },
      async (message) => {
        writes.push(message);
      },
    );

    expect(answeredResult).toEqual({ sent: true });
    expect(writes).toEqual([
      {
        threadId: PANEL_THREAD,
        mode: "queue-if-active",
        text: expectedReviewMessage("docs/guide.md", [], [answered]),
      },
    ]);

    const neighborOnly = openStore();
    createAt(
      neighborOnly.db,
      neighborOnly.store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      OTHER_THREAD,
      "SECRET_NEIGHBOR_COMMENT",
    );
    const neighborWrites: Array<{ threadId: string; mode: string; text: string }> = [];
    const neighborResult = await requestDocumentReview(
      neighborOnly.store,
      {
        panelThreadId: PANEL_THREAD,
        fileKey: FILE_KEY,
        displayPath: "docs/guide.md",
      },
      async (message) => {
        neighborWrites.push(message);
      },
    );

    expect(reviewAnnotationsButton(neighborOnly.store.listAnnotations(FILE_KEY)).count).toBe(1);
    expect(neighborResult).toEqual({ sent: true });
    expect(neighborWrites).toEqual([
      {
        threadId: PANEL_THREAD,
        mode: "queue-if-active",
        text: expectedReviewMessage("docs/guide.md", [], []),
      },
    ]);
    expect(neighborWrites[0].threadId).not.toBe(OTHER_THREAD);
    expect(neighborWrites[0].text).not.toContain("SECRET_NEIGHBOR_COMMENT");
  });

  it("sends nothing when the loaded document has no open annotations", async () => {
    const { db, store } = openStore();
    const accepted = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Accepted",
    );
    store.updateStatus(FILE_KEY, accepted, "resolved");
    const writes: unknown[] = [];

    const result = await requestDocumentReview(
      store,
      {
        panelThreadId: PANEL_THREAD,
        fileKey: FILE_KEY,
        displayPath: "docs/guide.md",
      },
      async (message) => {
        writes.push(message);
      },
    );

    expect(reviewAnnotationsButton(store.listAnnotations(FILE_KEY)).disabled).toBe(true);
    expect(result).toEqual({ sent: false });
    expect(writes).toEqual([]);
  });
});

describe("document review instructions", () => {
  it("keeps resolve true and then tells a document review to pass resolve false", () => {
    const question = formatInstructions(
      annotation({
        comments: [
          {
            id: "c1",
            author: "user",
            text: "Why?",
            kind: "question",
            createdAt: "2020-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    const comment = formatInstructions(annotation());
    for (const text of [question, comment]) {
      const resolveTrue = text.indexOf("Pass resolve: true when the comment is fully addressed");
      const reviewFalse = text.indexOf(
        "If this reply is part of a document review, pass resolve: false and do not accept the annotation.",
      );
      expect(resolveTrue).toBeGreaterThan(-1);
      expect(reviewFalse).toBeGreaterThan(resolveTrue);
    }
    expect(question).toContain("do NOT edit the source document");
    expect(comment).toContain("mention what you changed in the reply");
  });

  it("adds a document review branch and leaves one-at-a-time resolve true in place", () => {
    const skill = readFileSync(new URL("../skills/annotate/SKILL.md", import.meta.url), "utf8");
    const flowAt = skill.indexOf("## The flow");
    const reviewAt = skill.indexOf("## Document review");
    expect(flowAt).toBeGreaterThan(-1);
    expect(reviewAt).toBeGreaterThan(flowAt);
    expect(skill.slice(0, reviewAt)).toContain("One at a time");
    expect(skill.slice(0, reviewAt)).toContain("resolve: true");

    const review = skill.slice(reviewAt);
    expect(review).toContain("Review annotations on `");
    expect(review).toContain("resolve: false");
    expect(review).toContain("annotations_show");
    expect(review).toContain("annotations_reply");
    expect(review).toContain("annotations_next");
    expect(review).toContain("annotations_start");
    expect(review).toContain("annotations_resolve");
    expect(review).toContain("exactly one chat message");
    expect(review).toContain("Do not repeat each reply in the chat");
  });
});

const ALREADY_IN_PROGRESS = "A review of this document is already in progress.";
const NEEDS_THREAD = "Open this document from a thread to review it.";
const SEND_FAILED = "Could not start the review.";

function reviewThread(options: {
  status?: "idle" | "starting" | "active" | "stopping" | "error";
  queued?: string[];
  pages?: Array<{
    rows: DocumentReviewTimelineRow[];
    hasOlderRows?: boolean;
    olderCursor?: { anchorSeq: number; anchorId: string } | null;
    /** Returned when the gate asks for this older cursor. The latest page omits it. */
    servedFor?: { beforeAnchorSeq: string; beforeAnchorId: string };
  }>;
  failStatus?: boolean;
  failQueue?: boolean;
  failTimeline?: boolean;
}): { thread: DocumentReviewThreadView; timelineCalls: Array<{ beforeAnchorSeq?: string; beforeAnchorId?: string }> } {
  const timelineCalls: Array<{ beforeAnchorSeq?: string; beforeAnchorId?: string }> = [];
  const thread: DocumentReviewThreadView = {
    async status() {
      if (options.failStatus) throw new Error("status unavailable");
      return options.status ?? "idle";
    },
    async queuedTexts() {
      if (options.failQueue) throw new Error("queue unavailable");
      return options.queued ?? [];
    },
    async timeline(args) {
      timelineCalls.push(
        args.beforeAnchorSeq
          ? { beforeAnchorSeq: args.beforeAnchorSeq, beforeAnchorId: args.beforeAnchorId }
          : {},
      );
      if (options.failTimeline) throw new Error("timeline unavailable");
      const page = (options.pages ?? []).find((candidate) => {
        if (!args.beforeAnchorSeq && !args.beforeAnchorId) return !candidate.servedFor;
        const servedFor = candidate.servedFor;
        return (
          servedFor?.beforeAnchorSeq === args.beforeAnchorSeq &&
          servedFor?.beforeAnchorId === args.beforeAnchorId
        );
      });
      if (!page) throw new Error(`timeline page ${timelineCalls.length} was not provided`);
      return {
        rows: page.rows,
        timelinePage: {
          hasOlderRows: page.hasOlderRows ?? false,
          olderCursor: page.olderCursor ?? null,
        },
      };
    },
  };
  return { thread, timelineCalls };
}

function turnRow(args: {
  turnId: string;
  seq: number;
  status: "pending" | "completed" | "error" | "interrupted";
  userText?: string;
}): DocumentReviewTimelineRow {
  return {
    kind: "turn",
    id: `turn-${args.turnId}`,
    turnId: args.turnId,
    status: args.status,
    sourceSeqStart: args.seq,
    children:
      args.userText === undefined
        ? []
        : [
            {
              kind: "conversation",
              role: "user",
              turnId: args.turnId,
              text: args.userText,
              sourceSeqStart: args.seq - 1,
            },
          ],
  };
}

describe("refusing a duplicate document review", () => {
  it("does not send when the panel has no thread and shows the open-from-thread toast", async () => {
    const { db, store } = openStore();
    createAt(db, store, FILE_KEY, "docs/guide.md", "2020-01-01T00:00:00.000Z", PANEL_THREAD, "Needs a review");
    const writes: unknown[] = [];
    const reviews = createDocumentReviewRequests();

    const result = await reviews.requestDocumentReview(
      store,
      { panelThreadId: null, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        writes.push(message);
      },
      {
        async status() {
          throw new Error("status should not be read");
        },
        async queuedTexts() {
          throw new Error("queue should not be read");
        },
        async timeline() {
          throw new Error("timeline should not be read");
        },
      },
    );

    expect(result).toEqual({ sent: false, toast: NEEDS_THREAD });
    expect(writes).toEqual([]);
    expect(reviewAnnotationsButton(store.listAnnotations(FILE_KEY)).disabled).toBe(false);
  });

  it("sends again after a failed send and shows the could-not-start toast", async () => {
    const { db, store } = openStore();
    const replyId = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Needs a review",
    );
    const { thread, timelineCalls } = reviewThread({ status: "idle" });
    const reviews = createDocumentReviewRequests();
    const writes: Array<{ threadId: string; mode: string; text: string }> = [];
    let fail = true;

    const failed = await reviews.requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        writes.push(message);
        if (fail) throw new Error("socket hang up");
      },
      thread,
    );
    fail = false;
    const retried = await reviews.requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        writes.push(message);
      },
      thread,
    );

    expect(failed).toEqual({ sent: false, toast: SEND_FAILED });
    expect(failed.toast).not.toBe("socket hang up");
    expect(retried).toEqual({ sent: true });
    expect(writes).toEqual([
      {
        threadId: PANEL_THREAD,
        mode: "queue-if-active",
        text: expectedReviewMessage("docs/guide.md", [replyId], []),
      },
      {
        threadId: PANEL_THREAD,
        mode: "queue-if-active",
        text: expectedReviewMessage("docs/guide.md", [replyId], []),
      },
    ]);
    expect(timelineCalls).toEqual([]);
    expect(reviewAnnotationsButton(store.listAnnotations(FILE_KEY)).disabled).toBe(false);
  });

  it("does not send when this document's review prefix is already queued", async () => {
    const { db, store } = openStore();
    const replyId = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Needs a review",
    );
    const { thread, timelineCalls } = reviewThread({
      status: "idle",
      queued: [expectedReviewMessage("docs/guide.md", [replyId], [])],
    });
    const writes: unknown[] = [];

    const result = await createDocumentReviewRequests().requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        writes.push(message);
      },
      thread,
    );

    expect(result).toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
    expect(writes).toEqual([]);
    expect(timelineCalls).toEqual([]);
    expect(reviewAnnotationsButton(store.listAnnotations(FILE_KEY)).disabled).toBe(false);
  });

  it("does not send when the open turn's user message starts with this document's review prefix", async () => {
    const { db, store } = openStore();
    const replyId = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Needs a review",
    );
    const { thread } = reviewThread({
      status: "active",
      pages: [
        {
          rows: [
            turnRow({
              turnId: "turn-open",
              seq: 20,
              status: "pending",
              userText: expectedReviewMessage("docs/guide.md", [replyId], []),
            }),
          ],
        },
      ],
    });
    const writes: unknown[] = [];

    const result = await createDocumentReviewRequests().requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        writes.push(message);
      },
      thread,
    );

    expect(result).toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
    expect(writes).toEqual([]);
    expect(reviewAnnotationsButton(store.listAnnotations(FILE_KEY)).disabled).toBe(false);
  });

  it("holds a review when the queued text is only this document's first line", async () => {
    const { db, store } = openStore();
    createAt(db, store, FILE_KEY, "docs/guide.md", "2020-01-01T00:00:00.000Z", PANEL_THREAD, "Needs a review");
    const { thread, timelineCalls } = reviewThread({
      status: "active",
      queued: ["Review annotations on `docs/guide.md`."],
      pages: [{ rows: [turnRow({ turnId: "other", seq: 4, status: "pending", userText: "unrelated" })] }],
    });
    const writes: unknown[] = [];

    const result = await createDocumentReviewRequests().requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        writes.push(message);
      },
      thread,
    );

    expect(result).toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
    expect(writes).toEqual([]);
    expect(timelineCalls).toEqual([]);
  });

  it("does not let a shorter path, a longer path, or a missing period hold this document", async () => {
    const { db, store } = openStore();
    createAt(db, store, FILE_KEY, "docs/a-b.md", "2020-01-01T00:00:00.000Z", PANEL_THREAD, "Needs a review");
    const cases = [
      { displayPath: "docs/a-b", queued: "Review annotations on `docs/a`." },
      { displayPath: "docs/a", queued: "Review annotations on `docs/a-b`.\n\nDocument: docs/a-b" },
      { displayPath: "docs/guide.md", queued: "Review annotations on `docs/guide.md`" },
    ];

    for (const item of cases) {
      const writes: unknown[] = [];
      const { thread } = reviewThread({ status: "idle", queued: [item.queued] });
      const result = await createDocumentReviewRequests().requestDocumentReview(
        store,
        { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: item.displayPath },
        async (message) => {
          writes.push(message);
        },
        thread,
      );
      expect(result).toEqual({ sent: true });
      expect(writes).toHaveLength(1);
    }
  });

  it("does not let a waiting ping hold a review, and a review is not a ping", async () => {
    const { db, store } = openStore();
    const replyId = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Needs a review",
    );
    const ping = "📌 New comment on `docs/guide.md` — take it with `annotations_next` when you get a chance.";
    const followUp = "✏️ Follow-up comment on `docs/guide.md` — `annotations_next` will re-show it.";
    const review = expectedReviewMessage("docs/guide.md", [replyId], []);
    expect(ping.startsWith("Review annotations on `docs/guide.md`.")).toBe(false);
    expect(followUp.startsWith("Review annotations on `docs/guide.md`.")).toBe(false);
    expect(review.startsWith("📌 New comment on")).toBe(false);
    expect(review.startsWith("✏️ Follow-up comment on")).toBe(false);

    const { thread } = reviewThread({
      status: "active",
      queued: [ping, followUp],
      pages: [{ rows: [turnRow({ turnId: "ping-turn", seq: 8, status: "pending", userText: ping })] }],
    });
    const writes: Array<{ threadId: string; mode: string; text: string }> = [];

    const result = await createDocumentReviewRequests().requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        writes.push(message);
      },
      thread,
    );

    expect(result).toEqual({ sent: true });
    expect(writes).toEqual([
      {
        threadId: PANEL_THREAD,
        mode: "queue-if-active",
        text: review,
      },
    ]);
  });

  it("does not let another document's review hold this document", async () => {
    const { db, store } = openStore();
    const replyId = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Needs a review",
    );
    const other = expectedReviewMessage("docs/other.md", ["ann_other"], []);
    const { thread } = reviewThread({
      status: "active",
      queued: [other],
      pages: [{ rows: [turnRow({ turnId: "other-doc", seq: 12, status: "pending", userText: other })] }],
    });
    const writes: Array<{ threadId: string; mode: string; text: string }> = [];

    const result = await createDocumentReviewRequests().requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        writes.push(message);
      },
      thread,
    );

    expect(result).toEqual({ sent: true });
    expect(writes).toEqual([
      {
        threadId: PANEL_THREAD,
        mode: "queue-if-active",
        text: expectedReviewMessage("docs/guide.md", [replyId], []),
      },
    ]);
  });

  it("accepts one queue-if-active review while the thread is busy with someone else's message", async () => {
    const { db, store } = openStore();
    const replyId = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Needs a review",
    );
    const scene = {
      status: "active" as "idle" | "active" | "error",
      pages: [
        {
          rows: [
            turnRow({
              turnId: "foreign",
              seq: 15,
              status: "pending" as const,
              userText: "Please summarize the repository.",
            }),
          ],
        },
      ],
    };
    const { thread } = reviewThread(scene);
    const reviews = createDocumentReviewRequests();
    const writes: Array<{ threadId: string; mode: string; text: string }> = [];
    const request = { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" };
    const write = async (message: { threadId: string; mode: string; text: string }) => {
      writes.push(message);
    };

    const first = await reviews.requestDocumentReview(store, request, write, thread);
    const second = await reviews.requestDocumentReview(store, request, write, thread);

    expect(first).toEqual({ sent: true });
    expect(second).toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
    expect(writes).toEqual([
      {
        threadId: PANEL_THREAD,
        mode: "queue-if-active",
        text: expectedReviewMessage("docs/guide.md", [replyId], []),
      },
    ]);
    expect(reviewAnnotationsButton(store.listAnnotations(FILE_KEY)).disabled).toBe(false);
  });

  it("leaves one send when two clicks overlap", async () => {
    const { db, store } = openStore();
    createAt(db, store, FILE_KEY, "docs/guide.md", "2020-01-01T00:00:00.000Z", PANEL_THREAD, "Needs a review");
    const { thread } = reviewThread({ status: "idle" });
    const reviews = createDocumentReviewRequests();
    const writes: unknown[] = [];
    let releaseWrite = () => {};
    const hold = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const request = { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" };

    const first = reviews.requestDocumentReview(
      store,
      request,
      async (message) => {
        writes.push(message);
        await hold;
      },
      thread,
    );
    const second = reviews.requestDocumentReview(
      store,
      request,
      async (message) => {
        writes.push(message);
      },
      thread,
    );

    await expect(second).resolves.toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
    releaseWrite();
    await expect(first).resolves.toEqual({ sent: true });
    expect(writes).toHaveLength(1);
    expect(reviewAnnotationsButton(store.listAnnotations(FILE_KEY)).disabled).toBe(false);
  });

  it("refuses when a busy thread cannot show the open turn's user message", async () => {
    const { db, store } = openStore();
    const replyId = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Needs a review",
    );
    const reviews = createDocumentReviewRequests();
    const request = { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" };
    const thrown = reviewThread({ status: "active", failTimeline: true });
    const missingText = reviewThread({
      status: "stopping",
      pages: [{ rows: [turnRow({ turnId: "open", seq: 9, status: "pending" })], hasOlderRows: false }],
    });
    const missingCursor = reviewThread({
      status: "starting",
      pages: [
        {
          rows: [turnRow({ turnId: "open", seq: 9, status: "pending" })],
          hasOlderRows: true,
          olderCursor: null,
        },
      ],
    });

    for (const { thread } of [thrown, missingText, missingCursor]) {
      const writes: unknown[] = [];
      const result = await reviews.requestDocumentReview(
        store,
        request,
        async (message) => {
          writes.push(message);
        },
        thread,
      );
      expect(result).toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
      expect(writes).toEqual([]);
    }

    const readable = reviewThread({
      status: "active",
      pages: [{ rows: [turnRow({ turnId: "foreign", seq: 9, status: "pending", userText: "Something else" })] }],
    });
    const writes: Array<{ threadId: string; mode: string; text: string }> = [];
    const retried = await reviews.requestDocumentReview(
      store,
      request,
      async (message) => {
        writes.push(message);
      },
      readable.thread,
    );
    expect(retried).toEqual({ sent: true });
    expect(writes).toEqual([
      {
        threadId: PANEL_THREAD,
        mode: "queue-if-active",
        text: expectedReviewMessage("docs/guide.md", [replyId], []),
      },
    ]);
  });

  it("reads older timeline pages only until the newest open turn's user message", async () => {
    const { db, store } = openStore();
    const replyId = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Needs a review",
    );
    const review = expectedReviewMessage("docs/guide.md", [replyId], []);
    const { thread, timelineCalls } = reviewThread({
      status: "active",
      pages: [
        {
          rows: [turnRow({ turnId: "done", seq: 40, status: "completed", userText: "Already finished" })],
          hasOlderRows: true,
          olderCursor: { anchorSeq: 30, anchorId: "row-30" },
        },
        {
          servedFor: { beforeAnchorSeq: "30", beforeAnchorId: "row-30" },
          rows: [turnRow({ turnId: "open", seq: 20, status: "pending", userText: review })],
          hasOlderRows: true,
          olderCursor: { anchorSeq: 10, anchorId: "row-10" },
        },
        {
          servedFor: { beforeAnchorSeq: "10", beforeAnchorId: "row-10" },
          rows: [turnRow({ turnId: "older", seq: 5, status: "pending", userText: "Do not read this page" })],
        },
      ],
    });
    const writes: unknown[] = [];

    const result = await createDocumentReviewRequests().requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        writes.push(message);
      },
      thread,
    );

    expect(result).toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
    expect(writes).toEqual([]);
    expect(timelineCalls).toEqual([{}, { beforeAnchorSeq: "30", beforeAnchorId: "row-30" }]);
  });

  it("stops on the latest page when that page already has the open turn's user message", async () => {
    const { db, store } = openStore();
    createAt(db, store, FILE_KEY, "docs/guide.md", "2020-01-01T00:00:00.000Z", PANEL_THREAD, "Needs a review");
    const { thread, timelineCalls } = reviewThread({
      status: "active",
      pages: [
        {
          rows: [
            turnRow({
              turnId: "open",
              seq: 50,
              status: "pending",
              userText: "Review annotations on `docs/guide.md`.",
            }),
          ],
          hasOlderRows: true,
          olderCursor: { anchorSeq: 4, anchorId: "row-4" },
        },
        {
          servedFor: { beforeAnchorSeq: "4", beforeAnchorId: "row-4" },
          rows: [turnRow({ turnId: "older", seq: 3, status: "pending", userText: "older work" })],
        },
      ],
    });
    const writes: unknown[] = [];

    const result = await createDocumentReviewRequests().requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        writes.push(message);
      },
      thread,
    );

    expect(result).toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
    expect(writes).toEqual([]);
    expect(timelineCalls).toEqual([{}]);
  });

  it("uses the newest incomplete turn when several are still open", async () => {
    const { db, store } = openStore();
    const replyId = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Needs a review",
    );
    const review = expectedReviewMessage("docs/guide.md", [replyId], []);
    const held = reviewThread({
      status: "active",
      pages: [
        {
          rows: [
            turnRow({ turnId: "older", seq: 10, status: "pending", userText: "Please summarize the repository." }),
            turnRow({ turnId: "newer", seq: 30, status: "pending", userText: review }),
          ],
        },
      ],
    });
    const released = reviewThread({
      status: "active",
      pages: [
        {
          rows: [
            turnRow({ turnId: "older", seq: 10, status: "pending", userText: review }),
            turnRow({ turnId: "newer", seq: 30, status: "pending", userText: "Please summarize the repository." }),
          ],
        },
      ],
    });

    const heldWrites: unknown[] = [];
    const heldResult = await createDocumentReviewRequests().requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        heldWrites.push(message);
      },
      held.thread,
    );
    const releasedWrites: unknown[] = [];
    const releasedResult = await createDocumentReviewRequests().requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        releasedWrites.push(message);
      },
      released.thread,
    );

    expect(heldResult).toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
    expect(heldWrites).toEqual([]);
    expect(releasedResult).toEqual({ sent: true });
    expect(releasedWrites).toHaveLength(1);
  });

  it("does not read the timeline for idle or error, so a new click can send", async () => {
    const { db, store } = openStore();
    const replyId = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Needs a review",
    );
    const review = expectedReviewMessage("docs/guide.md", [replyId], []);
    for (const status of ["idle", "error"] as const) {
      const { thread, timelineCalls } = reviewThread({
        status,
        pages: [{ rows: [turnRow({ turnId: "would-hold", seq: 9, status: "pending", userText: review })] }],
      });
      const writes: unknown[] = [];
      const result = await createDocumentReviewRequests().requestDocumentReview(
        store,
        { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
        async (message) => {
          writes.push(message);
        },
        thread,
      );
      expect(result).toEqual({ sent: true });
      expect(writes).toHaveLength(1);
      expect(timelineCalls).toEqual([]);
    }
  });

  it("sends a fresh snapshot after a completed turn", async () => {
    const { db, store } = openStore();
    const older = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Already reviewed",
    );
    const { thread, timelineCalls } = reviewThread({
      status: "active",
      pages: [
        {
          rows: [
            turnRow({
              turnId: "done",
              seq: 18,
              status: "completed",
              userText: expectedReviewMessage("docs/guide.md", [older], []),
            }),
          ],
        },
      ],
    });
    const newer = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-02-01T00:00:00.000Z",
      PANEL_THREAD,
      "Written after that review",
    );
    const writes: Array<{ text: string; mode: string }> = [];

    const result = await createDocumentReviewRequests().requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        writes.push(message);
      },
      thread,
    );

    expect(result).toEqual({ sent: true });
    expect(timelineCalls).toEqual([{}]);
    expect(writes).toEqual([
      {
        mode: "queue-if-active",
        threadId: PANEL_THREAD,
        text: expectedReviewMessage("docs/guide.md", [older, newer], []),
      },
    ]);
  });

  it("still holds a review whose turn is interrupted or failed and not completed", async () => {
    const { db, store } = openStore();
    createAt(db, store, FILE_KEY, "docs/guide.md", "2020-01-01T00:00:00.000Z", PANEL_THREAD, "Needs a review");
    const line = "Review annotations on `docs/guide.md`.";
    for (const status of ["interrupted", "error"] as const) {
      const writes: unknown[] = [];
      const { thread } = reviewThread({
        status: "active",
        pages: [{ rows: [turnRow({ turnId: status, seq: 7, status, userText: line })] }],
      });
      const result = await createDocumentReviewRequests().requestDocumentReview(
        store,
        { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
        async (message) => {
          writes.push(message);
        },
        thread,
      );
      expect(result).toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
      expect(writes).toEqual([]);
    }
  });

  it("reads the timeline while the thread is starting or stopping", async () => {
    const { db, store } = openStore();
    createAt(db, store, FILE_KEY, "docs/guide.md", "2020-01-01T00:00:00.000Z", PANEL_THREAD, "Needs a review");
    for (const status of ["starting", "stopping"] as const) {
      const { thread, timelineCalls } = reviewThread({
        status,
        pages: [
          {
            rows: [
              turnRow({
                turnId: status,
                seq: 6,
                status: "pending",
                userText: "Review annotations on `docs/guide.md`.",
              }),
            ],
          },
        ],
      });
      const writes: unknown[] = [];
      const result = await createDocumentReviewRequests().requestDocumentReview(
        store,
        { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
        async (message) => {
          writes.push(message);
        },
        thread,
      );
      expect(result).toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
      expect(writes).toEqual([]);
      expect(timelineCalls).toEqual([{}]);
    }
  });

  it("reads a user message that sits beside the turn, not only inside it", async () => {
    const { db, store } = openStore();
    createAt(db, store, FILE_KEY, "docs/guide.md", "2020-01-01T00:00:00.000Z", PANEL_THREAD, "Needs a review");
    const { thread } = reviewThread({
      status: "active",
      pages: [
        {
          rows: [
            {
              kind: "turn",
              id: "turn-side",
              turnId: "turn-side",
              status: "pending",
              sourceSeqStart: 22,
              children: [],
            },
            {
              kind: "conversation",
              id: "user-side",
              role: "user",
              turnId: "turn-side",
              text: "Review annotations on `docs/guide.md`.\n\nDocument: docs/guide.md",
              sourceSeqStart: 21,
            },
          ],
        },
      ],
    });
    const writes: unknown[] = [];

    const result = await createDocumentReviewRequests().requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        writes.push(message);
      },
      thread,
    );

    expect(result).toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
    expect(writes).toEqual([]);
  });

  it("remembers the thread and document after a successful send until the thread is idle", async () => {
    const { db, store } = openStore();
    const replyId = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Needs a review",
    );
    const before = fingerprint(store, FILE_KEY, replyId);
    const schemaBefore = db
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all();
    const scene = {
      status: "active" as "active" | "idle",
      pages: [
        {
          rows: [
            turnRow({
              turnId: "foreign",
              seq: 11,
              status: "pending" as const,
              userText: "Please summarize the repository.",
            }),
          ],
        },
      ],
    };
    const { thread, timelineCalls } = reviewThread(scene);
    const reviews = createDocumentReviewRequests();
    const request = { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" };
    const writes: unknown[] = [];
    const write = async (message: { threadId: string; mode: string; text: string }) => {
      writes.push(message);
    };

    expect(await reviews.requestDocumentReview(store, request, write, thread)).toEqual({ sent: true });
    expect(await reviews.requestDocumentReview(store, request, write, thread)).toEqual({
      sent: false,
      toast: ALREADY_IN_PROGRESS,
    });
    expect(writes).toHaveLength(1);
    expect(fingerprint(store, FILE_KEY, replyId)).toEqual(before);
    expect(
      db
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all(),
    ).toEqual(schemaBefore);

    const callsBeforeIdle = timelineCalls.length;
    scene.status = "idle";
    expect(await reviews.requestDocumentReview(store, request, write, thread)).toEqual({ sent: true });
    expect(timelineCalls).toHaveLength(callsBeforeIdle);
    expect(writes).toHaveLength(2);
  });

  it("forgets the remembered pair when a newer user message is different text", async () => {
    const { db, store } = openStore();
    const replyId = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Needs a review",
    );
    const scene = {
      status: "active" as const,
      pages: [
        {
          rows: [
            turnRow({
              turnId: "foreign",
              seq: 11,
              status: "pending" as const,
              userText: "Please summarize the repository.",
            }),
          ],
        },
      ],
    };
    const { thread } = reviewThread(scene);
    const reviews = createDocumentReviewRequests();
    const request = { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" };
    const writes: Array<{ text: string }> = [];
    const write = async (message: { threadId: string; mode: string; text: string }) => {
      writes.push(message);
    };

    expect(await reviews.requestDocumentReview(store, request, write, thread)).toEqual({ sent: true });
    scene.pages = [
      {
        rows: [
          turnRow({
            turnId: "newer",
            seq: 40,
            status: "pending",
            userText: "What changed in the glossary?",
          }),
        ],
      },
    ];
    const again = await reviews.requestDocumentReview(store, request, write, thread);

    expect(again).toEqual({ sent: true });
    expect(writes).toHaveLength(2);
    expect(writes[1].text).toBe(expectedReviewMessage("docs/guide.md", [replyId], []));
  });

  it("forgets the remembered pair when the thread status is error", async () => {
    const { db, store } = openStore();
    createAt(db, store, FILE_KEY, "docs/guide.md", "2020-01-01T00:00:00.000Z", PANEL_THREAD, "Needs a review");
    const scene = {
      status: "active" as "active" | "error",
      pages: [
        {
          rows: [turnRow({ turnId: "foreign", seq: 11, status: "pending" as const, userText: "Please summarize the repository." })],
        },
      ],
    };
    const { thread, timelineCalls } = reviewThread(scene);
    const reviews = createDocumentReviewRequests();
    const request = { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" };
    const writes: unknown[] = [];
    const write = async (message: { threadId: string; mode: string; text: string }) => {
      writes.push(message);
    };

    expect(await reviews.requestDocumentReview(store, request, write, thread)).toEqual({ sent: true });
    const callsAfterSend = timelineCalls.length;
    scene.status = "error";
    expect(await reviews.requestDocumentReview(store, request, write, thread)).toEqual({ sent: true });
    expect(timelineCalls).toHaveLength(callsAfterSend);
    expect(writes).toHaveLength(2);
  });

  it("forgets the pair in a new request gate even when the old gate still refuses", async () => {
    const { db, store } = openStore();
    createAt(db, store, FILE_KEY, "docs/guide.md", "2020-01-01T00:00:00.000Z", PANEL_THREAD, "Needs a review");
    const { thread } = reviewThread({
      status: "active",
      pages: [
        {
          rows: [
            turnRow({
              turnId: "foreign",
              seq: 11,
              status: "pending",
              userText: "Please summarize the repository.",
            }),
          ],
        },
      ],
    });
    const firstGate = createDocumentReviewRequests();
    const reloaded = createDocumentReviewRequests();
    const request = { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" };
    const writes: unknown[] = [];
    const write = async (message: { threadId: string; mode: string; text: string }) => {
      writes.push(message);
    };

    expect(await firstGate.requestDocumentReview(store, request, write, thread)).toEqual({ sent: true });
    expect(await firstGate.requestDocumentReview(store, request, write, thread)).toEqual({
      sent: false,
      toast: ALREADY_IN_PROGRESS,
    });
    expect(await reloaded.requestDocumentReview(store, request, write, thread)).toEqual({ sent: true });
    expect(writes).toHaveLength(2);

    const queued = reviewThread({
      status: "idle",
      queued: ["Review annotations on `docs/guide.md`."],
    });
    const queuedWrites: unknown[] = [];
    expect(
      await reloaded.requestDocumentReview(
        store,
        request,
        async (message) => {
          queuedWrites.push(message);
        },
        queued.thread,
      ),
    ).toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
    expect(queuedWrites).toEqual([]);
  });

  it("does not remember a pair when the send fails on a busy thread", async () => {
    const { db, store } = openStore();
    createAt(db, store, FILE_KEY, "docs/guide.md", "2020-01-01T00:00:00.000Z", PANEL_THREAD, "Needs a review");
    const { thread } = reviewThread({
      status: "active",
      pages: [{ rows: [turnRow({ turnId: "foreign", seq: 4, status: "pending", userText: "Please summarize the repository." })] }],
    });
    const reviews = createDocumentReviewRequests();
    const request = { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" };
    const writes: unknown[] = [];
    let fail = true;

    const failed = await reviews.requestDocumentReview(
      store,
      request,
      async (message) => {
        writes.push(message);
        if (fail) throw new Error("socket hang up");
      },
      thread,
    );
    fail = false;
    const retried = await reviews.requestDocumentReview(
      store,
      request,
      async (message) => {
        writes.push(message);
      },
      thread,
    );

    expect(failed).toEqual({ sent: false, toast: SEND_FAILED });
    expect(retried).toEqual({ sent: true });
    expect(writes).toHaveLength(2);
  });

  it("refuses without sending when the thread status or the queue cannot be read", async () => {
    const { db, store } = openStore();
    createAt(db, store, FILE_KEY, "docs/guide.md", "2020-01-01T00:00:00.000Z", PANEL_THREAD, "Needs a review");
    const request = { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" };
    for (const broken of [reviewThread({ failStatus: true }), reviewThread({ failQueue: true })]) {
      const writes: unknown[] = [];
      const result = await createDocumentReviewRequests().requestDocumentReview(
        store,
        request,
        async (message) => {
          writes.push(message);
        },
        broken.thread,
      );
      expect(result).toEqual({ sent: false, toast: ALREADY_IN_PROGRESS });
      expect(writes).toEqual([]);
    }
  });

  it("still sends nothing when the loaded document has no open annotations", async () => {
    const { store } = openStore();
    const writes: unknown[] = [];
    const result = await createDocumentReviewRequests().requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
      async (message) => {
        writes.push(message);
      },
      {
        async status() {
          throw new Error("status should not be read");
        },
        async queuedTexts() {
          throw new Error("queue should not be read");
        },
        async timeline() {
          throw new Error("timeline should not be read");
        },
      },
    );

    expect(result).toEqual({ sent: false });
    expect(writes).toEqual([]);
    expect(reviewAnnotationsButton(store.listAnnotations(FILE_KEY)).disabled).toBe(true);
  });

  it("does not let this document's remembered review hold another document", async () => {
    const { db, store } = openStore();
    const guideId = createAt(
      db,
      store,
      FILE_KEY,
      "docs/guide.md",
      "2020-01-01T00:00:00.000Z",
      PANEL_THREAD,
      "Needs a review",
    );
    const otherId = createAt(
      db,
      store,
      OTHER_FILE,
      "docs/other.md",
      "2020-01-02T00:00:00.000Z",
      PANEL_THREAD,
      "Other document",
    );
    const { thread } = reviewThread({
      status: "active",
      pages: [{ rows: [turnRow({ turnId: "foreign", seq: 4, status: "pending", userText: "Please summarize the repository." })] }],
    });
    const reviews = createDocumentReviewRequests();
    const writes: Array<{ text: string }> = [];
    const write = async (message: { threadId: string; mode: string; text: string }) => {
      writes.push(message);
    };

    expect(
      await reviews.requestDocumentReview(
        store,
        { panelThreadId: PANEL_THREAD, fileKey: FILE_KEY, displayPath: "docs/guide.md" },
        write,
        thread,
      ),
    ).toEqual({ sent: true });
    const other = await reviews.requestDocumentReview(
      store,
      { panelThreadId: PANEL_THREAD, fileKey: OTHER_FILE, displayPath: "docs/other.md" },
      write,
      thread,
    );

    expect(other).toEqual({ sent: true });
    expect(writes.map((message) => message.text)).toEqual([
      expectedReviewMessage("docs/guide.md", [guideId], []),
      expectedReviewMessage("docs/other.md", [otherId], []),
    ]);
  });
});
