# bb-plugin-md-annotate

Google Docs-style inline annotations for markdown files, queued to a bb agent
that answers them **one at a time**. A port of
[md-annotate](https://github.com/DarrenTsung/md-annotate) from "standalone
daemon + iTerm AppleScript" to a bb plugin (SQLite store + native agent tools + a bb thread as the agent).

## What it does

- **Review a markdown file in place.** The plugin registers a `fileOpener`
  for `.md`/`.mdx`: open any markdown file and you get a rendered document
  with inline highlight marks and **floating comment cards in the margin**,
  Google-Docs style — each card sits level with its highlight, and cards
  push each other apart instead of overlapping.
- **Comment on selected text.** Select text in the document → a popover adds
  a **Comment**; the agent may edit the document to address it and says what
  it changed in the reply. Comments appear **optimistically** — the highlight
  and card land the moment you submit, before the server answers.
- **Highlights and cards echo each other.** Hovering a highlight lights up
  its card; hovering a card lights up its highlight; clicking either focuses
  the thread (every other card steps aside). Resolved threads collapse to a
  one-line summary with a barely-there highlight, and a red
  **Delete N Resolved** header button clears them all (with confirmation).
- **Search.** The header search filters cards by quote and comment text as
  you type, scrolls the document to the top match, opens that thread, and
  highlights the query inside the cards.
- **A queue the agent answers one at a time.** Each file is linked to a bb
  thread ("send to:" in the panel header). New comments are pushed to that
  thread as messages; the agent works the queue through the `annotations_*`
  tools. The same discipline as md-annotate:
  - `annotations_next` takes the oldest pending annotation and marks it
    in-progress. It refuses to advance while one is in progress, and
    re-shows an in-progress annotation if you added a follow-up.
  - `annotations_reply` posts the agent's answer back into the annotation
    (visible in the panel immediately) and can resolve it in the same call.
  - `annotations_resolve` closes an annotation — but only after the agent has
    replied.
  - Replies are blocked when you add a comment after the agent last read the
    annotation (it would answer stale context).
- **Re-anchoring.** If the document changes (the agent edits it, or you do),
  annotations re-anchor by matching the selected text with surrounding
  context, and go "stale" (dimmed, struck through) when the text is gone.
  Matching is tolerant of what rendering does to text — soft-wrapped lines,
  emphasis markers consumed by italics/bold, and typographer curly quotes all
  still match their raw source.

## Layout

| Surface | What it is |
|---|---|
| `server.ts` | Factory: SQLite migration, rpc contract + handlers, agent tools, `bb annotate` CLI, thread push, realtime broadcast. |
| `src/store.ts` | `AnnotationStore` — annotations/comments/file-links tables, CRUD, re-anchoring, queue queries (ported from md-annotate's `AnnotationService`). |
| `src/queue.ts` | The queue engine (`next`/`reply`/`resolve`/`show`/`status`/`start`/`end`), shared by the tools and the CLI. |
| `src/resolve.ts` | `{path, source}` → stable `hostId:absPath` fileKey; reads go through `bb.sdk.files` (never `node:fs`). |
| `src/format.ts` | Agent-facing annotation bodies + instructions (ported from md-annotate's CLI output). |
| `src/client/` | The fileOpener UI: markdown-it renderer with source-offset attributes, selection→offset mapping, highlight injection, floating margin cards with collision layout, header search, popover. Ported from md-annotate's client. |
| `src/textNormalize.ts` | Whitespace and loose (markers/curly-quotes) normalization with offset maps back to raw source — shared by selection, rendering, and re-anchoring so all three match the same way. |
| `skills/annotate/` | Skill teaching agents the queue workflow. |
| `tests/` | Unit tests for the one-at-a-time discipline, unread-comment blocking, and re-anchoring. |
| `e2e/harness/` | A mock-SDK build of the panel driven by Playwright (`npm run test:highlights`) — 50+ checks over layout, hover echo, search, optimistic creation, and highlight persistence. |

## The agent loop

1. You open a `.md` file in a thread and select text → **Comment**. It becomes
   a highlight (yellow mark in the text) and a floating card in the margin,
   immediately — the server catches up behind the optimistic UI.
2. The file's linked thread is **pinged** with the new comment, so the agent
   picks it up (the `autoSend` setting controls this; off means comments just
   wait in the queue until you ask).
3. The agent calls `annotations_next` — it takes the oldest pending comment
   and marks it in-progress (pulses in the UI). It refuses to advance until
   that one is replied or resolved, so each comment gets focused attention.
4. The full reply lands back in that comment thread's margin card in real
   time. The agent may edit the file to address the comment and says what it
   changed in the reply. Resolve it (or let the agent), and the card collapses
   to a one-line summary.

## CLI

`bb annotate` mirrors the tools for scripts and shells (run from a thread
context, or pass `--thread <threadId>`):

```
bb annotate next
bb annotate status
bb annotate show <id>
bb annotate reply <id> "text" [--resolve]
bb annotate resolve <id>
bb annotate start <id> | end <id>
```

## Development

```sh
npm install
npm run typecheck        # tsc --noEmit
npm test                 # vitest run (queue discipline + re-anchoring)
npm run test:highlights  # Playwright harness: layout, hover, search, optimistic UI
npm run build            # bb plugin build . → dist/
bb plugin dev            # watch + reload loop (run where the bb server can see the dir)
```

## Installing

Straight from this repo (bb builds the frontend at install time — no
prebuilt artifacts needed):

```sh
bb plugin install git:https://github.com/DarrenTsung/bb-plugin-md-annotate@main
bb plugin list        # md-annotate should show "running"
```

`@main` tracks compatible updates (`bb plugin outdated` / `bb plugin update`);
install a tag instead if you want to pin.

For hacking on it, install a local checkout instead. `bb plugin install`
resolves local paths on the **bb server's** machine (path installs register
the directory in place), so the folder must live where your bb server runs:

```sh
# on the machine running bb
mv bb-plugin-md-annotate ~/bb-plugins/
bb plugin install ~/bb-plugins/bb-plugin-md-annotate
```

Once installed, open any markdown file and pick **Annotate** from the file's
"Open with" menu (Settings → File openers to make it the default). Files open
in the right panel from a thread automatically route comments to that thread.

## Notes / scope vs. the original

- **Storage**: md-annotate used sidecar `<file>.annotations.json` files; this
  port stores annotations in the plugin's SQLite DB keyed by
  `hostId:absPath`, so the workspace stays clean. The trade-off: annotations
  don't travel with the file if it moves.
- **Agent transport**: iTerm AppleScript became `bb.sdk.threads.send` +
  native tools; the per-session `$ITERM_SESSION_ID` routing became file→thread
  links.
- **Not ported**: Mermaid-diagram label targeting, embedded-HTML widget
  annotations, `<!-- @actions: -->` buttons, syntax highlighting, version
  history/diff overlay. The pieces that are ported (offsets, highlight
  injection, re-anchoring, queue semantics) are kept close to the original so
  upstream fixes flow through.
- Thread-storage files are not annotatable yet (workspace + host files are).
