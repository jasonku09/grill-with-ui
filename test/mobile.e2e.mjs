// End-to-end check of the phone layout in both engines. Needs Playwright with Chromium and
// WebKit installed:
//   npx playwright install chromium webkit
//   PLAYWRIGHT_PKG=/path/to/node_modules/@playwright/test/index.mjs node test/mobile.e2e.mjs
// or, with @playwright/test installed next to this repo, just `node test/mobile.e2e.mjs`.
// Screenshots go to logs/mobile unless GRILL_EVIDENCE_DIR points elsewhere.
import { spawn, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium, webkit, devices } = await import(process.env.PLAYWRIGHT_PKG || "@playwright/test");
const here = dirname(fileURLToPath(import.meta.url));
const SERVER = join(here, "..", "server.mjs");
const evidence = process.env.GRILL_EVIDENCE_DIR || join(here, "..", "logs", "mobile");
mkdirSync(evidence, { recursive: true });

const home = mkdtempSync(join(tmpdir(), "grill-mobile-home-"));
const env = { ...process.env, GRILL_HOME: home };
const { session } = JSON.parse(execFileSync(process.execPath, [SERVER, "new", "--topic", "Phone topic", "--doc", "docs/phone-design.md"], {
  encoding: "utf8", env, cwd: mkdtempSync(join(tmpdir(), "grill-mobile-proj-")),
}));
const stateFile = join(session, "state.json");
const base = JSON.parse(readFileSync(stateFile, "utf8"));
const now = new Date().toISOString();
// Tokens long enough to widen a 320px page if anything lets them.
const LONG_TOKEN = "token" + "abcdefghij".repeat(14);
const LONG_URL = "https://example.com/" + "path-segment-".repeat(12);
const fixture = () => ({
  ...base,
  agent: { status: "waiting", since: now, handled: 0 },
  intent: "Decide how the phone layout keeps Send, Finish and the current question reachable",
  terms: [{ term: "Sheet", def: "A panel that slides over the page from the bottom.", avoid: ["drawer", "popup"] }],
  questions: [
    {
      id: "q1", round: 1, deps: [], title: "Answered question with a long token " + LONG_TOKEN,
      body: "Earlier. The payload was `" + LONG_TOKEN + "`.", options: [{ k: "A", text: "First" }, { k: "B", text: "Second" }],
      rec: { option: "A", why: "Because." }, status: "answered", answer: { kind: "option", option: "B" }, thread: [],
    },
    {
      id: "q2", round: 2, deps: ["q1"], title: "Long URL and code must wrap",
      body: "Read " + LONG_URL + " and `" + LONG_TOKEN + "` before deciding.",
      options: [{ k: "A", text: "Alpha " + LONG_URL }, { k: "B", text: "Beta" }],
      rec: { option: "B", why: "Beta handles " + LONG_TOKEN + "." }, status: "open",
      thread: [
        { who: "user", text: "Check " + LONG_URL + " against " + LONG_TOKEN, at: now },
        { who: "agent", text: "The link " + LONG_URL + " resolves, and `" + LONG_TOKEN + "` parses.", at: now },
      ],
    },
    { id: "q3", round: 2, deps: ["q1"], title: "Another open question", body: "Pick.", options: [{ k: "A", text: "Yes" }], rec: { option: "A", why: "Sure." }, status: "open", thread: [] },
  ],
  visual: { kind: "prototype", version: 1, at: now, note: "v1: phone prototype " + LONG_TOKEN, thread: [], stale: false },
});
writeFileSync(stateFile, JSON.stringify(fixture(), null, 2));
writeFileSync(join(session, "visual.html"), "<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><h1 id='proto-heading'>Phone prototype</h1>");

function startServe() {
  const child = spawn(process.execPath, [SERVER, "serve", "--session", session], { env, stdio: ["ignore", "pipe", "inherit"] });
  let buf = ""; const lines = []; const waiters = [];
  child.stdout.on("data", (d) => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); waiters.splice(0).forEach((w) => w()); }
  });
  const nth = (n) => new Promise((res) => { const c = () => (lines.length >= n ? res(lines[n - 1]) : waiters.push(c)); c(); });
  const stop = () => new Promise((res) => { if (child.exitCode !== null) return res(); child.on("exit", res); child.kill(); });
  return { nth, stop };
}
const srv = startServe();
const url = JSON.parse(await srv.nth(1)).url;

