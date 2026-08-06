# MD Annotate e2e tests (Playwright)

These specs drive a **real running bb app** through a real browser. The bb
server + app must be running with the plugin installed, and the tests must run
where they can reach the app as a logged-in user.

## Why they run on the machine running bb

The plugin lives inside the bb server, and its UI is part of the bb app. The
app is served by the server and is **owner-session-gated** when reached
remotely, so the most reliable place to run the browser tests is the machine
that runs bb itself (usually your Mac), where the app is on localhost and your
session is already valid.

You can still *develop and install* from anywhere — the plugin's backend
(queue logic, CLI) is exercised from any machine with `bb` via
`bb annotate … --thread <id>`.

## Setup (one-time, on the machine running bb)

```sh
cd bb-plugin-md-annotate
npm i -D @playwright/test
npx playwright install chromium
```

Find your bb app URL (the origin the app is served from locally — check how
you normally open bb; e.g. `http://localhost:38886` or your
`https://<handle>.getbb.app`). Then either:

- **Run headed once and log in**: `BB_APP_URL=<url> npx playwright test --ui`
  — in the inspector, log in to bb if asked. To persist the session for
  headless runs, generate a storage state:
  ```sh
  npx playwright codegen <url>   # log in, then copy the storage state
  # or capture it in a throwaway spec:
  #   await page.context().storageState({ path: "e2e/auth.json" });
  ```
  Then run with `STORAGE_STATE=e2e/auth.json`.

## Running

```sh
# from inside a bb thread's environment (so `bb status` has context)
BB_APP_URL=http://localhost:38886 npx playwright test
BB_APP_URL=http://localhost:38886 npx playwright test --ui   # inspect + iterate
```

The spec:

1. writes a scratch `e2e-scratch.md` into the current directory,
2. opens it in the Annotate viewer,
3. drags a selection and comments on it,
4. asserts the highlight + sidebar thread appear,
5. closes the loop hermetically via `bb annotate reply … --resolve` (no real
   agent turn — deterministic), and
6. asserts the reply + resolved state show up in the UI over realtime.

The app-shell navigation steps (opening the thread, opening the file via the
picker) use best-effort selectors — bb's shell changes between versions. If a
step fails, open `--ui`, find the current control, and adjust the selectors in
`e2e/annotate.spec.ts` (the Annotate panel's own classes — `.md-doc`,
`.annotation-popover`, `.annotation-thread`, `mark.annotation-highlight` —
are stable; they're the plugin's DOM).

## Testing the real agent loop

The spec stubs the agent with the CLI for speed. To test the real loop, after
step 4 manually send a message to the thread asking the agent to work through
the annotations (or remove the CLI reply and let the pushed message trigger a
turn), then assert the reply lands in the panel.
