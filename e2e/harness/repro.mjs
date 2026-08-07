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

// Ids by content, so checks don't depend on uid ordering.
const ids = await page.evaluate(() => {
  const find = (frag) =>
    window.__mock.annotations.find((a) => a.selectedText.includes(frag))?.id;
  return {
    sabotage: find("Sabotage"),
    tideTurns: find("tide turns"),
    resolved: find("boardwalk is shared"),
    softWrap: find("most stalls"),
    longThread: find("refresh the tide pool"),
    lost: find("deleted from the doc"),
  };
});

let failed = false;
function check(ok, label, detail = "") {
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);
}
async function reportMarks(label) {
  await page.waitForTimeout(400);
  const n = await markCount();
  check(n === initial, `${label}: ${n}/${initial} marks`);
}

// Geometry of every placed (visible) card, in page coordinates. Focused mode
// hides the non-active cards via class (computed visibility), initial
// placement via inline style — check the computed style to catch both.
async function cardBoxes() {
  return page.$$eval(".comment-card", (els) =>
    els
      .filter((e) => {
        const cs = getComputedStyle(e);
        return cs.visibility !== "hidden" && cs.opacity !== "0";
      })
      .map((e) => {
        const r = e.getBoundingClientRect();
        return { id: e.dataset.threadId, top: r.top, bottom: r.bottom };
      }),
  );
}

async function checkNoOverlap(label) {
  const boxes = (await cardBoxes()).sort((a, b) => a.top - b.top);
  let ok = boxes.length > 0;
  for (let i = 1; i < boxes.length; i++) {
    if (boxes[i].top < boxes[i - 1].bottom - 1) ok = false;
  }
  check(ok, `${label}: ${boxes.length} cards, no overlaps`);
}

async function markTopOf(id) {
  return page.evaluate((annId) => {
    const m = document.querySelector(`mark.annotation-highlight[data-annotation-id="${annId}"]`);
    return m ? m.getBoundingClientRect().top : null;
  }, id);
}

async function checkAligned(label, id) {
  const markTop = await markTopOf(id);
  const box = (await cardBoxes()).find((b) => b.id === id);
  const ok = markTop !== null && box && Math.abs(box.top - markTop) < 8;
  check(ok, label, `markTop=${Math.round(markTop ?? -1)} cardTop=${Math.round(box?.top ?? -1)}`);
}

// 0. Lists keep their markers despite the host's Tailwind-style reset
// (the harness page sets `ul, ol { list-style: none }` like the bb host).
{
  const styles = await page.evaluate(() => ({
    ul: getComputedStyle(document.querySelector(".md-doc ul li")).listStyleType,
    ol: getComputedStyle(document.querySelector(".md-doc ol li")).listStyleType,
    pad: getComputedStyle(document.querySelector(".md-doc ul")).paddingLeft,
  }));
  check(
    styles.ul === "disc" && styles.ol === "decimal" && parseFloat(styles.pad) > 0,
    `list markers survive host reset`,
    `ul=${styles.ul} ol=${styles.ol} pad=${styles.pad}`,
  );
}

// 1. All cards floated: every annotation (including the lost-text one) has a
// visible card, none overlapping, each open card level with its highlight.
{
  await page.waitForTimeout(300);
  const boxes = await cardBoxes();
  check(boxes.length === 5, `five cards visible (resolved hidden as ghost)`, `got ${boxes.length}`);
  const ghostOpacity = await page
    .locator(`.comment-card[data-thread-id="${ids.resolved}"]`)
    .evaluate((el) => getComputedStyle(el).opacity);
  check(ghostOpacity === "0", "resolved card is a hidden ghost at rest", `opacity=${ghostOpacity}`);
  await checkNoOverlap("resting layout");
}

// 2. The soft-wrapped stale selection still gets a highlight mark
// (whitespace-normalized fallback) …
{
  const n = await page
    .locator(`mark.annotation-highlight[data-annotation-id="${ids.softWrap}"]`)
    .count();
  check(n >= 1, "soft-wrapped stale selection still highlighted");
}

