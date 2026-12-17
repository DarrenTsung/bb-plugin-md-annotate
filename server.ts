// bb-plugin-md-annotate — server entry.
//
// Google-Docs-style inline annotations on markdown files, queued to a bb
// thread whose agent answers them one at a time. Ported from
// https://github.com/DarrenTsung/md-annotate:
//   - annotations + comment threads are stored per file (SQLite here, sidecar
//     JSON there) and re-anchored when the file changes;
//   - the queue discipline (next marks working; reply/resolve are blocked by
//     unread user comments; next refuses to advance past in-progress work) is
//     identical;
//   - instead of iTerm AppleScript, comments are pushed to a linked bb thread
//     via bb.sdk.threads.send, and the agent answers through native tools
//     (annotations_next/reply/resolve/...) or the `bb annotate` CLI.
import { defineRpcContract, type BbPluginApi, type PluginRpcHandlers } from "@bb/plugin-sdk";
import { z } from "zod";
import { AnnotationStore, MIGRATIONS } from "./src/store.js";
import { normalizeLineEndings } from "./src/textNormalize.js";
import { Queue, type QueueOutput } from "./src/queue.js";
import {
  createDocumentReviewRequests,
  DOCUMENT_REVIEW_NEEDS_THREAD,
  DOCUMENT_REVIEW_SEND_FAILED,
  type DocumentReviewThreadView,
} from "./src/review.js";
import { resolveFileKey, resolveSource, readResolved, type ResolvedFile } from "./src/resolve.js";
import type { Annotation, AnnotateSource, CommentKind, FileLink } from "./src/types.js";

// ---------------------------------------------------------------------------
// Schemas — shared between the rpc contract and store-side validation.
// ---------------------------------------------------------------------------

const sourceSchema = z
  .object({
    kind: z.enum(["workspace", "host", "thread-storage"]),
    threadId: z.string().nullable(),
    environmentId: z.string().nullable(),
    projectId: z.string().nullable(),
  })
  .strict();

const commentSchema = z.object({
  id: z.string(),
  author: z.enum(["user", "agent"]),
  text: z.string(),
  kind: z.enum(["comment", "question"]).optional(),
  createdAt: z.string(),
});

const annotationSchema = z.object({
  id: z.string(),
  fileKey: z.string(),
  filePath: z.string(),
  selectedText: z.string(),
  startOffset: z.number().int().nonnegative(),
  endOffset: z.number().int().nonnegative(),
  contextBefore: z.string(),
  contextAfter: z.string(),
  status: z.enum(["open", "resolved", "deleted"]),
  stale: z.boolean(),
  working: z.boolean(),
  comments: z.array(commentSchema),
  claudeReadAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const linkSchema = z.object({ threadId: z.string(), title: z.string() });

const fileInput = z.object({ path: z.string().min(1), source: sourceSchema }).strict();

export const rpcContract = defineRpcContract({
  loadFile: {
    input: fileInput,
    output: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      fileKey: z.string().optional(),
      displayPath: z.string().optional(),
      absolutePath: z.string().optional(),
      rawMarkdown: z.string().optional(),
      annotations: z.array(annotationSchema).optional(),
      links: z.array(linkSchema).optional(),
    }),
  },
  createAnnotation: {
    input: fileInput.extend({
      selectedText: z.string().min(1),
      startOffset: z.number().int().nonnegative(),
      endOffset: z.number().int().nonnegative(),
      contextBefore: z.string(),
      contextAfter: z.string(),
      commentText: z.string().min(1),
      kind: z.enum(["comment", "question"]).default("comment"),
    }),
    output: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      annotation: annotationSchema.optional(),
    }),
  },
  addComment: {
    input: fileInput.extend({
      annotationId: z.string().min(1),
      text: z.string().min(1),
      kind: z.enum(["comment", "question"]).default("comment"),
    }),
    output: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      comment: commentSchema.optional(),
    }),
  },
  updateAnnotation: {
    input: fileInput.extend({
      annotationId: z.string().min(1),
      status: z.enum(["open", "resolved"]).optional(),
      working: z.boolean().optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      annotation: annotationSchema.optional(),
    }),
  },
  deleteAnnotation: {
    input: fileInput.extend({ annotationId: z.string().min(1) }),
    output: z.object({ ok: z.boolean(), error: z.string().optional() }),
  },
  reviewAnnotations: {
    input: fileInput,
    output: z.object({
      ok: z.boolean(),
      sent: z.boolean().optional(),
      error: z.string().optional(),
    }),
  },
});

