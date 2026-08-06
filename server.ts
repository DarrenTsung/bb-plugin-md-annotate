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
import { Queue, type QueueOutput } from "./src/queue.js";
import { resolveFileKey, resolveSource, readResolved, type ResolvedFile } from "./src/resolve.js";
import type { Annotation, AnnotateSource, CommentKind, FileLink, ThreadOption } from "./src/types.js";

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
const threadOptionSchema = z.object({ threadId: z.string(), title: z.string() });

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
      threadOptions: z.array(threadOptionSchema).optional(),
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
  linkThread: {
    input: fileInput.extend({ threadId: z.string().min(1) }),
    output: z.object({ ok: z.boolean(), error: z.string().optional(), links: z.array(linkSchema).optional() }),
  },
  unlinkThread: {
    input: fileInput.extend({ threadId: z.string().min(1) }),
    output: z.object({ ok: z.boolean(), error: z.string().optional(), links: z.array(linkSchema).optional() }),
  },
  createReviewThread: {
    input: fileInput.extend({ projectId: z.string().min(1) }),
    output: z.object({ ok: z.boolean(), error: z.string().optional(), threadId: z.string().optional() }),
  },
});

type RpcHandlers = PluginRpcHandlers<typeof rpcContract>;

const REVIEW_THREAD_PROMPT = `You are the review thread for markdown documents annotated with MD Annotate.

Annotations (comments and questions on selected text) queue to this thread. Work through them one at a time:
- \`annotations_status\` — list pending annotations.
- \`annotations_next\` — take the next one (oldest first). It prints the file, the selected text with surrounding context, and the comment thread.
- \`annotations_reply\` — put your full answer here (annotationId, text, resolve: true when fully addressed). The user reads it in the annotation UI, not this chat.
- \`annotations_resolve\` — close an annotation after replying.
- \`annotations_show\` — re-read an annotation at any time.

Questions are answer-only: never edit the document for them. For comments you may edit the document to address them and say what you changed in the reply. Do not take unrelated actions unless the user asks.`;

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
  const broadcast = (fileKey: string) => {
    bb.realtime.publish("annotations", { fileKey, at: Date.now() });
  };

  const ensureFresh = async (fileKey: string): Promise<{ content: string; displayPath: string } | null> => {
    try {
      const resolved = await resolveFileKey(bb.sdk, fileKey);
      const content = await readResolved(bb.sdk, resolved);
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

  async function threadOptionsFor(projectId: string | null): Promise<ThreadOption[]> {
    if (!projectId) return [];
    try {
      const threads = await bb.sdk.threads.list({ projectId, limit: 30 });
      return threads.map((t) => ({
        threadId: t.id,
        title: t.title ?? t.titleFallback ?? t.id,
      }));
    } catch {
      return [];
    }
  }

  /** Re-anchor + return the file's full state for the UI. */
  async function loadState(resolved: ResolvedFile, content: string) {
    const changed = store.reanchor(resolved.fileKey, content);
    if (changed) broadcast(resolved.fileKey);
    return {
      fileKey: resolved.fileKey,
      displayPath: resolved.displayPath,
      absolutePath: resolved.absPath,
      rawMarkdown: content,
      annotations: store.listAnnotations(resolved.fileKey),
      links: await linksWithTitles(resolved.fileKey),
      threadOptions: await threadOptionsFor(resolved.projectId),
    };
  }

  // ---- push to the agent ----------------------------------------------------

  function buildPushMessage(
    annotation: Annotation,
    resolved: ResolvedFile,
    opts: { followUp: boolean },
  ): string {
    const lastUser = [...annotation.comments].reverse().find((c) => c.author === "user");
    const quote = annotation.selectedText.split("\n").slice(0, 3).join(" ");
    const head = opts.followUp
      ? `✏️ Follow-up comment on annotation \`${annotation.id}\` in \`${resolved.displayPath}\``
      : `📌 New comment on \`${resolved.displayPath}\` (annotation \`${annotation.id}\`)`;
    const lines = [
      head,
      "",
      `> ${quote.length > 200 ? quote.slice(0, 197) + "..." : quote}`,
      "",
      `**Comment:** ${lastUser?.text ?? ""}`,
      "",
      `File: ${resolved.absPath}`,
      "",
      opts.followUp
        ? `The user added a comment while you may be working on this annotation. Re-read it with \`annotations_show\` before replying.`
        : `Take it with \`annotations_next\` (one at a time) and put your full reply in \`annotations_reply\` (annotationId: \`${annotation.id}\`, resolve: true when addressed). You may edit the document to address it and mention what you changed.`,
    ];
    return lines.join("\n");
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
        await bb.sdk.threads.send({
          threadId,
          mode: "auto",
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
        // current thread immediately so "Send to:" shows it and comments
        // queue here without any extra click.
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
        const content = await readResolved(bb.sdk, resolved);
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

        // Route to the thread the doc is open in (the opener also allows
        // choosing another thread explicitly).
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

    async linkThread({ path, source, threadId }) {
      try {
        const resolved = await resolveFile(path, source);
        store.linkFile(resolved.fileKey, threadId, resolved.displayPath, source.projectId);
        broadcast(resolved.fileKey);
        return { ok: true, links: await linksWithTitles(resolved.fileKey) };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    async unlinkThread({ path, source, threadId }) {
      try {
        const resolved = await resolveFile(path, source);
        store.unlinkFile(resolved.fileKey, threadId);
        broadcast(resolved.fileKey);
        return { ok: true, links: await linksWithTitles(resolved.fileKey) };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    async createReviewThread({ path, source, projectId }) {
      try {
        const resolved = await resolveFile(path, source);
        const environment = source.environmentId
          ? { type: "reuse" as const, environmentId: source.environmentId }
          : { type: "project-default" as const };
        const thread = await bb.sdk.threads.spawn({
          projectId,
          environment,
          title: `Review: ${resolved.displayPath}`,
          prompt: REVIEW_THREAD_PROMPT,
          visibility: "visible",
        });
        store.linkFile(resolved.fileKey, thread.id, resolved.displayPath, projectId);
        broadcast(resolved.fileKey);
        return { ok: true, threadId: thread.id };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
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
