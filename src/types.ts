/**
 * Shared plain-data types for MD Annotate. No runtime imports — both the
 * server (server.ts / src/store.ts) and the frontend (app.tsx) use these.
 * Keep everything strict-JSON-serializable: rpc results must survive JSON.
 */

/** Where a file being annotated lives; mirrors PluginFileOpenerSource. */
export interface AnnotateSource {
  kind: "workspace" | "host" | "thread-storage";
  threadId: string | null;
  environmentId: string | null;
  projectId: string | null;
}

/**
 * 'comment' (default) lets the agent decide whether to edit the doc.
 * 'question' tells the agent to answer in-thread and NOT modify the doc.
 */
export type CommentKind = "comment" | "question";

export interface Comment {
  id: string;
  /** "user" (the person reviewing) or "agent" (the bb thread's reply). */
  author: "user" | "agent";
  text: string;
  /** Present on user comments; agent replies are always plain comments. */
  kind?: CommentKind;
  createdAt: string;
}

export interface Annotation {
  id: string;
  /** Stable identity of the annotated file on its host ("hostId:absPath"). */
  fileKey: string;
  /** Human-facing path (workspace-relative or absolute). */
  filePath: string;
  selectedText: string;
  startOffset: number;
  endOffset: number;
  contextBefore: string;
  contextAfter: string;
  status: "open" | "resolved" | "deleted";
  /** True when selectedText can no longer be found in the file. */
  stale: boolean;
  /** True while an agent is working on this annotation (pulses in the UI). */
  working: boolean;
  /** The thread this annotation was created in; pushes and the queue scope by it. */
  threadId?: string | null;
  comments: Comment[];
  /** When the agent last read the annotation's full state. */
  claudeReadAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAnnotationRequest {
  selectedText: string;
  startOffset: number;
  endOffset: number;
  contextBefore: string;
  contextAfter: string;
  commentText: string;
  kind?: CommentKind;
}

export interface AnnotationSummary {
  id: string;
  fileKey: string;
  filePath: string;
  selectedText: string;
  status: "open" | "resolved" | "deleted";
  stale: boolean;
  working: boolean;
  comments: Comment[];
  createdAt: string;
  updatedAt: string;
}

/** A file → thread link: annotations in this file are queued to that thread. */
export interface FileLink {
  threadId: string;
  title: string;
}

/** A candidate thread the user can route annotations to. */
export interface ThreadOption {
  threadId: string;
  title: string;
}

/** Result of the frontend's initial load. */
export interface FileState {
  ok: boolean;
  error?: string;
  fileKey?: string;
  /** Path shown in the UI and agent messages (workspace-relative if possible). */
  displayPath?: string;
  /** Absolute path on the host, for agent messages. */
  absolutePath?: string;
  rawMarkdown?: string;
  annotations?: Annotation[];
  /** Threads this file is currently linked to (annotations queue to them). */
  links?: FileLink[];
  /** Candidate threads to route annotations to. */
  threadOptions?: ThreadOption[];
}
