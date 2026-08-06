/**
 * The annotation queue engine — the bb-port of md-annotate's `/api/next`,
 * `/api/reply`, `/api/resolve`, `/api/show`, `/api/status`, `/api/start`
 * and `/api/end` handlers. Agent tools and the `bb annotate` CLI both drive
 * this; the one-at-a-time discipline lives here.
 *
 * Conventions kept from md-annotate:
 *  - `next` marks the annotation `working` and refuses to advance while one
 *    is in progress, unless the in-progress annotation gained new unread user
 *    comments (then it re-shows that one instead).
 *  - `reply`/`resolve` are blocked when the user added comments after the
 *    agent last read the annotation — the agent would answer stale context.
 */
import type { AnnotationStore } from "./store.js";
import {
  formatAnnotationBody,
  formatInstructions,
  formatRelativeTime,
  formatStatusLine,
} from "./format.js";
import type { Annotation } from "./types.js";

export type QueueOutput = { isError?: boolean; text: string };

export interface QueueDeps {
  store: AnnotationStore;
  /** Read + re-anchor the current content of a fileKey. Null when unreadable. */
  ensureFresh(fileKey: string): Promise<{ content: string; displayPath: string } | null>;
  /** Notify connected UIs that a file's annotations changed. */
  broadcast(fileKey: string): void;
}

function noFilesMessage(): string {
  return [
    "No files linked to this thread.",
    "Link a file by opening it in the MD Annotate panel and creating a comment there,",
    "or the thread owner can route a document to this thread from the panel's header.",
  ].join("\n");
}

export class Queue {
  constructor(private deps: QueueDeps) {}

  /** annotations_status — list pending annotations needing a reply. */
  async status(threadId: string): Promise<QueueOutput> {
    const { store } = this.deps;
    const files = store.getFilesForThread(threadId);
    if (files.length === 0) {
      return { text: "No pending annotations.\n" + noFilesMessage() };
    }
    for (const { fileKey } of files) await this.deps.ensureFresh(fileKey);

    const pending = store.pendingForThread(threadId);
    if (pending.length === 0) return { text: "No pending annotations." };

    const lines: string[] = [];
    lines.push(`${pending.length} pending annotation(s) across ${files.length} file(s):`);
    lines.push("");
    for (const { annotation } of pending.sort((a, b) =>
      new Date(a.annotation.createdAt).getTime() - new Date(b.annotation.createdAt).getTime(),
    )) {
      const last = annotation.comments[annotation.comments.length - 1];
      lines.push(
        formatStatusLine(annotation, formatRelativeTime(last?.createdAt ?? annotation.createdAt)),
      );
    }
    lines.push("");
    lines.push("Take one with `annotations_next` (one at a time).");
    return { text: lines.join("\n") };
  }

  /** annotations_next — take the oldest pending annotation, or re-show a
   *  stale in-progress one that gained new user comments. */
  async next(threadId: string): Promise<QueueOutput> {
    const { store } = this.deps;
    const files = store.getFilesForThread(threadId);
    if (files.length === 0) {
      return { text: "No pending annotations.\n" + noFilesMessage() };
    }
    for (const { fileKey } of files) await this.deps.ensureFresh(fileKey);

    const inProgress = store.inProgressForThread(threadId);
    if (inProgress.length > 0) {
      const stale = inProgress.find(({ fileKey, annotation }) =>
        store.getUnreadUserComments(fileKey, annotation.id).length > 0,
      );
      if (stale) {
        // The user added a follow-up while the agent was working — re-show it.
        const { fileKey, annotation } = stale;
        store.markRead(fileKey, annotation.id);
        this.deps.broadcast(fileKey);
        const updated = store.getAnnotation(fileKey, annotation.id)!;
        const remaining = this.countPendingOthers(threadId);
        const fresh = await this.deps.ensureFresh(fileKey);
        return {
          text:
            formatAnnotationBody(fresh?.displayPath ?? updated.filePath, updated, fresh?.content ?? "") +
            "\n" +
            formatInstructions(updated) +
            `\nNote: re-showing an in-progress annotation with new user comment(s).\nRemaining: ${remaining}`,
        };
      }

      const lines = inProgress.map(({ annotation }) => {
        const quote =
          annotation.selectedText.length > 50
            ? annotation.selectedText.slice(0, 47) + "..."
            : annotation.selectedText;
        return `  ${annotation.id}  "${quote}"  (${annotation.filePath.split("/").pop()})`;
      });
      return {
        text:
          `Cannot advance: ${inProgress.length} annotation(s) still in progress. ` +
          `Reply (\`annotations_reply\`), resolve (\`annotations_resolve\`), or abandon ` +
          `(\`annotations_end\`) them before calling next.\n` +
          lines.join("\n"),
      };
    }

    const pending = store
      .pendingForThread(threadId)
      .sort((a, b) => new Date(a.annotation.createdAt).getTime() - new Date(b.annotation.createdAt).getTime());
    if (pending.length === 0) return { text: "No pending annotations." };

    const next = pending[0];
    const { fileKey, annotation } = next;
    store.setWorking(fileKey, annotation.id, true);
    store.markRead(fileKey, annotation.id);
    this.deps.broadcast(fileKey);
    const updated = store.getAnnotation(fileKey, annotation.id)!;
    const fresh = await this.deps.ensureFresh(fileKey);
    return {
      text:
        formatAnnotationBody(fresh?.displayPath ?? updated.filePath, updated, fresh?.content ?? "") +
        "\n" +
        formatInstructions(updated) +
        `\nRemaining: ${pending.length - 1}`,
    };
  }

