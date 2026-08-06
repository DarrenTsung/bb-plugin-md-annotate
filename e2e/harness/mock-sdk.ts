/**
 * In-memory stand-in for @bb/plugin-sdk/app, so the real AnnotatedMarkdown
 * component can run in a plain browser page under Playwright — no bb server,
 * no auth. The rpc fake implements just what the component calls.
 */
// @ts-ignore vite ?raw import
import rawDoc from "./demo.md?raw";

export interface PluginFileOpenerProps {
  path: string;
  source: {
    kind: "workspace" | "host" | "thread-storage";
    threadId?: string | null;
    environmentId?: string | null;
    projectId?: string | null;
  };
}

export function useBbContext() {
  return { threadId: "thr_demo", projectId: "proj_demo" };
}

type RealtimeCb = (payload: unknown) => void;
const realtimeSubs = new Set<RealtimeCb>();
export function useRealtime(_topic: string, cb: RealtimeCb) {
  realtimeSubs.add(cb);
}

// ---------------------------------------------------------------------------
// Fake annotation server
// ---------------------------------------------------------------------------

let nextId = 1;
const uid = (p: string) => `${p}-${nextId++}`;
const now = () => new Date().toISOString();
const minAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

function makeAnnotation(opts: {
  sel: string;
  status?: string;
  stale?: boolean;
  working?: boolean;
  comments: Array<{ author: "user" | "agent"; text: string; kind?: string; min: number }>;
  createdMin: number;
}) {
  const start = rawDoc.indexOf(opts.sel);
  return {
    id: uid("ann"),
    fileKey: "mock:/demo.md",
    filePath: "annotate-demo.md",
    selectedText: opts.sel,
    startOffset: start < 0 ? 200 : start,
    endOffset: (start < 0 ? 200 : start) + opts.sel.length,
    contextBefore: start < 0 ? "" : rawDoc.slice(Math.max(0, start - 40), start),
    contextAfter: start < 0 ? "" : rawDoc.slice(start + opts.sel.length, start + opts.sel.length + 40),
    status: opts.status ?? "open",
    stale: opts.stale ?? false,
    working: opts.working ?? false,
    threadId: "thr_demo",
    comments: opts.comments.map((c) => ({
      id: uid("c"),
      author: c.author,
      text: c.text,
      kind: c.kind ?? null,
      createdAt: minAgo(c.min),
    })),
    createdAt: minAgo(opts.createdMin),
    updatedAt: minAgo(opts.createdMin - 1),
  };
}

const annotations: any[] = [
  makeAnnotation({
    sel: "Sabotage is expensive and rare",
    createdMin: 65,
    comments: [
      { author: "user", text: "Is sabotage fun enough to keep at all?", kind: "question", min: 65 },
      { author: "agent", text: "The rarity is doing real work — keep **Seagull Swarm** only.", min: 50 },
    ],
  }),
  makeAnnotation({
    sel: "the tide turns at the end of round 12",
    createdMin: 25,
    comments: [{ author: "user", text: "12 rounds feels long — have you playtested at 10?", kind: "comment", min: 25 }],
  }),
  makeAnnotation({
    sel: "the boardwalk is shared",
    status: "resolved",
    createdMin: 120,
    comments: [
      { author: "user", text: "This is the best idea in the doc, lead with it.", kind: "comment", min: 120 },
      { author: "agent", text: "Moved it up into the pitch's first paragraph.", min: 110 },
    ],
  }),
];

const state = () => ({
  ok: true,
  fileKey: "mock:/demo.md",
  displayPath: "annotate-demo.md",
  absolutePath: "/demo.md",
  rawMarkdown: rawDoc,
  annotations: JSON.parse(JSON.stringify(annotations)),
  links: [{ threadId: "thr_demo", title: "Demo thread" }],
  threadOptions: [{ threadId: "thr_demo", title: "Demo thread" }],
});

const callLog: Array<{ method: string; args: any }> = [];

const rpc = {
  async call(method: string, args: any): Promise<any> {
    callLog.push({ method, args });
    switch (method) {
      case "loadFile":
        return state();
      case "createAnnotation": {
        const a = {
          id: uid("ann"),
          fileKey: "mock:/demo.md",
          filePath: "annotate-demo.md",
          selectedText: args.selectedText,
          startOffset: args.startOffset,
          endOffset: args.endOffset,
          contextBefore: args.contextBefore,
          contextAfter: args.contextAfter,
          status: "open",
          stale: false,
          working: false,
          threadId: "thr_demo",
          comments: [
            { id: uid("c"), author: "user", text: args.commentText, kind: args.kind ?? "comment", createdAt: now() },
          ],
          createdAt: now(),
          updatedAt: now(),
        };
        annotations.push(a);
        return { ok: true, annotation: JSON.parse(JSON.stringify(a)) };
      }
      case "addComment": {
        const a = annotations.find((x) => x.id === args.annotationId);
        if (!a) return { ok: false, error: "not found" };
        a.comments.push({ id: uid("c"), author: "user", text: args.text, kind: args.kind ?? "comment", createdAt: now() });
        a.updatedAt = now();
        return { ok: true };
      }
      case "updateAnnotation": {
        const a = annotations.find((x) => x.id === args.annotationId);
        if (!a) return { ok: false, error: "not found" };
        if (args.status) a.status = args.status;
        a.updatedAt = now();
        return { ok: true };
      }
      case "deleteAnnotation": {
        const i = annotations.findIndex((x) => x.id === args.annotationId);
        if (i >= 0) annotations.splice(i, 1);
        return { ok: true };
      }
      case "linkThread":
      case "unlinkThread":
        return { ok: true };
      default:
        return { ok: false, error: `unmocked rpc: ${method}` };
    }
  },
};

export function useRpc() {
  return rpc;
}

// Test hooks: let the Playwright script push a realtime event (simulating the
// server broadcast → the component reloads) and inspect rpc traffic.
(window as any).__mock = {
  callLog,
  annotations,
  broadcast() {
    for (const cb of realtimeSubs) cb({ fileKey: "mock:/demo.md" });
  },
  setWorking(id: string, working: boolean) {
    const a = annotations.find((x) => x.id === id);
    if (a) a.working = working;
  },
};
