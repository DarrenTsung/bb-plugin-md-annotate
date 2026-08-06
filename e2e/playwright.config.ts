import { defineConfig } from "@playwright/test";

/**
 * MD Annotate e2e tests.
 *
 * These run against a REAL running bb app — they do not start a server. The
 * bb server + app must be running with the plugin installed, and Playwright
 * must be able to reach the app and act as a logged-in user.
 *
 *   BB_APP_URL    required — the bb app origin to test, e.g.
 *                 http://localhost:38886 or https://dtsung.getbb.app
 *   STORAGE_STATE optional — a Playwright storage-state file with your
 *                 logged-in session (see e2e/README.md for how to create it).
 *
 * The specs assume the test is run from inside a bb thread's environment
 * (so `bb status --json` knows the project/thread/worktree): the spec writes
 * a scratch markdown file into the current directory, opens it in the app's
 * Annotate viewer, comments on it, and closes the loop hermetically through
 * the `bb annotate` CLI instead of waiting on a real agent turn.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 2 : 0,
  use: {
    baseURL: process.env.BB_APP_URL,
    ...(process.env.STORAGE_STATE
      ? { storageState: process.env.STORAGE_STATE }
      : {}),
    viewport: { width: 1440, height: 900 },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  reporter: [["list"]],
});
