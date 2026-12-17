/**
 * Agent-facing formatting for annotation queue items. Ported from
 * md-annotate's printAnnotationBody / printAnnotationInstructions: the same
 * `File / ID / Kind / Context with <selected> tags / Comments` body plus an
 * instructions block that keeps the agent's reply inside the tool call.
 */
import type { Annotation } from "./types.js";

export const SEP = "─".repeat(60);

function lastUserComment(a: Annotation) {
  return [...a.comments].reverse().find((c) => c.author === "user");
}

export function isQuestion(a: Annotation): boolean {
  return lastUserComment(a)?.kind === "question";
}

/** Build the context block with <selected> tags around the exact selection. */
function contextBlock(content: string, a: Annotation): string {
  const lines = content.split("\n");
  const startLine = content.slice(0, a.startOffset).split("\n").length;
  const selectedLines = a.selectedText.split("\n").length;
  const endLine = startLine - 1 + selectedLines - 1;
  const ctxStart = Math.max(0, startLine - 1 - 3);
  const ctxEnd = Math.min(lines.length - 1, endLine + 3);

  const ctxLineStart =
    content.split("\n").slice(0, ctxStart).join("\n").length + (ctxStart > 0 ? 1 : 0);
  const selStart = a.startOffset - ctxLineStart;
  const selEnd = a.endOffset - ctxLineStart;
  const ctxText = lines.slice(ctxStart, ctxEnd + 1).join("\n");
  const tagged =
    ctxText.slice(0, selStart) +
    "<selected>" +
    ctxText.slice(selStart, selEnd) +
    "</selected>" +
    ctxText.slice(selEnd);

  return tagged
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
}

/**
 * The full annotation body: file, id, kind, target + context, comments.
 * Returns whether the latest user comment is a question (reply-only).
 */
export function formatAnnotationBody(
  displayPath: string,
  a: Annotation,
  content: string,
): string {
  const question = isQuestion(a);
  const parts: string[] = [SEP];
  parts.push(`File: ${displayPath}`);
  parts.push(`ID: ${a.id}`);
  if (question) {
    parts.push(
      "Kind: QUESTION — respond in the comment thread only. Do NOT edit the document.",
    );
  }

  const startLine = content.slice(0, a.startOffset).split("\n").length;
  const selectedLines = a.selectedText.split("\n").length;
  const endLine = startLine - 1 + selectedLines - 1;

  parts.push(SEP);
  parts.push(`Context (lines ${startLine}-${endLine + 1}):`);
  parts.push(contextBlock(content, a));
  parts.push(SEP);
  parts.push("Selected text:");
  parts.push(`    ${a.selectedText}`);
  parts.push(SEP);
  parts.push("Comments:");
  for (const c of a.comments) {
    const tag = c.author === "user" && c.kind === "question" ? " [question]" : "";
    parts.push(`  ${c.author}${tag}: ${c.text}`);
  }
  parts.push(SEP);
  return parts.join("\n");
}

/** The reply/resolve guidance block. Keep the agent's answer in the tool. */
export function formatInstructions(a: Annotation): string {
  const question = isQuestion(a);
  const parts: string[] = [];
  parts.push("Instructions:");
  parts.push(
    `  - Put your full response inside \`annotations_reply\` (annotationId: ${a.id}, text: "...").`,
  );
  parts.push(
    "  - The user is reading in the annotation UI, not this tool call. Do NOT repeat or summarize",
    "    your reply as prose here — just run the tool. Brief tool-prep notes are fine.",
  );
  if (question) {
    parts.push("  - This is a [question]. Reply only; do NOT edit the source document.");
  } else {
    parts.push(
      "  - If you edit the document to address the comment, mention what you changed in the reply.",
    );
  }
  parts.push(
    `  - Pass resolve: true when the comment is fully addressed: \`annotations_reply\` with resolve: true.`,
  );
  parts.push(
    "  - If this reply is part of a document review, pass resolve: false and do not accept the annotation.",
  );
  parts.push(SEP);
  return parts.join("\n");
}

/** One-line summary used by annotations_status. */
export function formatStatusLine(a: Annotation, ago: string): string {
  const text =
    a.selectedText.length > 40 ? a.selectedText.slice(0, 37) + "..." : a.selectedText;
  const working = a.working ? " [working]" : "";
  const question = isQuestion(a) ? " [question]" : "";
  const stale = a.stale ? " [stale: text no longer found in file]" : "";
  return `  ${a.id}  "${text}"${question}${working}${stale} (${ago})`;
}

export function formatRelativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60000) return "just now";
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return `${Math.floor(diff / 86400000)}d ago`;
}
