import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, extname } from "node:path";

const distDir = fileURLToPath(new URL("./dist", import.meta.url));
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const server = createServer(async (req, res) => {
  const p = join(distDir, req.url === "/" ? "index.html" : req.url.split("?")[0]);
  try {
    const body = await readFile(p);
    res.writeHead(200, { "content-type": mime[extname(p)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
page.on("console", (m) => {
  if (m.type() === "error") console.log("[console.error]", m.text());
});
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
await page.goto(url);

const markCount = () => page.locator("mark.annotation-highlight").count();
const marks = page.locator("mark.annotation-highlight");
await marks.first().waitFor({ timeout: 5000 });
const initial = await markCount();
console.log("initial marks:", initial);

let failed = false;
async function report(label) {
  await page.waitForTimeout(400);
  const n = await markCount();
  const ok = n === initial;
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}: ${n}/${initial} marks`);
}

// 1. Plain click on a highlight.
await marks.first().click();
await report("after click on mark");
console.log("active sidebar threads:", await page.locator(".comment-thread.active").count());

// 1b. The clicked highlight recolors (active class) and its thread is pinned
// to the top of the sidebar.
{
  const activeMarks = await page.locator("mark.annotation-highlight.active").count();
  const clickedId = await marks.first().getAttribute("data-annotation-id");
  const topThreadId = await page
    .locator(".annotation-sidebar [data-thread-id]")
    .first()
    .getAttribute("data-thread-id");
  const ok = activeMarks > 0 && topThreadId === clickedId;
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"} active mark recolored + thread pinned to top`);
}

// 1c. Same for a RESOLVED highlight: it turns blue (active) and its thread
// jumps out of the Resolved section to the top.
{
  const resolvedMark = page.locator("mark.annotation-highlight.resolved").first();
  await resolvedMark.click();
  await page.waitForTimeout(300);
  const resolvedId = await resolvedMark.getAttribute("data-annotation-id");
  const isActive = await page
    .locator(`mark.annotation-highlight.resolved.active[data-annotation-id="${resolvedId}"]`)
    .count();
  const topThreadId = await page
    .locator(".annotation-sidebar [data-thread-id]")
    .first()
    .getAttribute("data-thread-id");
  const bg = await resolvedMark.evaluate((el) => getComputedStyle(el).backgroundColor);
  const expanded = await page.locator(".comment-thread.active.resolved:not(.collapsed)").count();
  const ok = isActive === 1 && topThreadId === resolvedId && expanded === 1;
  if (!ok) failed = true;
  console.log(
    `${ok ? "PASS" : "FAIL"} resolved mark active (bg ${bg}) + thread pinned & expanded`,
  );
  // Deactivate again for the following scenarios.
  await page.locator(".md-doc h1").click();
  await page.waitForTimeout(200);
}

// 2. Click the same mark again (toggles activeId off and on).
if ((await markCount()) > 0) {
  await marks.first().click();
  await report("after second click");
}

// 3. Click on plain text (deactivates), then the mark again.
await page.locator(".md-doc p").first().click({ position: { x: 5, y: 5 } });
await report("after click on plain text");
if ((await markCount()) > 0) {
  await marks.first().click();
  await report("after re-click on mark");
}

// 4. Simulated poll/focus reload.
await page.evaluate(() => window.dispatchEvent(new Event("focus")));
await report("after focus reload");

// 5. Realtime broadcast reload.
await page.evaluate(() => window.__mock.broadcast());
await report("after realtime reload");

// 6. Drag a selection (pending highlight + popover), then dismiss it.
const para = page.locator(".md-doc p").nth(1);
const box = await para.boundingBox();
await page.mouse.move(box.x + 10, box.y + 8);
await page.mouse.down();
await page.mouse.move(box.x + 160, box.y + 8, { steps: 6 });
await page.mouse.up();
await page.waitForTimeout(400);
console.log("popover visible:", await page.locator(".annotation-popover").isVisible().catch(() => false));
console.log("marks with pending:", await markCount(), "+pending:", await page.locator("mark.pending-highlight").count());
// Dismiss by clicking outside the doc+popover (the sidebar header).
await page.locator(".annotation-sidebar-title").click();
await report("after dismissing selection");

// 7. Click a highlight right after a reload lands (race the reapply).
await page.evaluate(() => window.__mock.broadcast());
await marks.first().click({ timeout: 3000 }).catch((e) => console.log("click failed:", e.message.split("\n")[0]));
await report("after click racing reload");

// 8. Rapid repeated clicks on a mark.
for (let i = 0; i < 5; i++) {
  const n = await markCount();
  if (n === 0) break;
  await marks.first().click({ timeout: 2000 }).catch((e) => console.log("rapid click failed:", e.message.split("\n")[0]));
  await page.waitForTimeout(120);
}
await report("after rapid clicks");

// 9. Click a mark while text is selected (selection active), popover open.
const box2 = await para.boundingBox();
await page.mouse.move(box2.x + 10, box2.y + 8);
await page.mouse.down();
await page.mouse.move(box2.x + 120, box2.y + 8, { steps: 6 });
await page.mouse.up();
await page.waitForTimeout(300);
if ((await markCount()) > 0) {
  await marks.first().click({ timeout: 2000 }).catch((e) => console.log("click w/ selection failed:", e.message.split("\n")[0]));
}
await report("after click while selection open");

await page.screenshot({ path: fileURLToPath(new URL("./repro-final.png", import.meta.url)), fullPage: false });
await browser.close();
server.close();
if (failed) {
  console.error("highlight persistence FAILED");
  process.exit(1);
}
console.log("all highlight persistence checks passed");
