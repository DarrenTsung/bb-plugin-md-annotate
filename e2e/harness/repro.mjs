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

// 0. Lists keep their markers despite the host's Tailwind-style reset
// (the harness page sets `ul, ol { list-style: none }` like the bb host).
{
  const styles = await page.evaluate(() => ({
    ul: getComputedStyle(document.querySelector(".md-doc ul li")).listStyleType,
    ol: getComputedStyle(document.querySelector(".md-doc ol li")).listStyleType,
    pad: getComputedStyle(document.querySelector(".md-doc ul")).paddingLeft,
  }));
  const ok = styles.ul === "disc" && styles.ol === "decimal" && parseFloat(styles.pad) > 0;
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"} list markers survive host reset (ul=${styles.ul} ol=${styles.ol} pad=${styles.pad})`);
}

// 1. Plain click on a highlight.
await marks.first().click();
await report("after click on mark");
console.log("active sidebar threads:", await page.locator(".comment-thread.active").count());

// Helper: assert focused mode — column shows ONLY the clicked thread,
// starting at the top of the visible column.
async function checkFocused(label, markLocator) {
  const clickedId = await markLocator.getAttribute("data-annotation-id");
  const focused = await page.locator(".annotation-sidebar.focused").count();
  const threads = await page.locator(".annotation-sidebar .comment-thread").count();
  const threadId = await page
    .locator(".annotation-sidebar [data-thread-id]")
    .first()
    .getAttribute("data-thread-id");
  const markActive = await page
    .locator(`mark.annotation-highlight.active[data-annotation-id="${clickedId}"]`)
    .count();
  const sidebarTop = (await page.locator(".annotation-sidebar").boundingBox())?.y ?? -999;
  const cardTop = (await page.locator(".annotation-sidebar-float").boundingBox())?.y ?? -999;
  const atTop = cardTop - sidebarTop >= 0 && cardTop - sidebarTop < 60;
  const ok = focused === 1 && threads === 1 && threadId === clickedId && markActive === 1 && atTop;
  if (!ok) failed = true;
  console.log(
    `${ok ? "PASS" : "FAIL"} ${label}: focused=${focused} threads=${threads} match=${threadId === clickedId} markActive=${markActive} cardOffset=${Math.round(cardTop - sidebarTop)}`,
  );
}

// 1b. Focused mode for an open highlight.
await checkFocused("focused column on open mark", marks.first());

// 1b''. Back button returns to the full list.
{
  await page.locator(".sidebar-back").click();
  await page.waitForTimeout(200);
  const threads = await page.locator(".annotation-sidebar .comment-thread").count();
  const ok = threads === 3 && (await page.locator(".annotation-sidebar.focused").count()) === 0;
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"} back to list shows all threads (${threads})`);
}

