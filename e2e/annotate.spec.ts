import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

/**
 * The review flow: open a markdown file in the Annotate viewer, select text,
 * comment on it, watch the annotation appear (highlight + sidebar thread),
 * then close the loop through the `bb annotate` CLI (hermetic — no real agent
 * turn needed) and assert the reply + resolved state show up in the UI.
 */

const FIXTURE = `# Annotate e2e fixture

This paragraph contains the text that the test will select and comment on.

## A second section

Unrelated prose so the fixture has more than one block.
`;

const SCRATCH = "e2e-scratch.md";

function bbContext() {
  const out = execSync("bb status --json", { encoding: "utf8" });
  const parsed = JSON.parse(out);
  const thread = parsed.thread as { id: string; title?: string };
  if (!thread?.id) throw new Error("Run e2e tests from inside a bb thread environment");
  return { threadId: thread.id };
}

test.beforeAll(() => {
  if (!process.env.BB_APP_URL) {
    throw new Error(
      "Set BB_APP_URL to your bb app origin (e.g. BB_APP_URL=http://localhost:38886).",
    );
  }
  writeFileSync(SCRATCH, FIXTURE);
});

test.afterAll(() => {
  try {
    // Leave the scratch file in the repo so the annotation stays visible.
  } catch {
    // ignore
  }
});

test("comment on markdown text and see the agent's reply", async ({ page }) => {
  const { threadId } = bbContext();

  // --- Open the thread, then the file through the Annotate viewer ---
  // The app shell's exact controls vary by version; the two selectors below
  // cover the common paths. Use `npx playwright test --ui` to inspect and
  // adjust if the shell changed.
  await page.goto("/");
  const threadRow = page.locator(`[data-sidebar-thread-id="${threadId}"]`).first();
  if (await threadRow.count()) {
    await threadRow.click();
  } else {
    // Fallback: open the thread by URL directly.
    await page.goto(`/threads/${threadId}`);
  }

  // Open the scratch file with the Annotate opener. Two common entry points:
  // the file picker, or typing the path in the picker's input.
  await page.keyboard.press("Control+o").catch(() => {});
  const fileInput = page.getByPlaceholder(/file|path/i).first();
  await fileInput.fill(SCRATCH).catch(() => {});
  await fileInput.press("Enter").catch(() => {});

  // If the "Open with" menu appears, choose Annotate.
  const openWith = page.getByRole("menuitem", { name: /annotate/i }).first();
  if (await openWith.count()) await openWith.click();

  // --- The Annotate panel: select text and comment ---
  const doc = page.locator(".md-doc").first();
  await expect(doc).toBeVisible({ timeout: 15_000 });

  const target = doc.getByText("This paragraph contains the text that the test will select");
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (!box) throw new Error("target text not visible");

  // Drag a selection across the sentence.
  await page.mouse.move(box.x + 4, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();

  // The selection popover appears; type a comment and submit.
  const popover = page.locator(".annotation-popover").first();
  await expect(popover).toBeVisible({ timeout: 5_000 });
  await popover.locator("textarea").fill("E2E: please rephrase this for clarity.");
  await popover.getByRole("button", { name: "Comment" }).click();

  // The annotation shows up: a highlight mark in the doc + a sidebar thread.
  const mark = page.locator("mark.annotation-highlight").first();
  await expect(mark).toBeVisible({ timeout: 10_000 });
  await expect(mark).toContainText("This paragraph contains the text");

  const thread = page.locator(".comment-thread").first();
  await expect(thread).toBeVisible();
  await expect(thread).toContainText("E2E: please rephrase this for clarity.");
  await expect(thread.locator(".pending-dot")).toBeVisible();

  // --- Close the loop through the CLI (hermetic agent reply) ---
  const statusOut = execSync(`bb annotate status --thread ${threadId}`, { encoding: "utf8" });
  const annotationId = statusOut.match(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
  )?.[0];
  if (!annotationId) throw new Error("Could not find the created annotation via `bb annotate status`");

  execSync(
    `bb annotate reply ${annotationId} "E2E reply: rephrased — done." --resolve --thread ${threadId}`,
    { encoding: "utf8" },
  );

  // The sidebar picks up the reply over realtime and shows it as resolved.
  // (An active thread stays expanded; an inactive one collapses to the
  // one-line summary — expand it to see the reply.)
  const resolved = page.locator(".comment-thread.resolved").first();
  await expect(resolved).toBeVisible({ timeout: 10_000 });
  if (await resolved.locator(".claude-comment").count() === 0) await resolved.click();
  await expect(page.locator(".comment-thread .claude-comment").first()).toContainText(
    "E2E reply: rephrased — done.",
    { timeout: 10_000 },
  );
  await expect(page.locator("mark.annotation-highlight.resolved").first()).toBeVisible();

  // The queue is empty again.
  const statusOut2 = execSync(`bb annotate status --thread ${threadId}`, { encoding: "utf8" });
  expect(statusOut2).toContain("No pending annotations.");
});
