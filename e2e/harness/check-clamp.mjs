// One-off: prove the viewport clamp pins the header when the host does NOT
// constrain the plugin's height (bb's file-opener pane sizing to content).
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = join(dirname(fileURLToPath(import.meta.url)), "dist");
const server = createServer(async (req, res) => {
  const path = req.url === "/" ? "/index.html" : req.url.split("?")[0];
  try {
    const body = await readFile(join(root, path));
    const type = path.endsWith(".html")
      ? "text/html"
      : path.endsWith(".js")
        ? "text/javascript"
        : path.endsWith(".css")
          ? "text/css"
          : "application/octet-stream";
    res.writeHead(200, { "content-type": type });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 700 } });
await page.goto(url);
await page.waitForSelector(".annotate-header");
await page.waitForTimeout(800);

// Simulate bb: un-constrain every ancestor so the page would scroll instead.
await page.evaluate(() => {
  let el = document.querySelector(".annotate-root").parentElement;
  while (el) {
    el.style.height = "auto";
    el.style.minHeight = "0";
    el.style.maxHeight = "none";
    el = el.parentElement === document.documentElement ? null : el.parentElement;
  }
});
await page.waitForTimeout(600);

const r = await page.evaluate(() => {
  const rootEl = document.querySelector(".annotate-root");
  const rect = rootEl.getBoundingClientRect();
  const scroll = document.querySelector(".annotate-scroll");
  return {
    rootHeight: Math.round(rect.height),
    avail: window.innerHeight - Math.round(rect.top),
    pageScrollable: document.documentElement.scrollHeight > window.innerHeight + 2,
    innerScrolls: scroll.scrollHeight > scroll.clientHeight + 2,
  };
});
console.log(JSON.stringify(r));
const ok = r.rootHeight <= r.avail + 2 && !r.pageScrollable && r.innerScrolls;
console.log(ok ? "PASS clamp engages in an unconstrained host" : "FAIL clamp");

// And the header stays visible after scrolling the inner scroller.
await page.evaluate(() => {
  document.querySelector(".annotate-scroll").scrollTop = 800;
});
await page.waitForTimeout(300);
const headerTop = await page.evaluate(
  () => document.querySelector(".annotate-header").getBoundingClientRect().top,
);
console.log(headerTop >= -1 && headerTop < 60 ? "PASS header stays put" : `FAIL header at ${headerTop}`);

// Scenario 2: the host pane scrolls the panel no matter what (short
// fixed-height scrollable wrapper). The header must float down to stay at
// the top of the visible region.
await page.evaluate(() => {
  // parent(400px, scrollable) > wrapper(auto height) > root: the wrapper
  // breaks height:100%, so the pane scrolls the panel — bb's failure mode.
  const rootEl = document.querySelector(".annotate-root");
  const parent = rootEl.parentElement;
  parent.style.height = "400px";
  parent.style.maxHeight = "400px";
  parent.style.overflowY = "auto";
  const wrapper = document.createElement("div");
  wrapper.id = "host-wrapper";
  parent.appendChild(wrapper);
  wrapper.appendChild(rootEl);
});
await page.waitForTimeout(400);
console.log(
  "debug:",
  JSON.stringify(
    await page.evaluate(() => {
      const rootEl = document.querySelector(".annotate-root");
      const parent = document.getElementById("host-wrapper").parentElement;
      return {
        parentTag: parent.tagName + "#" + parent.id,
        parentClient: parent.clientHeight,
        parentScroll: parent.scrollHeight,
        rootH: Math.round(rootEl.getBoundingClientRect().height),
        rootInline: rootEl.style.height,
        wrapperH: document.getElementById("host-wrapper").clientHeight,
      };
    }),
  ),
);
await page.evaluate(() => {
  const parent = document.getElementById("host-wrapper").parentElement;
  parent.scrollTop = 180;
});
await page.waitForTimeout(500); // let the transform transition settle
const float = await page.evaluate(() => {
  const parent = document.getElementById("host-wrapper").parentElement;
  const header = document.querySelector(".annotate-header");
  return {
    parentTop: parent.getBoundingClientRect().top,
    headerTop: header.getBoundingClientRect().top,
    scrolled: parent.scrollTop,
  };
});
const floatOk = float.scrolled > 100 && Math.abs(float.headerTop - float.parentTop) < 3;
console.log(
  floatOk
    ? "PASS header floats to the top of a scrolling host pane"
    : `FAIL float ${JSON.stringify(float)}`,
);

await browser.close();
server.close();
process.exit(ok && floatOk ? 0 : 1);