// 1c. Focused mode for a RESOLVED highlight: turns blue + expands.
{
  const resolvedMark = page.locator("mark.annotation-highlight.resolved").first();
  await resolvedMark.click();
  await page.waitForTimeout(300);
  await checkFocused("focused column on resolved mark", resolvedMark);
  const expanded = await page
    .locator(".annotation-sidebar .comment-thread.active.resolved:not(.collapsed)")
    .count();
  const bg = await resolvedMark.evaluate((el) => getComputedStyle(el).backgroundColor);
  if (expanded !== 1) failed = true;
  console.log(`${expanded === 1 ? "PASS" : "FAIL"} resolved thread expanded (bg ${bg})`);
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
{
  const focused = await page.evaluate(
    () => document.activeElement?.classList?.contains("annotation-textarea") ?? false,
  );
  if (!focused) failed = true;
  console.log(`${focused ? "PASS" : "FAIL"} popover textarea auto-focused`);
}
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

// 10. Host-scrolled panel: the whole panel is taller than the window and the
// window scrolls it (the column's top goes off-screen above). Clicking a
// highlight must open the thread at the top of the *current view*.
{
  await page.locator(".md-doc h1").click(); // deactivate anything active
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const root = document.getElementById("root");
    root.style.height = "1800px";
    document.body.style.overflow = "visible";
    const style = document.createElement("style");
    style.textContent = ".annotate-scroll { overflow: visible !important; }";
    document.head.appendChild(style);
  });
  await page.evaluate(() => window.scrollTo(0, 350));
  await page.waitForTimeout(200);
  const mark = page.locator("mark.annotation-highlight").nth(1);
  await mark.scrollIntoViewIfNeeded();
  await mark.click();
  await page.waitForTimeout(300);
  const { offsetInView, scrollY } = await page.evaluate(() => ({
    // Viewport-relative top of the card: 0 means the top of the current view.
    offsetInView: document.querySelector(".annotation-sidebar-float")?.getBoundingClientRect().top ?? -999,
    scrollY: window.scrollY,
  }));
  const ok = scrollY > 0 && offsetInView >= -4 && offsetInView < 80;
  if (!ok) failed = true;
  console.log(
    `${ok ? "PASS" : "FAIL"} host-scrolled panel: card at view top (scrollY=${Math.round(scrollY)}, offsetInView=${Math.round(offsetInView)})`,
  );
}

// 11. Host-scrolled panel + activation that itself scrolls: clicking a thread
// in the sidebar list smooth-scrolls the window to its highlight
// (flashHighlight). The focused card must be placed against the *post-scroll*
// view, not where the view was when the click landed.
{
  await page.locator(".sidebar-back").click(); // back to list mode
  await page.waitForTimeout(200);
  // The demo doc fits in one viewport, so push the highlights below the fold
  // to force the activation scroll.
  await page.evaluate(() => {
    const spacer = document.createElement("div");
    spacer.style.height = "1200px";
    document.querySelector(".md-doc").prepend(spacer);
  });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(200);
  // Activate a thread from the list; its highlight is now ~1.5 viewports down.
  await page.locator('.annotation-sidebar [data-thread-id="ann-1"]').click();
  // The destination is computed up front, so the card must already sit at its
  // final document position while the smooth scroll is still running.
  await page.waitForTimeout(100);
  const early = await page.evaluate(() => ({
    cardDocTop:
      (document.querySelector(".annotation-sidebar-float")?.getBoundingClientRect().top ?? -9999) +
      window.scrollY,
    scrollY: window.scrollY,
  }));
  // Let the smooth scroll finish.
  await page.waitForTimeout(1300);
  const { offsetInView, scrollY } = await page.evaluate(() => ({
    offsetInView: document.querySelector(".annotation-sidebar-float")?.getBoundingClientRect().top ?? -999,
    scrollY: window.scrollY,
  }));
  const ok = scrollY > 0 && offsetInView >= -4 && offsetInView < 80;
  if (!ok) failed = true;
  console.log(
    `${ok ? "PASS" : "FAIL"} focused card placed after activation scroll (scrollY=${Math.round(scrollY)}, offsetInView=${Math.round(offsetInView)})`,
  );
  // Early placement: mid-scroll, the card's document position already matched
  // the final destination (final view top = final scrollY).
  const earlyOk = early.scrollY < scrollY && Math.abs(early.cardDocTop - scrollY) < 80;
  if (!earlyOk) failed = true;
  console.log(
    `${earlyOk ? "PASS" : "FAIL"} card at destination before scroll settles (earlyCardDocTop=${Math.round(early.cardDocTop)}, finalScrollY=${Math.round(scrollY)}, earlyScrollY=${Math.round(early.scrollY)})`,
  );
}

await page.screenshot({ path: fileURLToPath(new URL("./repro-final.png", import.meta.url)), fullPage: false });
await browser.close();
server.close();
if (failed) {
  console.error("highlight persistence FAILED");
  process.exit(1);
}
console.log("all highlight persistence checks passed");
