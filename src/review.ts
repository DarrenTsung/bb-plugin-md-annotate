import type { AnnotationStore } from "./store.js";
import type { Annotation } from "./types.js";

export interface DocumentReviewSnapshot {
  replyIds: string[];
  doNotReplyIds: string[];
}

/**
 * Ids of this document that the panel thread can answer.
 * Reading the snapshot does not write the store.
 */
export function snapshotDocumentReview(
  store: AnnotationStore,
  threadId: string,
  fileKey: string,
): DocumentReviewSnapshot {
  const linked = store.getThreadsForFile(fileKey).includes(threadId);
  const replyIds: string[] = [];
  const doNotReplyIds: string[] = [];
  for (const annotation of store.listAnnotations(fileKey)) {
    if (annotation.status !== "open") continue;
    const ownedByThread =
      annotation.threadId === threadId || (annotation.threadId == null && linked);
    if (!ownedByThread) continue;
    const last = annotation.comments[annotation.comments.length - 1];
    if (last?.author === "user") replyIds.push(annotation.id);
    else if (last?.author === "agent") doNotReplyIds.push(annotation.id);
  }
  return { replyIds, doNotReplyIds };
}

type BadgeAnnotation = Pick<Annotation, "status" | "working" | "comments">;

/** Pending annotation: open, not in progress, latest comment from the user. */
export function pendingAnnotationBadge(
  annotations: readonly BadgeAnnotation[] | null | undefined,
): { count: number; label: string } | null {
  const count = annotations?.filter(isPendingAnnotation).length ?? 0;
  if (count === 0) return null;
  return { count, label: `${count} pending` };
}

export function isPendingAnnotation(annotation: BadgeAnnotation): boolean {
  if (annotation.status !== "open" || annotation.working) return false;
  const last = annotation.comments[annotation.comments.length - 1];
  return last?.author === "user";
}

export interface DocumentReviewSend {
  threadId: string;
  mode: "queue-if-active";
  text: string;
}

export interface DocumentReviewRequest {
  panelThreadId: string;
  fileKey: string;
  /** Path shown in the document panel. */
  displayPath: string;
}

function formatIdList(ids: readonly string[]): string {
  return ids.length === 0 ? "(none)" : ids.join("\n");
}

export function formatDocumentReviewMessage(
  displayPath: string,
  replyIds: readonly string[],
  doNotReplyIds: readonly string[],
): string {
  return [
    documentReviewPrefix(displayPath),
    "",
    `Document: ${displayPath}`,
    "Reply to these annotation ids:",
    formatIdList(replyIds),
    "Do not reply to these open annotation ids:",
    formatIdList(doNotReplyIds),
    "",
    "This is a document review of this document only. Other documents linked to this thread stay on the normal queue. Answer only the reply ids. Use annotations_show and annotations_reply. Do not call annotations_next, annotations_start, or annotations_resolve. Do not mark an annotation in progress.",
    "",
    "Read each reply id before replying. Skip a reply id whose latest comment is already the agent's. Answer a newer user comment. Put the full answer in the reply and pass resolve: false. Leave the annotation open. You may call annotations_show on a do-not-reply id only to read the user's wording. Do not reply to those ids.",
    "",
    "End with exactly one chat message, in the language of the user comments on this thread's open annotations of this document, including the do-not-reply ids. If there are no such user comments, write that message in English. Do not repeat each reply in the chat.",
  ].join("\n");
}

export type DocumentReviewThreadStatus = "idle" | "starting" | "active" | "stopping" | "error";

/** Timeline row fields the review gate reads. Extra SDK fields are ignored. */
export interface DocumentReviewTimelineRow {
  kind: string;
  id?: string;
  turnId?: string | null;
  status?: string | null;
  sourceSeqStart?: number;
  createdAt?: number;
  text?: string;
  role?: string;
  children?: readonly DocumentReviewTimelineRow[] | null;
}

export interface DocumentReviewTimelinePage {
  rows: readonly DocumentReviewTimelineRow[];
  timelinePage: {
    hasOlderRows: boolean;
    olderCursor: { anchorSeq: number | string; anchorId: string } | null;
  };
}

/** Substituted thread status, queued message texts, and timeline pages. */
export interface DocumentReviewThreadView {
  status(): Promise<DocumentReviewThreadStatus>;
  queuedTexts(): Promise<readonly string[]>;
  timeline(args: {
    beforeAnchorSeq?: string;
    beforeAnchorId?: string;
  }): Promise<DocumentReviewTimelinePage>;
}

export interface DocumentReviewResult {
  sent: boolean;
  toast?: string;
}