const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok, extra }); if (!ok) console.log("FAIL", name, extra); };
const strip = (d) => { const { defaultBrowserType, ...opts } = d; return opts; };
const TARGETS = [
  { label: "iphone-13-390x664", opts: strip(devices["iPhone 13"]) },
  { label: "iphone-se-320x568", opts: strip(devices["iPhone SE"]) },
  { label: "pixel-5-393x727", opts: strip(devices["Pixel 5"]) },
  { label: "landscape-844x390", opts: { viewport: { width: 844, height: 390 } } },
  { label: "ipad-mini-768x1024", opts: strip(devices["iPad Mini"]) },
  { label: "short-1200x499", opts: { viewport: { width: 1200, height: 499 } } }, // height alone must stack
];

const geometry = (page) => page.evaluate(() => {
  const box = (sel) => { const el = document.querySelector(sel); return el ? el.getBoundingClientRect().toJSON() : null; };
  const sized = (sel) => { const el = document.querySelector(sel); if (!el) return null; const s = getComputedStyle(el); return { display: s.display, height: el.getBoundingClientRect().height, width: el.getBoundingClientRect().width }; };
  return {
    innerWidth, innerHeight,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    bodyColumns: getComputedStyle(document.body).gridTemplateColumns,
    footerWrap: getComputedStyle(document.querySelector("footer")).flexWrap,
    footer: sized("footer"), send: sized("#send"), finish: sized("#finish"),
    switcher: sized("#q-switcher"), switcherPosition: getComputedStyle(document.querySelector("#q-switcher")).position,
    topic: box("#topic"), path: box("#doc-path"), more: box("#more-toggle"), theme: box("#theme-toggle"),
    textareas: [...document.querySelectorAll("textarea")].map((t) => parseFloat(getComputedStyle(t).fontSize)),
    linkHeights: [...document.querySelectorAll(".links a")].map((a) => a.getBoundingClientRect().height),
    visualLinkHeights: [...document.querySelectorAll("#visual-strip a")].map((a) => a.getBoundingClientRect().height),
  };
});