  /** annotations_reply — post the agent's reply, optionally resolving. */
  async reply(
    threadId: string,
    annotationId: string,
    text: string,
    resolve: boolean,
  ): Promise<QueueOutput> {
    const found = this.deps.store.findForThread(threadId, annotationId);
    if (!found) {
      return {
        isError: true,
        text:
          `Annotation ${annotationId} not found in any file linked to this thread. ` +
          `Run \`annotations_status\` to list current ids.`,
      };
    }
    const { fileKey, annotation } = found;
    const fresh = await this.deps.ensureFresh(fileKey);
    if (!fresh) {
      return { isError: true, text: `Cannot read the file containing ${annotationId}.` };
    }

    const unread = this.deps.store.getUnreadUserComments(fileKey, annotationId);
    if (unread.length > 0) {
      // Mark read so a retry succeeds after the agent addresses the new text.
      this.deps.store.markRead(fileKey, annotationId);
      this.deps.broadcast(fileKey);
      const formatted = unread
        .map((c) => `  ${c.kind === "question" ? "[question] " : ""}${c.text}`)
        .join("\n");
      return {
        isError: true,
        text:
          `Cannot reply: ${unread.length} new user comment(s) added since you last read this annotation. ` +
          `Address the latest below, then re-run reply:\n${formatted}`,
      };
    }

    this.deps.store.addComment(fileKey, annotationId, "agent", text);
    this.deps.store.setWorking(fileKey, annotationId, false);
    let status: string | null = null;
    if (resolve) {
      const updated = this.deps.store.updateStatus(fileKey, annotationId, "resolved");
      status = updated?.status ?? null;
    }
    this.deps.store.markRead(fileKey, annotationId);
    this.deps.broadcast(fileKey);
    const updated = this.deps.store.getAnnotation(fileKey, annotationId)!;
    return {
      text: `${annotationId} — ${resolve ? "replied + resolved" : "replied"} (${status ?? updated.status})`,
    };
  }

  /** annotations_resolve — mark resolved; requires an agent reply first. */
  async resolve(threadId: string, annotationId: string): Promise<QueueOutput> {
    const found = this.deps.store.findForThread(threadId, annotationId);
    if (!found) {
      return {
        isError: true,
        text: `Annotation ${annotationId} not found in any file linked to this thread.`,
      };
    }
    const { fileKey, annotation } = found;
    const fresh = await this.deps.ensureFresh(fileKey);
    if (!fresh) {
      return { isError: true, text: `Cannot read the file containing ${annotationId}.` };
    }

    const lastComment = annotation.comments[annotation.comments.length - 1];
    if (!lastComment || lastComment.author !== "agent") {
      return {
        isError: true,
        text: "Cannot resolve without replying first. Reply with `annotations_reply`, then resolve.",
      };
    }

    const unread = this.deps.store.getUnreadUserComments(fileKey, annotationId);
    if (unread.length > 0) {
      this.deps.store.markRead(fileKey, annotationId);
      this.deps.broadcast(fileKey);
      const formatted = unread
        .map((c) => `  ${c.kind === "question" ? "[question] " : ""}${c.text}`)
        .join("\n");
      return {
        isError: true,
        text:
          `Cannot resolve: ${unread.length} new user comment(s) added since you last read this annotation. ` +
          `Address the latest below before resolving:\n${formatted}`,
      };
    }

    this.deps.store.updateStatus(fileKey, annotationId, "resolved");
    this.deps.broadcast(fileKey);
    return { text: `${annotationId} — resolved` };
  }

  /** annotations_show — reprint one annotation (read-only). */
  async show(threadId: string, annotationId: string): Promise<QueueOutput> {
    const found = this.deps.store.findForThread(threadId, annotationId);
    if (!found) {
      return {
        isError: true,
        text: `Annotation ${annotationId} not found in any file linked to this thread.`,
      };
    }
    const { fileKey } = found;
    const fresh = await this.deps.ensureFresh(fileKey);
    if (!fresh) {
      return { isError: true, text: `Cannot read the file containing ${annotationId}.` };
    }
    // Re-fetch after re-anchoring so the printed offsets match the fresh content.
    const annotation = this.deps.store.getAnnotation(fileKey, annotationId);
    if (!annotation) {
      return { isError: true, text: `Annotation ${annotationId} not found.` };
    }
    return {
      text:
        formatAnnotationBody(fresh.displayPath, annotation, fresh.content) +
        "\n" +
        formatInstructions(annotation),
    };
  }

  /** annotations_start / annotations_end — working-state control. */
  async setWorking(threadId: string, annotationId: string, working: boolean): Promise<QueueOutput> {
    const found = this.deps.store.findForThread(threadId, annotationId);
    if (!found) {
      return {
        isError: true,
        text: `Annotation ${annotationId} not found in any file linked to this thread.`,
      };
    }
    const { fileKey } = found;
    this.deps.store.setWorking(fileKey, annotationId, working);
    if (working) this.deps.store.markRead(fileKey, annotationId);
    this.deps.broadcast(fileKey);
    return { text: `${annotationId} — ${working ? "working" : "stopped working"}` };
  }

  private countPendingOthers(threadId: string): number {
    return this.deps.store.pendingForThread(threadId).length;
  }
}