export interface DocumentReviewAttempt {
  panelThreadId: string | null;
  fileKey: string;
  displayPath: string;
}

export interface DocumentReviewRequests {
  requestDocumentReview(
    store: AnnotationStore,
    request: DocumentReviewAttempt,
    write: (message: DocumentReviewSend) => Promise<void>,
    thread: DocumentReviewThreadView,
  ): Promise<DocumentReviewResult>;
}

export const DOCUMENT_REVIEW_ALREADY_IN_PROGRESS = "A review of this document is already in progress.";
export const DOCUMENT_REVIEW_NEEDS_THREAD = "Open this document from a thread to review it.";
export const DOCUMENT_REVIEW_SEND_FAILED = "Could not start the review.";

/** First line of the review request, including the path and the closing period. */
export function documentReviewPrefix(displayPath: string): string {
  return `Review annotations on \`${displayPath}\`.`;
}

function textHasReviewPrefix(text: string, displayPath: string): boolean {
  return text.startsWith(documentReviewPrefix(displayPath));
}

interface SeenTurn {
  seq: number;
  status?: string;
  userText?: string;
  userTextSeq?: number;
}

function rememberUserText(turn: SeenTurn, text: string, seq: number): void {
  if (turn.userText === undefined || turn.userTextSeq === undefined || seq < turn.userTextSeq) {
    turn.userText = text;
    turn.userTextSeq = seq;
  }
}

function absorbTimelineRow(
  turns: Map<string, SeenTurn>,
  row: DocumentReviewTimelineRow,
  inheritedTurnId?: string,
): void {
  if (row.kind === "turn" && (row.turnId || inheritedTurnId)) {
    const turnId = row.turnId ?? inheritedTurnId!;
    const turn = turns.get(turnId) ?? { seq: row.sourceSeqStart ?? row.createdAt ?? 0 };
    if (typeof row.sourceSeqStart === "number") turn.seq = row.sourceSeqStart;
    if (
      row.status === "pending" ||
      row.status === "completed" ||
      row.status === "error" ||
      row.status === "interrupted"
    ) {
      turn.status = row.status;
    }
    turns.set(turnId, turn);
    for (const child of row.children ?? []) absorbTimelineRow(turns, child, turnId);
    return;
  }
  const turnId = row.turnId ?? inheritedTurnId;
  if (row.kind === "conversation" && row.role === "user" && turnId && typeof row.text === "string") {
    const turn = turns.get(turnId) ?? { seq: row.sourceSeqStart ?? row.createdAt ?? 0 };
    rememberUserText(turn, row.text, row.sourceSeqStart ?? row.createdAt ?? 0);
    turns.set(turnId, turn);
  }
  for (const child of row.children ?? []) absorbTimelineRow(turns, child, inheritedTurnId);
}

function newestIncompleteTurn(turns: Map<string, SeenTurn>): SeenTurn | null {
  let newest: SeenTurn | null = null;
  for (const turn of turns.values()) {
    if (!turn.status || turn.status === "completed") continue;
    if (!newest || turn.seq > newest.seq) newest = turn;
  }
  return newest;
}

type OpenTurnUserText = { kind: "none" } | { kind: "text"; text: string } | { kind: "unreadable" };

const MAX_TIMELINE_PAGES = 50;

/** Latest page first. Stops once the newest incomplete turn's user message is known. */
async function readOpenTurnUserText(thread: DocumentReviewThreadView): Promise<OpenTurnUserText> {
  const turns = new Map<string, SeenTurn>();
  let args: { beforeAnchorSeq?: string; beforeAnchorId?: string } = {};
  const seenCursors = new Set<string>();
  for (let pageNumber = 0; pageNumber < MAX_TIMELINE_PAGES; pageNumber += 1) {
    let page: DocumentReviewTimelinePage;
    try {
      page = await thread.timeline(args);
    } catch {
      return { kind: "unreadable" };
    }
    for (const row of page.rows) absorbTimelineRow(turns, row);
    const open = newestIncompleteTurn(turns);
    if (open && typeof open.userText === "string") {
      return { kind: "text", text: open.userText };
    }
    if (!page.timelinePage.hasOlderRows) {
      return open ? { kind: "unreadable" } : { kind: "none" };
    }
    const cursor = page.timelinePage.olderCursor;
    if (!cursor) return { kind: "unreadable" };
    const cursorKey = `${cursor.anchorSeq}:${cursor.anchorId}`;
    if (seenCursors.has(cursorKey)) return { kind: "unreadable" };
    seenCursors.add(cursorKey);
    args = {
      beforeAnchorSeq: String(cursor.anchorSeq),
      beforeAnchorId: cursor.anchorId,
    };
  }
  return { kind: "unreadable" };
}

