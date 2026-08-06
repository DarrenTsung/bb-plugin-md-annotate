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
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
await page.goto(url);
await page.locator("mark.annotation-highlight").first().waitFor({ timeout: 5000 });

// Tag DOM nodes so we can tell "React replaced the subtree" from "marks were
// unwrapped by the cleanup".
await page.evaluate(() => {
  window.__doc = document.querySelector(".md-doc");
  window.__para = document.querySelector(".md-doc p");
  window.__mark = document.querySelector("mark.annotation-highlight");
  // Watch for childList mutations that remove marks.
  window.__mutations = [];
  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.removedNodes) {
        if (n.nodeType === 1 && (n.matches?.("mark") || n.querySelector?.("mark"))) {
          window.__mutations.push({
            removed: n.nodeName,
            target: m.target.nodeName + "." + (m.target.className || ""),
            stack: window.__lastStack ?? null,
          });
        }
      }
    }
  });
  mo.observe(document.querySelector(".annotate-doc-wrap"), { childList: true, subtree: true });
});

await page.locator("mark.annotation-highlight").first().click();
await page.waitForTimeout(400);

const out = await page.evaluate(() => ({
  markCount: document.querySelectorAll("mark.annotation-highlight").length,
  docAlive: document.contains(window.__doc),
  paraAlive: document.contains(window.__para),
  markAlive: document.contains(window.__mark),
  sameDocNode: window.__doc === document.querySelector(".md-doc"),
  mutations: window.__mutations.slice(0, 6),
}));
console.log(JSON.stringify(out, null, 2));

await browser.close();
server.close();