// … and the lost-text annotation has NO mark but an anchored card.
{
  const n = await page
    .locator(`mark.annotation-highlight[data-annotation-id="${ids.lost}"]`)
    .count();
  const box = (await cardBoxes()).find((b) => b.id === ids.lost);
  // Anchored to the block containing its startOffset (~the pitch paragraph),
  // i.e. positioned in the upper part of the doc, not at 0 and not lost.
  check(n === 0 && box && box.top > 0, "lost-text card anchored without a mark", `top=${Math.round(box?.top ?? -1)}`);
}

// 3. Long thread collapses: first + last comment, "⋯ N more" between,
// comments clamped to 3 lines while inactive.
{
  const card = page.locator(`.comment-card[data-thread-id="${ids.longThread}"]`);
  const commentCount = await card.locator(".thread-comment").count();
  const gapText = await card.locator(".thread-gap").textContent();
  check(commentCount === 2 && /2 more/.test(gapText ?? ""), "inactive long thread shows first+last with gap", `comments=${commentCount} gap="${gapText?.trim()}"`);
  const clamp = await card
    .locator(".comment-text")
    .first()
    .evaluate((el) => getComputedStyle(el).webkitLineClamp);
  check(clamp === "3", "inactive comment text clamps to 3 lines", `clamp=${clamp}`);
}

// 3b. Hovering a highlight echoes onto its card: a resolved card un-dims,
// an open card gets the hovered lift; moving off clears both.
{
  const resolvedThread = page.locator(`.comment-card[data-thread-id="${ids.resolved}"] .comment-thread`);
  const restOpacity = parseFloat(await resolvedThread.evaluate((el) => getComputedStyle(el).opacity));
  await page.locator(`mark.annotation-highlight[data-annotation-id="${ids.resolved}"]`).first().hover();
  await page.waitForTimeout(250);
  const hoverOpacity = parseFloat(await resolvedThread.evaluate((el) => getComputedStyle(el).opacity));
  const wrapperOpacity = await page
    .locator(`.comment-card[data-thread-id="${ids.resolved}"]`)
    .evaluate((el) => getComputedStyle(el).opacity);
  check(
    restOpacity < 0.6 && hoverOpacity > 0.85 && wrapperOpacity === "1",
    "hovering resolved highlight reveals and un-dims its card",
    `rest=${restOpacity} hover=${hoverOpacity} wrapper=${wrapperOpacity}`,
  );
  await page.locator(".md-doc h1").hover();
  await page.waitForTimeout(600);
  const reGhosted = await page
    .locator(`.comment-card[data-thread-id="${ids.resolved}"]`)
    .evaluate((el) => getComputedStyle(el).opacity);
  check(reGhosted === "0", "resolved card hides again after the hover ends", `opacity=${reGhosted}`);
  await page.locator(`mark.annotation-highlight[data-annotation-id="${ids.sabotage}"]`).first().hover();
  await page.waitForTimeout(150);
  const openHovered = await page.locator(`.comment-card.hovered[data-thread-id="${ids.sabotage}"]`).count();
  check(openHovered === 1, "hovering open highlight lifts its card");
  await page.locator(".md-doc h1").hover();
  await page.waitForTimeout(150);
  const anyHovered = await page.locator(".comment-card.hovered").count();
  check(anyHovered === 0, "moving off the highlight clears the hover echo");

  // The mirror: hovering a card lights its highlight in the doc.
  await page.locator(`.comment-card[data-thread-id="${ids.sabotage}"]`).hover();
  await page.waitForTimeout(150);
  const markLit = await page
    .locator(`mark.annotation-highlight.hovered[data-annotation-id="${ids.sabotage}"]`)
    .count();
  check(markLit >= 1, "hovering a card lights its highlight");
  await page.locator(".md-doc h1").hover();
  await page.waitForTimeout(150);
  const anyLit = await page.locator("mark.annotation-highlight.hovered").count();
  check(anyLit === 0, "moving off the card clears the highlight echo");

  // Hovering the card and hovering the highlight style the card identically.
  const threadStyle = () =>
    page
      .locator(`.comment-card[data-thread-id="${ids.sabotage}"] .comment-thread`)
      .evaluate((el) => {
        const cs = getComputedStyle(el);
        return [cs.borderColor, cs.boxShadow, cs.backgroundColor, cs.opacity].join("|");
      });
  await page.locator(`mark.annotation-highlight[data-annotation-id="${ids.sabotage}"]`).first().hover();
  await page.waitForTimeout(400);
  const viaMark = await threadStyle();
  await page.locator(`.comment-card[data-thread-id="${ids.sabotage}"]`).hover();
  await page.waitForTimeout(400);
  const viaCard = await threadStyle();
  check(viaMark === viaCard, "card hover and highlight hover style the card the same", viaMark === viaCard ? "" : `mark=${viaMark} card=${viaCard}`);
  await page.locator(".md-doc h1").hover();
  await page.waitForTimeout(150);
}

