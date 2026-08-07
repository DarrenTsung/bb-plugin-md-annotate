/**
 * Annotation storage over the plugin's SQLite database.
 *
 * Ported from md-annotate's AnnotationService (sidecar JSON files) with the
 * state moved into SQLite and keyed by a stable `fileKey` ("hostId:absPath").
 * The queue semantics are unchanged: an annotation needs an agent reply when
 * its last comment is a user comment and it is not being worked on; the
 * agent's `working` flag enforces one-at-a-time processing.
 */
import type { Database } from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  looseNormalizeNeedle,
  looseNormalizeWithMap,
  normalizeNeedle,
  normalizeWithMap,
} from "./textNormalize.js";
import type {
  Annotation,
  Comment,
  CommentKind,
  CreateAnnotationRequest,
} from "./types.js";

const CONTEXT_LENGTH = 30;

/** Schema migrations — statement index = migration id. Append-only. */
export const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS annotations (
     id TEXT PRIMARY KEY,
     file_key TEXT NOT NULL,
     file_path TEXT NOT NULL,
     selected_text TEXT NOT NULL,
     start_offset INTEGER NOT NULL,
     end_offset INTEGER NOT NULL,
     context_before TEXT NOT NULL DEFAULT '',
     context_after TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'open',
     stale INTEGER NOT NULL DEFAULT 0,
     working INTEGER NOT NULL DEFAULT 0,
     claude_read_at TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_annotations_file ON annotations(file_key)`,
  `CREATE TABLE IF NOT EXISTS comments (
     id TEXT PRIMARY KEY,
     annotation_id TEXT NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
     author TEXT NOT NULL,
     text TEXT NOT NULL,
     kind TEXT,
     created_at TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_comments_annotation ON comments(annotation_id)`,
  `CREATE TABLE IF NOT EXISTS file_links (
     file_key TEXT NOT NULL,
     file_path TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     project_id TEXT NOT NULL DEFAULT '',
     updated_at TEXT NOT NULL,
     PRIMARY KEY (file_key, thread_id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_file_links_thread ON file_links(thread_id)`,
  // Each annotation belongs to the single thread it was created in; pushes
  // and the queue scope by this, not by every file link. NULL = legacy rows
  // created before this column (still reachable through file links).
  `ALTER TABLE annotations ADD COLUMN thread_id TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_annotations_thread ON annotations(thread_id)`,
];

/** Normalize CRLF / lone-CR line endings to LF (offsets must agree with the
 *  markdown-it source maps, which are LF-based). */
export function normalizeLineEndings(s: string): string {
  return s.replace(/\r\n?/g, "\n");
}

interface AnnotationRow {
  id: string;
  file_key: string;
  file_path: string;
  selected_text: string;
  start_offset: number;
  end_offset: number;
  context_before: string;
  context_after: string;
  status: "open" | "resolved" | "deleted";
  stale: number;
  working: number;
  claude_read_at: string | null;
  thread_id: string | null;
  created_at: string;
  updated_at: string;
}

interface CommentRow {
  id: string;
  annotation_id: string;
  author: "user" | "agent";
  text: string;
  kind: CommentKind | null;
  created_at: string;
}

export class AnnotationStore {
  constructor(private db: Database) {}

  // ---- annotation CRUD ---------------------------------------------------

  listAnnotations(fileKey: string): Annotation[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM annotations WHERE file_key = ? AND status != 'deleted' ORDER BY created_at ASC",
      )
      .all(fileKey) as AnnotationRow[];
    return rows.map((r) => this.toAnnotation(r));
  }

  getAnnotation(fileKey: string, id: string): Annotation | null {
    const row = this.db
      .prepare("SELECT * FROM annotations WHERE file_key = ? AND id = ?")
      .get(fileKey, id) as AnnotationRow | undefined;
    return row ? this.toAnnotation(row) : null;
  }

  getById(id: string): Annotation | null {
    const row = this.db
      .prepare("SELECT * FROM annotations WHERE id = ?")
      .get(id) as AnnotationRow | undefined;
    return row ? this.toAnnotation(row) : null;
  }

  create(fileKey: string, filePath: string, req: CreateAnnotationRequest, threadId: string | null = null): Annotation {
    const now = new Date().toISOString();
    const id = randomUUID();
    const commentId = randomUUID();
    this.db
      .prepare(
        `INSERT INTO annotations
           (id, file_key, file_path, selected_text, start_offset, end_offset,
            context_before, context_after, status, stale, working,
            claude_read_at, thread_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', 0, 0, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        fileKey,
        filePath,
        req.selectedText,
        req.startOffset,
        req.endOffset,
        req.contextBefore,
        req.contextAfter,
        threadId,
        now,
        now,
      );
    this.db
      .prepare(
        "INSERT INTO comments (id, annotation_id, author, text, kind, created_at) VALUES (?, ?, 'user', ?, ?, ?)",
      )
      .run(commentId, id, req.commentText, req.kind ?? "comment", now);
    return this.getAnnotation(fileKey, id)!;
  }

  updateStatus(fileKey: string, id: string, status: "open" | "resolved"): Annotation | null {
    this.db
      .prepare(
        "UPDATE annotations SET status = ?, updated_at = ? WHERE file_key = ? AND id = ?",
      )
      .run(status, new Date().toISOString(), fileKey, id);
    return this.getAnnotation(fileKey, id);
  }

  setWorking(fileKey: string, id: string, working: boolean): Annotation | null {
    this.db
      .prepare(
        "UPDATE annotations SET working = ?, updated_at = ? WHERE file_key = ? AND id = ?",
      )
      .run(working ? 1 : 0, new Date().toISOString(), fileKey, id);
    return this.getAnnotation(fileKey, id);
  }

  softDelete(fileKey: string, id: string): boolean {
    const info = this.db
      .prepare("UPDATE annotations SET status = 'deleted', updated_at = ? WHERE file_key = ? AND id = ?")
      .run(new Date().toISOString(), fileKey, id);
    return info.changes > 0;
  }

  addComment(
    fileKey: string,
    annotationId: string,
    author: "user" | "agent",
    text: string,
    kind: CommentKind = "comment",
  ): Comment | null {
    const existing = this.db
      .prepare("SELECT id FROM annotations WHERE file_key = ? AND id = ?")
      .get(fileKey, annotationId);
    if (!existing) return null;
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO comments (id, annotation_id, author, text, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, annotationId, author, text, author === "user" ? kind : null, createdAt);
    this.db
      .prepare("UPDATE annotations SET updated_at = ? WHERE id = ?")
      .run(createdAt, annotationId);
    return { id, author, text, ...(author === "user" ? { kind } : {}), createdAt };
  }

  // ---- agent read-tracking ------------------------------------------------

  markRead(fileKey: string, id: string): void {
    this.db
      .prepare("UPDATE annotations SET claude_read_at = ? WHERE file_key = ? AND id = ?")
      .run(new Date().toISOString(), fileKey, id);
  }

  /** User comments added after the agent last read the annotation, oldest first. */
  getUnreadUserComments(fileKey: string, id: string): Comment[] {
    const row = this.db
      .prepare("SELECT claude_read_at, created_at FROM annotations WHERE file_key = ? AND id = ?")
      .get(fileKey, id) as { claude_read_at: string | null; created_at: string } | undefined;
    if (!row) return [];
    const cursorMs = new Date(row.claude_read_at ?? row.created_at).getTime();
    const comments = this.db
      .prepare("SELECT * FROM comments WHERE annotation_id = ? AND author = 'user' ORDER BY created_at ASC")
      .all(id) as CommentRow[];
    return comments
      .filter((c) => new Date(c.created_at).getTime() > cursorMs)
      .map((c) => this.toComment(c));
  }

  // ---- file → thread links --------------------------------------------------

  linkFile(fileKey: string, threadId: string, filePath: string, projectId: string | null): void {
    this.db
      .prepare(
        `INSERT INTO file_links (file_key, file_path, thread_id, project_id, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(file_key, thread_id) DO UPDATE SET updated_at = excluded.updated_at`,
      )
      .run(fileKey, filePath, threadId, projectId ?? "", new Date().toISOString());
  }

  unlinkFile(fileKey: string, threadId: string): void {
    this.db.prepare("DELETE FROM file_links WHERE file_key = ? AND thread_id = ?").run(fileKey, threadId);
  }

  getThreadsForFile(fileKey: string): string[] {
    const rows = this.db
      .prepare("SELECT thread_id FROM file_links WHERE file_key = ?")
      .all(fileKey) as { thread_id: string }[];
    return rows.map((r) => r.thread_id);
  }

  getFilesForThread(threadId: string): Array<{ fileKey: string; filePath: string }> {
    const rows = this.db
      .prepare("SELECT file_key, file_path FROM file_links WHERE thread_id = ?")
      .all(threadId) as { file_key: string; file_path: string }[];
    return rows.map((r) => ({ fileKey: r.file_key, filePath: r.file_path }));
  }

  unlinkThread(threadId: string): void {
    this.db.prepare("DELETE FROM file_links WHERE thread_id = ?").run(threadId);
  }

  // ---- queue queries (ported from md-annotate /api/next etc.) ---------------

  /** Annotations needing an agent reply: open, not worked on, last comment is a user's. */
  pendingForThread(threadId: string): Array<{ fileKey: string; annotation: Annotation }> {
    const out: Array<{ fileKey: string; annotation: Annotation }> = [];
    for (const a of this.listOwnedForThread(threadId)) {
      if (a.status !== "open" || a.working) continue;
      const last = a.comments[a.comments.length - 1];
      if (last && last.author === "user") out.push({ fileKey: a.fileKey, annotation: a });
    }
    return out;
  }

  /** Annotations an agent is currently working on (open + working). */
  inProgressForThread(threadId: string): Array<{ fileKey: string; annotation: Annotation }> {
    const out: Array<{ fileKey: string; annotation: Annotation }> = [];
    for (const a of this.listOwnedForThread(threadId)) {
      if (a.status === "open" && a.working) out.push({ fileKey: a.fileKey, annotation: a });
    }
    return out;
  }

  /** Locate an annotation in any file linked to the thread. */
  findForThread(threadId: string, annotationId: string): { fileKey: string; annotation: Annotation } | null {
    for (const a of this.listOwnedForThread(threadId)) {
      if (a.id === annotationId) return { fileKey: a.fileKey, annotation: a };
    }
    return null;
  }

  /**
   * All non-deleted annotations visible to a thread: those created in this
   * thread (thread_id set), plus legacy rows without a thread that sit in a
   * file linked to this thread.
   */
  private listOwnedForThread(threadId: string): Annotation[] {
    const owned = this.db
      .prepare("SELECT * FROM annotations WHERE thread_id = ? AND status != 'deleted' ORDER BY created_at ASC")
      .all(threadId) as AnnotationRow[];
    const ownedIds = new Set(owned.map((r) => r.id));
    // Legacy rows (created before the thread_id column) are reachable through
    // any file link. Annotations with a thread_id belong exclusively to that
    // thread, so linked files must not leak them into other threads.
    const legacy = this.getFilesForThread(threadId).flatMap(({ fileKey }) =>
      this.db
        .prepare("SELECT * FROM annotations WHERE file_key = ? AND status != 'deleted' AND thread_id IS NULL ORDER BY created_at ASC")
        .all(fileKey) as AnnotationRow[],
    );
    const seen = new Set<string>(ownedIds);
    return [...owned.map((r) => this.toAnnotation(r)), ...legacy.map((r) => this.toAnnotation(r)).filter((a) => !seen.has(a.id))];
  }

  // ---- re-anchoring (ported from md-annotate AnnotationService.reanchor) ----

  /**
   * Re-anchor annotations after the markdown file changes. Returns whether
   * any annotation changed (the caller persists + broadcasts).
   */
  reanchor(fileKey: string, newContent: string): boolean {
    const rows = this.db
      .prepare("SELECT * FROM annotations WHERE file_key = ? AND status != 'deleted'")
      .all(fileKey) as AnnotationRow[];
    let changed = false;
    const touch = this.db.prepare(
      "UPDATE annotations SET start_offset = ?, end_offset = ?, selected_text = ?, context_before = ?, context_after = ?, stale = ?, updated_at = ? WHERE id = ?",
    );

    for (const row of rows) {
      const id = row.id;
      const selectedText = row.selected_text;
      const currentSlice = newContent.slice(row.start_offset, row.end_offset);
      if (currentSlice === selectedText) {
        if (row.stale) {
          touch.run(row.start_offset, row.end_offset, selectedText, row.context_before, row.context_after, 0, new Date().toISOString(), id);
          changed = true;
        }
        continue;
      }

      // Try to find the text elsewhere in the document.
      const candidates: { start: number; end: number }[] = [];
      let searchStart = 0;
      while (true) {
        const idx = newContent.indexOf(selectedText, searchStart);
        if (idx === -1) break;
        candidates.push({ start: idx, end: idx + selectedText.length });
        searchStart = idx + 1;
      }

      // A selection made across a soft-wrapped markdown line stores the DOM's
      // text (no wrap indentation), which never byte-matches the raw file — so
      // fall back to whitespace-normalized matching, mapped back to raw
      // offsets. On success the selected text is healed to the raw slice so
      // the next pass matches exactly.
      if (candidates.length === 0) {
        const needle = normalizeNeedle(selectedText);
        if (needle.length > 0) {
          const norm = normalizeWithMap(newContent);
          let from = 0;
          while (true) {
            const idx = norm.text.indexOf(needle, from);
            if (idx === -1) break;
            candidates.push({
              start: norm.map[idx],
              end: norm.map[idx + needle.length - 1] + 1,
            });
            from = idx + 1;
          }
        }
      }

      // Loose tier: the stored text may carry the renderer's transforms
      // (emphasis markers gone, curly quotes) while the raw has the markdown
      // syntax — drop the markers and fold the quotes on both sides.
      if (candidates.length === 0) {
        const needle = looseNormalizeNeedle(selectedText);
        if (needle.length > 0) {
          const loose = looseNormalizeWithMap(newContent);
          let from = 0;
          while (true) {
            const idx = loose.text.indexOf(needle, from);
            if (idx === -1) break;
            candidates.push({
              start: loose.map[idx],
              end: loose.map[idx + needle.length - 1] + 1,
            });
            from = idx + 1;
          }
        }
      }

      if (candidates.length === 0) {
        if (!row.stale) {
          touch.run(row.start_offset, row.end_offset, selectedText, row.context_before, row.context_after, 1, new Date().toISOString(), id);
          changed = true;
        }
        continue;
      }

      // Score each match by surrounding context, proximity as tiebreaker.
      let best = candidates[0];
      let bestScore = 0;
      for (const cand of candidates) {
        let score = 0;
        const before = newContent.slice(Math.max(0, cand.start - CONTEXT_LENGTH), cand.start);
        const after = newContent.slice(cand.end, cand.end + CONTEXT_LENGTH);

        if (before.endsWith(row.context_before) && row.context_before.length >= 5) score += 2;
        else if (row.context_before.length >= 10 && before.includes(row.context_before.slice(-10))) score += 1;

        if (after.startsWith(row.context_after) && row.context_after.length >= 5) score += 2;
        else if (row.context_after.length >= 10 && after.includes(row.context_after.slice(0, 10))) score += 1;

        const closer = Math.abs(cand.start - row.start_offset) < Math.abs(best.start - row.start_offset);
        if (score > bestScore || (score === bestScore && closer)) {
          bestScore = score;
          best = cand;
        }
      }

      // Require at least partial context match — without any context evidence
      // the match could be a coincidental duplicate.
      if (bestScore === 0) {
        if (!row.stale) {
          touch.run(row.start_offset, row.end_offset, selectedText, row.context_before, row.context_after, 1, new Date().toISOString(), id);
          changed = true;
        }
        continue;
      }

      const contextBefore = newContent.slice(Math.max(0, best.start - CONTEXT_LENGTH), best.start);
      const contextAfter = newContent.slice(best.end, best.end + CONTEXT_LENGTH);
      touch.run(best.start, best.end, newContent.slice(best.start, best.end), contextBefore, contextAfter, 0, new Date().toISOString(), id);
      changed = true;
    }

    return changed;
  }

  // ---- row mapping -----------------------------------------------------------

  private toAnnotation(r: AnnotationRow): Annotation {
    const comments = this.db
      .prepare("SELECT * FROM comments WHERE annotation_id = ? ORDER BY created_at ASC")
      .all(r.id) as CommentRow[];
    return {
      id: r.id,
      fileKey: r.file_key,
      filePath: r.file_path,
      selectedText: r.selected_text,
      startOffset: r.start_offset,
      endOffset: r.end_offset,
      contextBefore: r.context_before,
      contextAfter: r.context_after,
      status: r.status,
      stale: r.stale === 1,
      working: r.working === 1,
      comments: comments.map((c) => this.toComment(c)),
      ...(r.thread_id ? { threadId: r.thread_id } : {}),
      ...(r.claude_read_at ? { claudeReadAt: r.claude_read_at } : {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private toComment(c: CommentRow): Comment {
    return {
      id: c.id,
      author: c.author,
      text: c.text,
      ...(c.kind ? { kind: c.kind } : {}),
      createdAt: c.created_at,
    };
  }
}