interface RememberedReview {
  /** User text of the open turn observed at send time, if there was one. */
  baseline: string | null;
}

function pairKey(threadId: string, displayPath: string): string {
  return `${threadId}\0${displayPath}`;
}

/** One gate per plugin process. A new gate forgets every remembered pair. */
export function createDocumentReviewRequests(): DocumentReviewRequests {
  const inflight = new Set<string>();
  const remembered = new Map<string, RememberedReview>();

  return {
    async requestDocumentReview(store, request, write, thread) {
      if (!request.panelThreadId) return { sent: false, toast: DOCUMENT_REVIEW_NEEDS_THREAD };
      const button = reviewAnnotationsButton(store.listAnnotations(request.fileKey));
      if (button.disabled) return { sent: false };

      const pair = pairKey(request.panelThreadId, request.displayPath);
      if (inflight.has(pair)) return { sent: false, toast: DOCUMENT_REVIEW_ALREADY_IN_PROGRESS };
      inflight.add(pair);
      try {
        const panelThreadId = request.panelThreadId;
        let status: DocumentReviewThreadStatus;
        try {
          status = await thread.status();
        } catch {
          return { sent: false, toast: DOCUMENT_REVIEW_ALREADY_IN_PROGRESS };
        }
        if (status === "idle" || status === "error") remembered.delete(pair);

        let queued: readonly string[];
        try {
          queued = await thread.queuedTexts();
        } catch {
          return { sent: false, toast: DOCUMENT_REVIEW_ALREADY_IN_PROGRESS };
        }
        if (queued.some((text) => textHasReviewPrefix(text, request.displayPath))) {
          return { sent: false, toast: DOCUMENT_REVIEW_ALREADY_IN_PROGRESS };
        }

        let baseline: string | null = null;
        if (status !== "idle" && status !== "error") {
          const openTurn = await readOpenTurnUserText(thread);
          if (openTurn.kind === "unreadable") return { sent: false, toast: DOCUMENT_REVIEW_ALREADY_IN_PROGRESS };
          if (openTurn.kind === "text" && textHasReviewPrefix(openTurn.text, request.displayPath)) {
            return { sent: false, toast: DOCUMENT_REVIEW_ALREADY_IN_PROGRESS };
          }
          const memory = remembered.get(pair);
          const newerDifferentText =
            openTurn.kind === "text" && openTurn.text !== memory?.baseline;
          if (memory && !newerDifferentText) return { sent: false, toast: DOCUMENT_REVIEW_ALREADY_IN_PROGRESS };
          if (memory && newerDifferentText) remembered.delete(pair);
          baseline = openTurn.kind === "text" ? openTurn.text : null;
        }

        const snapshot = snapshotDocumentReview(store, panelThreadId, request.fileKey);
        try {
          await write({
            threadId: panelThreadId,
            mode: "queue-if-active",
            text: formatDocumentReviewMessage(request.displayPath, snapshot.replyIds, snapshot.doNotReplyIds),
          });
        } catch {
          return { sent: false, toast: DOCUMENT_REVIEW_SEND_FAILED };
        }
        remembered.set(pair, { baseline });
        return { sent: true };
      } finally {
        inflight.delete(pair);
      }
    },
  };
}

/** One click. N = 0 writes nothing. Success carries no toast. */
export async function requestDocumentReview(
  store: AnnotationStore,
  request: DocumentReviewRequest,
  write: (message: DocumentReviewSend) => Promise<void>,
): Promise<{ sent: boolean }> {
  const button = reviewAnnotationsButton(store.listAnnotations(request.fileKey));
  if (button.disabled) return { sent: false };
  const snapshot = snapshotDocumentReview(store, request.panelThreadId, request.fileKey);
  await write({
    threadId: request.panelThreadId,
    mode: "queue-if-active",
    text: formatDocumentReviewMessage(request.displayPath, snapshot.replyIds, snapshot.doNotReplyIds),
  });
  return { sent: true };
}

/** Open annotations on the loaded document. Search text is not an input. */
export function reviewAnnotationsButton(
  annotations: readonly Pick<Annotation, "status">[] | null | undefined,
): { count: number; label: string; disabled: boolean } {
  const count = annotations?.filter((annotation) => annotation.status === "open").length ?? 0;
  return {
    count,
    label: `Review annotations (${count})`,
    disabled: count === 0,
  };
}
