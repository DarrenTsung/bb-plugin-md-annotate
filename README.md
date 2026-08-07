# bb-plugin-md-annotate

Google Docs-style inline annotations for markdown files, queued to a bb agent
that answers them **one at a time**. A port of
[md-annotate](https://github.com/DarrenTsung/md-annotate) from standalone
daemon + iTerm AppleScript to a bb plugin.

## Video
https://github.com/user-attachments/assets/3ecbc45a-75e2-4702-99e8-740c53be1ec9

## Screenshot
<img width="1069" height="546" alt="Screenshot 2026-08-07 at 10 44 03 AM" src="https://github.com/user-attachments/assets/6fa04473-3d81-4d1f-a644-bb4bb12b8ea9" />

## What it does

Comment on a markdown file the way you would a Google Doc: select text,
leave a comment, and browse the threads as floating cards in the margin —
while the agent works on your comments and edits the file under you.

The agent answers each comment **one at a time**: new comments queue to the
file's linked bb thread, the agent takes the oldest, and its reply (and what
it changed in the file) lands back in the margin card in real time.

## Installing

Install it as a bb plugin straight from this repo (bb builds the frontend at
install time — no prebuilt artifacts needed):

```sh
bb plugin install git:https://github.com/DarrenTsung/bb-plugin-md-annotate@main
bb plugin list        # md-annotate should show "running"
```

`@main` tracks compatible updates (`bb plugin outdated` / `bb plugin update`);
install a tag instead if you want to pin.

Once installed, open any markdown file and pick **Annotate** from the file's
"Open with" menu (Settings → File openers to make it the default). Files open
in the right panel from a thread automatically route comments to that thread.

For hacking on it, install a local checkout instead. `bb plugin install`
resolves local paths on the **bb server's** machine (path installs register
the directory in place), so the folder must live where your bb server runs:

```sh
# on the machine running bb
mv bb-plugin-md-annotate ~/bb-plugins/
bb plugin install ~/bb-plugins/bb-plugin-md-annotate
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

## Notes

- Annotations live in the plugin's SQLite DB (keyed by file path), not in
  the file — the workspace stays clean, but annotations don't travel with a
  file if it moves.
- Workspace and host files are annotatable; thread-storage files aren't yet.