// 4. Clicking a highlight activates its card, pinned level with the mark;
// focused mode hides every other card; marks all survive.
{
  await page.locator(`mark.annotation-highlight[data-annotation-id="${ids.tideTurns}"]`).first().click();
  await page.waitForTimeout(400);
  const active = await page.locator(`.comment-card[data-thread-id="${ids.tideTurns}"] .comment-thread.active`).count();
  check(active === 1, "clicked mark activates its card");
  await checkAligned("active card level with its highlight", ids.tideTurns);
  const visible = await cardBoxes();
  check(
    visible.length === 1 && visible[0].id === ids.tideTurns,
    "focused mode hides all other cards",
    `visible=${visible.length}`,
  );
  await reportMarks("after click on mark");
}

// 5. Activating the long thread expands it: all comments, no gap, reply form.
// (Deactivate first — focused mode makes the other cards unclickable.)
{
  await page.locator(".md-doc p").first().click({ position: { x: 5, y: 5 } });
  await page.waitForTimeout(400);
  const atRest = await cardBoxes();
  check(atRest.length === 5, "deactivating restores the open cards", `visible=${atRest.length}`);
  await page.locator(`.comment-card[data-thread-id="${ids.longThread}"]`).click();
  await page.waitForTimeout(400);
  const card = page.locator(`.comment-card[data-thread-id="${ids.longThread}"]`);
  const comments = await card.locator(".thread-comment").count();
  const gaps = await card.locator(".thread-gap").count();
  const form = await card.locator(".comment-form").count();
  const clamped = await card.locator(".comment-text.clamped").count();
  check(comments === 4 && gaps === 0 && form === 1 && clamped === 0, "active long thread fully expanded", `comments=${comments} gaps=${gaps} form=${form} clamped=${clamped}`);
  await checkAligned("expanded card level with its highlight", ids.longThread);
  await checkNoOverlap("layout with expanded card");
}

// 6. Resolved card: collapsed + dimmed at rest, expands on activation, its
// mark turns from gray to blue.
{
  const collapsed = await page
    .locator(`.comment-card[data-thread-id="${ids.resolved}"] .comment-thread.resolved.collapsed`)
    .count();
  check(collapsed === 1, "resolved card collapsed at rest");
  const resolvedMark = page.locator(`mark.annotation-highlight[data-annotation-id="${ids.resolved}"]`).first();
  await resolvedMark.click();
  await page.waitForTimeout(400);
  const expanded = await page
    .locator(`.comment-card[data-thread-id="${ids.resolved}"] .comment-thread.active.resolved:not(.collapsed)`)
    .count();
  const bg = await resolvedMark.evaluate((el) => getComputedStyle(el).backgroundColor);
  check(expanded === 1, `resolved card expands on click (bg ${bg})`);
  const visible = await cardBoxes();
  check(visible.length === 1 && visible[0].id === ids.resolved, "focused resolved card is the only one visible", `visible=${visible.length}`);
}

// 7. Clicking plain text deactivates; layout returns to rest. (The wait
// covers the resolved card's reveal grace period + fade back to ghost.)
await page.locator(".md-doc p").first().click({ position: { x: 5, y: 5 } });
await page.waitForTimeout(900);
{
  const active = await page.locator(".comment-thread.active").count();
  check(active === 0, "click on plain text deactivates");
  await checkNoOverlap("layout after deactivation");
}
await reportMarks("after click on plain text");

