# bb-plugin-md-annotate

Google Docs-style inline annotations for markdown files, queued to a bb agent
that answers them **one at a time**. A port of
[md-annotate](https://github.com/DarrenTsung/md-annotate) from "standalone
daemon + iTerm AppleScript" to a bb plugin (SQLite store + native agent tools
+ a bb thread as the agent).

## What it does

- **Review a markdown file in place.** The plugin registers a `fileOpener`
  for `.md`/`.mdx`: open any markdown file and you get a rendered document
  with inline highlight marks, plus a comment sidebar.
- **Comment on selected text.** Select text in the document → a popover adds
  a **Comment**; the agent may edit the document to address it and says what
  it changed in the reply. The document shows only the yellow highlight;
  clicking it opens the comment thread in the sidebar.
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

## Layout

| Surface | What it is |
|---|---|
| `server.ts` | Factory: SQLite migration, rpc contract + handlers, agent tools, `bb annotate` CLI, thread push, realtime broadcast. |
| `src/store.ts` | `AnnotationStore` — annotations/comments/file-links tables, CRUD, re-anchoring, queue queries (ported from md-annotate's `AnnotationService`). |
| `src/queue.ts` | The queue engine (`next`/`reply`/`resolve`/`show`/`status`/`start`/`end`), shared by the tools and the CLI. |
| `src/resolve.ts` | `{path, source}` → stable `hostId:absPath` fileKey; reads go through `bb.sdk.files` (never `node:fs`). |
| `src/format.ts` | Agent-facing annotation bodies + instructions (ported from md-annotate's CLI output). |
| `src/client/` | The fileOpener UI: markdown-it renderer with source-offset attributes, selection→offset mapping, highlight injection, comment sidebar, popover. Ported from md-annotate's client. |
| `skills/annotate/` | Skill teaching agents the queue workflow. |
| `tests/queue.test.ts` | Unit tests for the one-at-a-time discipline, unread-comment blocking, and re-anchoring. |

## The agent loop

1. You open a `.md` file in a thread and select text → **Comment**. It becomes
   a highlight (yellow mark in the text) and a comment thread in the
   panel sidebar.
2. The file's linked thread is **pinged** with the new comment, so the agent
   picks it up (the `autoSend` setting controls this; off means comments just
   wait in the queue until you ask).
3. The agent calls `annotations_next` — it takes the oldest pending comment
   and marks it in-progress (pulses in the UI). It refuses to advance until
   that one is replied or resolved, so each comment gets focused attention.
4. The full reply lands back in that comment thread — visible in the inline
   card and the sidebar — in real time. The agent may edit the file to
   address the comment and says what it changed in the reply.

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
npm run typecheck     # tsc --noEmit
npm test              # vitest run (queue discipline + re-anchoring)
npm run build         # bb plugin build . → dist/
bb plugin dev         # watch + reload loop (run where the bb server can see the dir)
```

## Installing

`bb plugin install` resolves local paths on the **bb server's** machine (path
installs register the directory in place), so the folder must live where your
bb server runs — typically your machine's home, e.g.:

```sh
# on the machine running bb
mv bb-plugin-md-annotate ~/bb-plugins/
bb plugin install ~/bb-plugins/bb-plugin-md-annotate
bb plugin list        # md-annotate should show "running"
```

or ship it like any plugin: push to a git repo and
`bb plugin install git:<url>@<ref>`, or publish to npm and
`bb plugin install npm:bb-plugin-md-annotate`.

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