type RpcHandlers = PluginRpcHandlers<typeof rpcContract>;

// ---------------------------------------------------------------------------

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    autoSend: {
      type: "boolean",
      label: "Ping the linked thread when a comment is added",
      description: "On: each new comment sends a message to the thread the file is linked to, so the agent picks it up. Off: comments wait in the panel queue until you ask the agent to work through them.",
      default: true,
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);

  const store = new AnnotationStore(db);
  const documentReviews = createDocumentReviewRequests();
  const broadcast = (fileKey: string) => {
    bb.realtime.publish("annotations", { fileKey, at: Date.now() });
  };

  const ensureFresh = async (fileKey: string): Promise<{ content: string; displayPath: string } | null> => {
    try {
      const resolved = await resolveFileKey(bb.sdk, fileKey);
      const content = normalizeLineEndings(await readResolved(bb.sdk, resolved));
      const changed = store.reanchor(fileKey, content);
      if (changed) broadcast(fileKey);
      return { content, displayPath: resolved.displayPath };
    } catch (err) {
      bb.log.warn(`ensureFresh failed for ${fileKey}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const queue = new Queue({ store, ensureFresh, broadcast });

  // ---- helpers ------------------------------------------------------------

  const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

  const resolveFile = async (path: string, source: AnnotateSource): Promise<ResolvedFile> =>
    resolveSource(bb.sdk, source, path);

  async function threadTitle(threadId: string): Promise<string> {
    try {
      const t = await bb.sdk.threads.get({ threadId });
      return t.title ?? t.titleFallback ?? threadId;
    } catch {
      return threadId;
    }
  }

  async function linksWithTitles(fileKey: string): Promise<FileLink[]> {
    const ids = store.getThreadsForFile(fileKey);
    return Promise.all(ids.map(async (threadId) => ({ threadId, title: await threadTitle(threadId) })));
  }

  /** Re-anchor + return the file's full state for the UI. */
  async function loadState(resolved: ResolvedFile, content: string) {
    const changed = store.reanchor(resolved.fileKey, normalizeLineEndings(content));
    if (changed) broadcast(resolved.fileKey);
    return {
      fileKey: resolved.fileKey,
      displayPath: resolved.displayPath,
      absolutePath: resolved.absPath,
      rawMarkdown: content,
      annotations: store.listAnnotations(resolved.fileKey),
      links: await linksWithTitles(resolved.fileKey),
    };
  }

  // ---- push to the agent ----------------------------------------------------

  // Deliberately terse: the ping is only a doorbell. Everything it used to
  // carry (quote, comment text, id, instructions) is re-delivered in full by
  // annotations_next — and a ping lives in the thread history, re-billed as
  // input on every later turn.
  function buildPushMessage(
    _annotation: Annotation,
    resolved: ResolvedFile,
    opts: { followUp: boolean },
  ): string {
    return opts.followUp
      ? `✏️ Follow-up comment on \`${resolved.displayPath}\` — \`annotations_next\` will re-show it.`
      : `📌 New comment on \`${resolved.displayPath}\` — take it with \`annotations_next\` when you get a chance.`;
  }

  function isPingText(text: string): boolean {
    return text.startsWith("📌 New comment on") || text.startsWith("✏️ Follow-up comment on");
  }

  async function pushToThreads(fileKey: string, annotation: Annotation, resolved: ResolvedFile, followUp: boolean) {
    const { autoSend } = await settings.get();
    if (!autoSend) return;
    const text = buildPushMessage(annotation, resolved, { followUp });
    // Push only to the thread the annotation was created in. Earlier this
    // pushed to every linked thread, so a comment opened in several threads
    // was answered by several agents at once.
    const targets = annotation.threadId
      ? [annotation.threadId]
      : store.getThreadsForFile(fileKey).slice(0, 1);
    for (const threadId of targets) {
      try {
        // The ping queues behind whatever the agent is doing rather than
        // steering into its current turn — and one waiting ping is enough,
        // since annotations_next delivers every comment queued behind it.
        // If the queue can't be read, err on the side of pinging.
        const queued = await bb.sdk.threads.queuedMessages.list({ threadId }).catch(() => []);
        if (queued.some((m) => m.content.some((c) => c.type === "text" && isPingText(c.text)))) {
          continue;
        }
        await bb.sdk.threads.send({
          threadId,
          mode: "queue-if-active",
          input: [{ type: "text", text, mentions: [] }],
        });
      } catch (err) {
        bb.log.warn(`push to ${threadId} failed: ${errMsg(err)}`);
      }
    }
  }

  // ---- rpc handlers ---------------------------------------------------------

  const handlers: RpcHandlers = {
    async loadFile({ path, source }) {
      let resolved: ResolvedFile;
      try {
        resolved = await resolveFile(path, source);
        const content = await readResolved(bb.sdk, resolved);
        // The file reviews in the thread it is opened from: link it to the
        // current thread immediately so comments queue here without any
        // extra click.
        if (source.threadId) {
          store.linkFile(resolved.fileKey, source.threadId, resolved.displayPath, source.projectId);
        }
        return { ok: true, ...(await loadState(resolved, content)) };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    async createAnnotation(input) {
      const { path, source, ...req } = input;
      try {
        const resolved = await resolveFile(path, source);
        const content = normalizeLineEndings(await readResolved(bb.sdk, resolved));
        // Trust the client's mapped offsets, but guard against drift between
        // render and submit: if the stored slice no longer matches, re-derive.
        let startOffset = req.startOffset;
        let endOffset = req.endOffset;
        if (content.slice(startOffset, endOffset) !== req.selectedText) {
          const idx = content.indexOf(req.selectedText);
          if (idx !== -1) {
            startOffset = idx;
            endOffset = idx + req.selectedText.length;
          }
        }
        const annotation = store.create(resolved.fileKey, resolved.displayPath, {
          ...req,
          startOffset,
          endOffset,
        }, source.threadId);

        // Route to the thread the doc is open in.
        if (source.threadId) {
          store.linkFile(resolved.fileKey, source.threadId, resolved.displayPath, source.projectId);
        }
        await pushToThreads(resolved.fileKey, annotation, resolved, false);
        broadcast(resolved.fileKey);
        return { ok: true, annotation };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    async addComment({ path, source, annotationId, text, kind }) {
      try {
        const resolved = await resolveFile(path, source);
        const existing = store.getAnnotation(resolved.fileKey, annotationId);
        if (!existing) return { ok: false, error: "Annotation not found" };
        // A user reply reopens a resolved thread.
        if (existing.status === "resolved") {
          store.updateStatus(resolved.fileKey, annotationId, "open");
        }
        const comment = store.addComment(resolved.fileKey, annotationId, "user", text, kind as CommentKind);
        if (!comment) return { ok: false, error: "Annotation not found" };
        if (source.threadId) {
          store.linkFile(resolved.fileKey, source.threadId, resolved.displayPath, source.projectId);
        }
        const annotation = store.getAnnotation(resolved.fileKey, annotationId)!;
        await pushToThreads(resolved.fileKey, annotation, resolved, true);
        broadcast(resolved.fileKey);
        return { ok: true, comment };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    async updateAnnotation({ path, source, annotationId, status, working }) {
      try {
        const resolved = await resolveFile(path, source);
        if (status !== undefined) {
          store.updateStatus(resolved.fileKey, annotationId, status);
        }
        if (working !== undefined) {
          store.setWorking(resolved.fileKey, annotationId, working);
        }
        const annotation = store.getAnnotation(resolved.fileKey, annotationId);
        if (!annotation) return { ok: false, error: "Annotation not found" };
        broadcast(resolved.fileKey);
        return { ok: true, annotation };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    async deleteAnnotation({ path, source, annotationId }) {
      try {
        const resolved = await resolveFile(path, source);
        const ok = store.softDelete(resolved.fileKey, annotationId);
        if (!ok) return { ok: false, error: "Annotation not found" };
        broadcast(resolved.fileKey);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    async reviewAnnotations({ path, source }) {
      try {
        if (!source.threadId) return { ok: false, sent: false, error: DOCUMENT_REVIEW_NEEDS_THREAD };
        const panelThreadId = source.threadId;
        const resolved = await resolveFile(path, source);
        const thread: DocumentReviewThreadView = {
          async status() {
            const current = await bb.sdk.threads.get({ threadId: panelThreadId });
            return current.status;
          },
          async queuedTexts() {
            const queued = await bb.sdk.threads.queuedMessages.list({ threadId: panelThreadId });
            const texts: string[] = [];
            for (const message of queued) {
              for (const part of message.content) {
                if (part.type === "text") texts.push(part.text);
              }
            }
            return texts;
          },
          async timeline(args) {
            const page = await bb.sdk.threads.timeline({
              threadId: panelThreadId,
              ...(args.beforeAnchorSeq
                ? { beforeAnchorSeq: args.beforeAnchorSeq, beforeAnchorId: args.beforeAnchorId }
                : {}),
            });
            return {
              rows: page.rows,
              timelinePage: {
                hasOlderRows: page.timelinePage.hasOlderRows,
                olderCursor: page.timelinePage.olderCursor,
              },
            };
          },
        };
        const result = await documentReviews.requestDocumentReview(
          store,
          {
            panelThreadId,
            fileKey: resolved.fileKey,
            displayPath: resolved.displayPath,
          },
          async (message) => {
            try {
              await bb.sdk.threads.send({
                threadId: message.threadId,
                mode: message.mode,
                input: [{ type: "text", text: message.text, mentions: [] }],
              });
            } catch (err) {
              bb.log.warn(`document review send failed: ${errMsg(err)}`);
              throw err;
            }
          },
          thread,
        );
        if (result.toast) return { ok: false, sent: false, error: result.toast };
        return { ok: true, sent: result.sent };
      } catch (err) {
        bb.log.warn(`review annotations failed: ${errMsg(err)}`);
        return { ok: false, sent: false, error: DOCUMENT_REVIEW_SEND_FAILED };
      }
    },

  };

  bb.rpc.register(rpcContract, handlers);

  // ---- agent tools -----------------------------------------------------------

  const tool = <T extends z.ZodType>(def: {
    name: string;
    description: string;
    instructions?: string;
    labels?: { pending: string; completed: string };
    parameters: T;
    run(params: z.output<T>, threadId: string): Promise<QueueOutput>;
  }) => {
    bb.agents.registerTool({
      name: def.name,
      description: def.description,
      instructions: def.instructions,
      experimental_statusLabels: def.labels,
      parameters: def.parameters,
      async execute(params, ctx) {
        if (!ctx.threadId) {
          return { content: [{ type: "text", text: "This tool must run inside a bb thread." }], isError: true };
        }
        const out = await def.run(params, ctx.threadId);
        return { content: [{ type: "text", text: out.text }], isError: out.isError ?? false };
      },
    });
  };

  const annotationIdParam = z.object({ annotationId: z.string().min(1) });
  const noFilesHint =
    "Files link to a thread when a document is opened in the MD Annotate panel and commented on (or routed from the panel's header).";

  tool({
    name: "annotations_status",
    description: `List pending markdown annotations (comments/questions queued on documents linked to this thread). Returns each annotation's id, quoted selection, kind, and age. Use this before deciding what to work on. ${noFilesHint}`,
    labels: { pending: "Listing pending annotations", completed: "Listed pending annotations" },
    parameters: z.object({}),
    run: (_p, threadId) => queue.status(threadId),
  });

  tool({
    name: "annotations_next",
    description:
      `Take the next pending annotation for this thread — oldest first. Marks it in-progress and prints the full context: file, selected text with <selected> tags around surrounding lines, and the comment thread. ` +
      `Refuses to advance while another annotation is in progress: reply (annotations_reply), resolve (annotations_resolve), or abandon (annotations_end) it first. ` +
      `If the in-progress annotation gained new user comments, re-shows that one instead. After taking one, answer with annotations_reply. ${noFilesHint}`,
    labels: { pending: "Reading next annotation", completed: "Read next annotation" },
    parameters: z.object({}),
    run: (_p, threadId) => queue.next(threadId),
  });

  tool({
    name: "annotations_reply",
    description:
      `Reply to a markdown annotation. Args: annotationId (from annotations_status/next), text (your full answer — the user reads it in the annotation UI, not here), resolve (optional boolean; pass true when the comment is fully addressed). ` +
      `Blocked with the new comments listed if the user added comments since you last read the annotation — address them and re-run.`,
    labels: { pending: "Replying to annotation", completed: "Replied to annotation" },
    parameters: z.object({
      annotationId: z.string().min(1),
      text: z.string().min(1),
      resolve: z.boolean().optional().default(false),
    }),
    run: ({ annotationId, text, resolve }, threadId) => queue.reply(threadId, annotationId, text, resolve),
  });

  tool({
    name: "annotations_resolve",
    description:
      "Mark a markdown annotation resolved (its highlight turns quiet and it leaves the pending queue). Only allowed after you have replied — the last comment must be yours.",
    labels: { pending: "Resolving annotation", completed: "Resolved annotation" },
    parameters: annotationIdParam,
    run: ({ annotationId }, threadId) => queue.resolve(threadId, annotationId),
  });

  tool({
    name: "annotations_show",
    description:
      "Reprint one annotation's full body (file, context with the selection tagged, selected text, comments) without changing its working state. Use to re-read an annotation before replying.",
    labels: { pending: "Showing annotation", completed: "Showed annotation" },
    parameters: annotationIdParam,
    run: ({ annotationId }, threadId) => queue.show(threadId, annotationId),
  });

  tool({
    name: "annotations_start",
    description: "Mark an annotation as being worked on (pulses in the annotation UI). Usually unnecessary — annotations_next does this.",
    labels: { pending: "Marking annotation in progress", completed: "Marked annotation in progress" },
    parameters: annotationIdParam,
    run: ({ annotationId }, threadId) => queue.setWorking(threadId, annotationId, true),
  });

  tool({
    name: "annotations_end",
    description: "Clear an annotation's in-progress state (abandon it or hand it back to the queue).",
    labels: { pending: "Clearing annotation state", completed: "Cleared annotation state" },
    parameters: annotationIdParam,
    run: ({ annotationId }, threadId) => queue.setWorking(threadId, annotationId, false),
  });

  // ---- CLI: `bb annotate ...` -------------------------------------------------

  bb.cli.register({
    name: "annotate",
    summary: "Work through markdown annotations (comments/questions) queued for a thread",
    commands: [
      { name: "next", summary: "Take the next pending annotation (one at a time)", usage: "bb annotate next" },
      { name: "status", summary: "List pending annotations", usage: "bb annotate status" },
      { name: "show", summary: "Reprint an annotation (read-only)", usage: "bb annotate show <id>" },
      { name: "reply", summary: "Reply to an annotation", usage: "bb annotate reply <id> <text> [--resolve]" },
      { name: "resolve", summary: "Resolve an annotation (after replying)", usage: "bb annotate resolve <id>" },
      { name: "start", summary: "Mark an annotation as being worked on", usage: "bb annotate start <id>" },
      { name: "end", summary: "Clear an annotation's in-progress state", usage: "bb annotate end <id>" },
    ],
    async run(argv, ctx) {
      const out = await runCli(argv, ctx.threadId);
      return { exitCode: out.exitCode, stdout: out.stdout, stderr: out.stderr };
    },
  });

  async function runCli(
    argv: string[],
    ctxThreadId: string | undefined,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const sub = argv[0];
    const threadFlagIdx = argv.indexOf("--thread");
    const threadId = threadFlagIdx !== -1 ? argv[threadFlagIdx + 1] : ctxThreadId;
    if (!threadId) {
      return {
        exitCode: 1,
        stdout: "",
        stderr:
          "No thread context. Run from a bb thread, or pass --thread <threadId>.\n" +
          "Usage: bb annotate [--thread <id>] next|status|show|reply|resolve|start|end ...",
      };
    }
    const rest = argv.filter((a) => a !== "--thread" && a !== threadId);

    const present = async (p: Promise<QueueOutput>) => {
      const out = await p;
      return { exitCode: 0, stdout: out.text + "\n", stderr: "" };
    };

    switch (sub) {
      case "next":
      case "status":
        return present(queue[sub](threadId));
      case "show": {
        const id = rest[1];
        if (!id) return { exitCode: 1, stdout: "", stderr: "Usage: bb annotate show <id>" };
        return present(queue.show(threadId, id));
      }
      case "reply": {
        const resolve = rest.includes("--resolve");
        const positional = rest.filter((a) => a !== "--resolve");
        const id = positional[1];
        const text = positional.slice(2).join(" ").trim();
        if (!id || !text) {
          return { exitCode: 1, stdout: "", stderr: "Usage: bb annotate reply <id> \"text\" [--resolve]" };
        }
        return present(queue.reply(threadId, id, text, resolve));
      }
      case "resolve":
      case "start":
      case "end": {
        const id = rest[1];
        if (!id) return { exitCode: 1, stdout: "", stderr: `Usage: bb annotate ${sub} <id>` };
        if (sub === "resolve") return present(queue.resolve(threadId, id));
        return present(queue.setWorking(threadId, id, sub === "start"));
      }
      default:
        return {
          exitCode: 1,
          stdout: "",
          stderr:
            "Usage: bb annotate [--thread <id>] next | status | show <id> | reply <id> \"text\" [--resolve] | resolve <id> | start <id> | end <id>",
        };
    }
  }

  // Keep links tidy when a thread disappears.
  bb.events.on("thread.deleted", ({ thread }) => {
    store.unlinkThread(thread.id);
  });

  bb.log.info("md-annotate loaded");
}
