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
  /** Raw-file offsets when the DOM-captured `sel` differs from the raw slice
   *  (soft-wrapped selections) or the text no longer exists (stale). */
  startOffset?: number;
  endOffset?: number;
  status?: string;
  stale?: boolean;
  working?: boolean;
  comments: Array<{ author: "user" | "agent"; text: string; kind?: string; min: number }>;
  createdMin: number;
}) {
  const found = rawDoc.indexOf(opts.sel);
  const start = opts.startOffset ?? (found < 0 ? 200 : found);
  const end = opts.endOffset ?? start + opts.sel.length;
  return {
    id: uid("ann"),
    fileKey: "mock:/demo.md",
    filePath: "annotate-demo.md",
    selectedText: opts.sel,
    startOffset: start,
    endOffset: end,
    contextBefore: rawDoc.slice(Math.max(0, start - 40), start),
    contextAfter: rawDoc.slice(end, end + 40),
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
  // Two resolved threads on adjacent text in "The turn" paragraph with no
  // open thread between them: the margin collapses them into a single
  // "2 resolved" cluster card.
  makeAnnotation({
    sel: "draw up to five cards",
    status: "resolved",
    createdMin: 140,
    comments: [
      { author: "user", text: "Is it draw-up-to or draw-exactly? The pitch says five.", kind: "question", min: 140 },
      { author: "agent", text: "Draw up to five — clarified the wording.", min: 130 },
    ],
  }),
  makeAnnotation({
    sel: "moves your clam token along it",
    status: "resolved",
    createdMin: 100,
    comments: [{ author: "user", text: "Love the clam token.", min: 100 }],
  }),
  // A selection made across a soft-wrapped list line, with the trailing
  // newline the DOM capture picks up at a line end: it never byte-matches the
  // raw slice OR the rendered text, and the server marked it stale — the
  // whitespace-normalized fallback must still place the mark (this is the
  // exact shape of the " do not\nlove it.\n" bug).
  makeAnnotation({
    sel: "whoever owns\nthe most stalls wins,\n",
    startOffset: rawDoc.indexOf("whoever owns"),
    endOffset: rawDoc.indexOf("wins,") + "wins,".length,
    stale: true,
    createdMin: 18,
    comments: [{ author: "user", text: "Strongly agree with stalls over the race.", min: 18 }],
  }),
  // A long back-and-forth: inactive cards must collapse the middle into
  // "⋯ N more" and clamp each comment to a few lines.
  makeAnnotation({
    sel: "refresh the tide pool if it is empty",
    createdMin: 90,
    comments: [
      {
        author: "user",
        text: "Refilling only when empty means one hoarder can starve the table for several rounds in a row, which feels bad for everyone else and slows the game down a lot in playtests we ran last week.",
        min: 90,
      },
      { author: "agent", text: "Playtest data agrees — three-round droughts happened twice.", min: 80 },
      { author: "user", text: "What about a partial trickle each round instead?", min: 70 },
      { author: "agent", text: "Trickle of 2 shells per round tested well. Updated the draft.", min: 60 },
    ],
  }),
  // Text that was deleted from the document entirely: no highlight can be
  // placed, but the card must stay anchored near where the text was
  // (the block containing its startOffset) instead of getting lost.
  makeAnnotation({
    sel: "a sentence that was deleted from the doc",
    stale: true,
    createdMin: 200,
    comments: [{ author: "user", text: "Is this still true after the rewrite?", min: 200 }],
  }),
];

const state = () => ({
  ok: true,
  fileKey: "mock:/demo.md",
  displayPath: "annotate-demo.md",
  absolutePath: "/demo.md",
  rawMarkdown: rawDoc.replace(/\r?\n/g, "\r\n"),
  annotations: JSON.parse(JSON.stringify(annotations)),
  links: [{ threadId: "thr_demo", title: "Demo thread" }],
});

const callLog: Array<{ method: string; args: any }> = [];

const rpc = {
  async call(method: string, args: any): Promise<any> {
    callLog.push({ method, args });
    // Simulated server latency, settable from the test script — how the
    // optimistic-create path gets exercised.
    const delay = (window as any).__mock?.delayMs ?? 0;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    switch (method) {
      case "reviewAnnotations":
        return { ok: true, sent: true };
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
  delayMs: 0,
  broadcast() {
    for (const cb of realtimeSubs) cb({ fileKey: "mock:/demo.md" });
  },
  setWorking(id: string, working: boolean) {
    const a = annotations.find((x) => x.id === id);
    if (a) a.working = working;
  },
};