// 8. Reloads keep marks and cards stable.
await page.evaluate(() => window.dispatchEvent(new Event("focus")));
await reportMarks("after focus reload");
await page.evaluate(() => window.__mock.broadcast());
await reportMarks("after realtime reload");
await checkNoOverlap("layout after reloads");

// 9. Drag a selection (pending highlight + popover with focused textarea),
// then dismiss it.
const para = page.locator(".md-doc p").nth(1);
const box = await para.boundingBox();
await page.mouse.move(box.x + 10, box.y + 8);
await page.mouse.down();
await page.mouse.move(box.x + 160, box.y + 8, { steps: 6 });
await page.mouse.up();
await page.waitForTimeout(400);
check(await page.locator(".annotation-popover").isVisible().catch(() => false), "popover visible after selection");
{
  const focused = await page.evaluate(
    () => document.activeElement?.classList?.contains("annotation-textarea") ?? false,
  );
  check(focused, "popover textarea auto-focused");
}
console.log("marks with pending:", await markCount(), "+pending:", await page.locator("mark.pending-highlight").count());
// Dismiss by clicking outside the doc+popover (the header).
await page.locator(".annotate-header").click();
await reportMarks("after dismissing selection");

// 10. Click a highlight right after a reload lands (race the reapply).
await page.evaluate(() => window.__mock.broadcast());
await marks.first().click({ timeout: 3000 }).catch((e) => console.log("click failed:", e.message.split("\n")[0]));
await reportMarks("after click racing reload");

// 11. Rapid repeated clicks on a mark.
for (let i = 0; i < 5; i++) {
  const n = await markCount();
  if (n === 0) break;
  await marks.first().click({ timeout: 2000 }).catch((e) => console.log("rapid click failed:", e.message.split("\n")[0]));
  await page.waitForTimeout(120);
}
await reportMarks("after rapid clicks");

// 12. Click a mark while text is selected (selection active), popover open.
const box2 = await para.boundingBox();
await page.mouse.move(box2.x + 10, box2.y + 8);
await page.mouse.down();
await page.mouse.move(box2.x + 120, box2.y + 8, { steps: 6 });
await page.mouse.up();
await page.waitForTimeout(300);
if ((await markCount()) > 0) {
  await marks.first().click({ timeout: 2000 }).catch((e) => console.log("click w/ selection failed:", e.message.split("\n")[0]));
}
await reportMarks("after click while selection open");
await checkNoOverlap("final layout");

// 13. "Delete X Resolved" in the header: shown with the count, needs a
// confirm — dismissing keeps everything, accepting deletes the resolved
// thread and its mark.
{
  const btn = page.locator(".delete-resolved-btn");
  const label = (await btn.textContent())?.trim();
  check(label === "Delete 1 Resolved", "header shows Delete 1 Resolved", `label="${label}"`);

  page.once("dialog", (d) => void d.dismiss());
  await btn.click();
  await page.waitForTimeout(300);
  const stillThere = await page.locator(`.comment-card[data-thread-id="${ids.resolved}"]`).count();
  check(stillThere === 1 && (await markCount()) === initial, "dismissing the confirm deletes nothing");

  page.once("dialog", (d) => void d.accept());
  await btn.click();
  await page.waitForTimeout(500);
  const gone = await page.locator(`.comment-card[data-thread-id="${ids.resolved}"]`).count();
  const marksNow = await markCount();
  const btnGone = await page.locator(".delete-resolved-btn").count();
  check(
    gone === 0 && marksNow === initial - 1 && btnGone === 0,
    "accepting deletes the resolved thread, its mark, and the button",
    `card=${gone} marks=${marksNow}/${initial - 1} btn=${btnGone}`,
  );
  await checkNoOverlap("layout after bulk delete");
}

await page.screenshot({ path: fileURLToPath(new URL("./repro-final.png", import.meta.url)), fullPage: false });
await browser.close();
server.close();
if (failed) {
  console.error("highlight persistence FAILED");
  process.exit(1);
}
console.log("all highlight persistence checks passed");