let browserName = "";
for (const [name, engine] of [["chromium", chromium], ["webkit", webkit]]) {
  const browser = await engine.launch(
    name === "chromium" ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}
  );
  browserName = name;
  for (const target of TARGETS) {
    const label = browserName + " " + target.label;
    console.log("target " + label);
    const context = await browser.newContext(target.opts);
    const page = await context.newPage();
    try {
      await page.goto(url);
      // The list is a closed sheet here, so its rows are attached but not visible.
      await page.waitForFunction(() => document.querySelectorAll("#nav .item").length >= 3);
      await page.waitForFunction(() => document.getElementById("q-switch-label").textContent.trim().length > 0);
      const capture = (suffix) => page.screenshot({ path: join(evidence, `${browserName}-${target.label}-${suffix}.png`) });

      const g = await geometry(page);
      check(`${label}: no horizontal overflow`, g.docScrollWidth <= g.innerWidth + 1 && g.bodyScrollWidth <= g.innerWidth + 1,
        JSON.stringify({ doc: g.docScrollWidth, body: g.bodyScrollWidth, innerWidth: g.innerWidth }));
      check(`${label}: one column`, g.bodyColumns.trim().split(/\s+/).length === 1, g.bodyColumns);
      check(`${label}: header has two rows (topic controls above path and intent)`,
        g.more && g.path && g.theme && g.more.top < g.path.top && g.theme.top < g.path.top && g.path.top > g.topic.top + 8,
        JSON.stringify({ topic: g.topic, path: g.path, more: g.more, theme: g.theme }));
      check(`${label}: sticky question switcher shows the current question`, g.switcher && g.switcher.display !== "none" && g.switcherPosition === "sticky" && /Q2/.test(await page.locator("#q-switch-label").textContent()), g.switcherPosition);
      await capture("questions");

      // More sheet: every crowded-out header control moves here, and its popovers read inline.
      await page.locator("#more-toggle").click();
      await page.locator("#more-sheet.show").waitFor();
      const sheet = await page.evaluate(() => {
        const s = document.querySelector("#more-sheet"), r = s.getBoundingClientRect();
        return { position: getComputedStyle(s).position, top: r.top, bottom: r.bottom, width: r.width, innerWidth, innerHeight, docW: document.documentElement.scrollWidth };
      });
      check(`${label}: More opens a sheet holding Terms, Visualize and Use subagent`,
        sheet.position === "fixed" && Math.abs(sheet.bottom - sheet.innerHeight) < 2 && Math.abs(sheet.width - sheet.innerWidth) < 2 && sheet.docW <= sheet.innerWidth + 1
        && await page.locator("#more-sheet #terms-toggle").isVisible()
        && await page.locator("#more-sheet #visualize").isVisible()
        && await page.locator("#more-sheet #use-subagent").isVisible(),
        JSON.stringify(sheet));
      await page.locator("#more-sheet #terms-toggle").click();
      check(`${label}: Terms reads inline inside the sheet`, await page.locator("#more-sheet #terms.show").isVisible() && (await page.locator("#terms").textContent()).includes("Sheet"));
      const termsGeo = await page.evaluate(() => ({ docW: document.documentElement.scrollWidth, iw: innerWidth }));
      check(`${label}: the Terms panel does not widen the page`, termsGeo.docW <= termsGeo.iw + 1, JSON.stringify(termsGeo));
      await capture("more");
      await page.locator("#more-close").click();
      check(`${label}: Done closes the More sheet`, await page.locator("#more-sheet.show").count() === 0);

      // Full list sheet from the sticky switcher.
      await page.locator("#q-switch").click();
      await page.locator("#q-sheet.show").waitFor();
      const listGeo = await page.evaluate(() => ({ docW: document.documentElement.scrollWidth, iw: innerWidth }));
      check(`${label}: the full list sheet does not widen the page`, listGeo.docW <= listGeo.iw + 1, JSON.stringify(listGeo));
      check(`${label}: switcher opens the full question list sheet`, await page.locator("#q-sheet").isVisible() && await page.locator("#q-sheet .item").count() === 3);
      await capture("list");
      await page.locator('#q-sheet .item[data-q="q1"]').click();
      await page.waitForFunction(() => document.querySelector("main h2").textContent.includes("Answered question"));
      check(`${label}: picking from the list changes the card and closes the sheet`,
        await page.locator("#q-sheet.show").count() === 0 && /Q1/.test(await page.locator("#q-switch-label").textContent()));
      await page.locator("#q-switch").click();
      await page.locator('#q-sheet .item[data-q="q2"]').click();
      await page.waitForFunction(() => document.querySelector("main h2").textContent.includes("Long URL"));
      const q2 = await geometry(page);
      check(`${label}: action bar is one row with a 44px Send and a visible Finish`,
        q2.footerWrap === "nowrap" && q2.footer && q2.send && q2.finish
        && q2.send.display !== "none" && q2.finish.display !== "none"
        && q2.send.height >= 44 && q2.finish.height >= 44 && Math.abs(q2.send.height - q2.finish.height) < 2,
        JSON.stringify({ wrap: q2.footerWrap, send: q2.send, finish: q2.finish }));
      check(`${label}: inputs are 16px`, q2.textareas.length > 0 && q2.textareas.every((s) => s >= 16), JSON.stringify(q2.textareas));
      check(`${label}: secondary links keep a 24px tap target`, q2.linkHeights.length > 0 && q2.linkHeights.every((h) => h >= 24), JSON.stringify(q2.linkHeights));
      const wrap = await page.evaluate(() => {
        const text = document.querySelector("aside .msg .text");
        const code = document.querySelector("aside .msg .text code");
        const body = document.querySelector(".card .body");
        const rect = (el) => (el ? el.getBoundingClientRect() : null);
        const c = rect(code);
        return {
          overflowWrap: text && getComputedStyle(text).overflowWrap,
          textFits: text ? text.scrollWidth <= text.clientWidth + 1 : false,
          bodyFits: body ? body.scrollWidth <= body.clientWidth + 1 : false,
          codeRight: c ? c.right : null,
          innerWidth,
        };
      });
      check(`${label}: long tokens, URLs and code wrap inside the column`,
        wrap.overflowWrap === "anywhere" && wrap.textFits && wrap.bodyFits && wrap.codeRight !== null && wrap.codeRight <= wrap.innerWidth + 1,
        JSON.stringify(wrap));

      // The action bar yields to the keyboard: focus a textarea, then blur it.
      await page.locator("#free").focus();
      await page.waitForFunction(() => document.querySelector("footer").getClientRects().length === 0);
      check(`${label}: action bar hides while a textarea has focus`,
        await page.evaluate(() => document.querySelector("footer").getClientRects().length === 0));
      await page.evaluate(() => document.activeElement.blur());
      await page.waitForFunction(() => document.querySelector("footer").getClientRects().length > 0);
      check(`${label}: action bar returns when the textarea blurs`,
        await page.evaluate(() => document.querySelector("footer").getClientRects().length > 0));

      // Visual pane: dynamic viewport height and a wrapping strip.
      await page.locator("#more-toggle").click();
      await page.locator("#more-sheet.show").waitFor();
      await page.locator("#more-sheet #visualize").click();
      await page.waitForFunction(() => document.body.classList.contains("visualize"));
      const v = await page.evaluate(() => {
        const el = document.querySelector("#visual");
        const strip = document.querySelector("#visual-strip");
        return {
          innerHeight,
          height: el.getBoundingClientRect().height,
          stripWrap: getComputedStyle(strip).flexWrap,
          stripFits: strip.scrollWidth <= strip.clientWidth + 1,
          frameVisible: !!document.querySelector("#visual-frame").getClientRects().length,
          switcherHidden: getComputedStyle(document.querySelector("#q-switcher")).display === "none",
        };
      });
      check(`${label}: visual pane uses the dynamic viewport with a wrapping strip`,
        Math.abs(v.height - v.innerHeight * 0.78) <= 2 && v.stripWrap === "wrap" && v.stripFits && v.frameVisible && v.switcherHidden,
        JSON.stringify(v));
      const vg = await geometry(page);
      check(`${label}: visual view has no horizontal overflow`, vg.docScrollWidth <= vg.innerWidth + 1, JSON.stringify({ doc: vg.docScrollWidth, innerWidth: vg.innerWidth }));
      check(`${label}: visual strip links keep a 24px tap target`, vg.visualLinkHeights.length > 0 && vg.visualLinkHeights.every((h) => h >= 24), JSON.stringify(vg.visualLinkHeights));
      await capture("visual");

      const css = await page.evaluate(() => {
        const out = [];
        const walk = (rules) => { for (const r of rules) { if (r.cssText) out.push(r.cssText); if (r.cssRules) walk(r.cssRules); } };
        for (const sheet of document.styleSheets) { try { walk(sheet.cssRules); } catch {} }
        return out.join("\n");
      });
      const meta = await page.getAttribute('meta[name="viewport"]', "content");
      check(`${label}: viewport-fit and safe-area insets are declared`,
        (meta || "").includes("viewport-fit=cover") && css.includes("safe-area-inset-top") && css.includes("safe-area-inset-bottom")
        && css.includes("safe-area-inset-left") && css.includes("safe-area-inset-right"));
      // CSSOM keeps only the winning value, so the served source is where both declarations show.
      const html = await page.content();
      const vhAt = html.indexOf("min-height: 100vh");
      const dvhAt = html.indexOf("min-height: 100dvh");
      check(`${label}: 100dvh follows its 100vh fallback`,
        await page.evaluate(() => CSS.supports("height", "100dvh")) && vhAt >= 0 && dvhAt > vhAt, JSON.stringify({ vhAt, dvhAt }));
    } catch (e) {
      check(`${label}: completed without throwing`, false, String(e).slice(0, 600));
    } finally {
      await context.close();
    }
  }
  await browser.close();
}
await srv.stop();

const failed = results.filter((r) => !r.ok);
console.log(`mobile e2e: ${results.length - failed.length}/${results.length} checks passed${failed.length ? " — FAILED: " + failed.map((f) => f.name).join("; ") : ""}`);
console.log(`screenshots: ${evidence}`);
process.exit(failed.length ? 1 : 0);
