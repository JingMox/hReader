// Journey (reading position): real `hr serve` + real Chrome, with the desktop
// workbench replayed via evaluateOnNewDocument — the same channel init_script
// uses inside the Tauri shell. A scrolled managed document persists
// {y, h, at} under its per-workspace key; switching to another document and
// back restores the canvas scrollTop within ±2px — the pagehide hook catches
// the last position even when the debounced write has not landed yet.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, test } from "vitest";

import { assert, assertEq } from "../harness/check.ts";
import { launchBrowser, type Browser } from "../harness/chrome.ts";
import { REPO_ROOT, chromeSkipReason, sandbox, type TestHome } from "../harness/env.ts";
import { startServe, type Daemon } from "../harness/serve.ts";

const skip = chromeSkipReason();

const WEBVIEW_DIR = join(REPO_ROOT, "packages/desktop/webview");
const WORKBENCH_MODULES = [
  "state.js",
  "components.js",
  "theme.js",
  "tree.js",
  "editor-dom.js",
  "editor-ops.js",
  "source-view.js",
  "overlay.js",
  "modals.js",
  "sidebar.js",
  "statusbar.js",
  "immersive.js",
  "menu-shortcuts.js",
  "bootstrap.js",
] as const;

// Mirrors init_script() in src-tauri/src/workbench/script.rs: context payload,
// shared `__hrd` with the embedded CSS, modules in order, then the shared
// handle is deleted. bridgeToken stays empty — plain `hr serve` has no bridge.
const initScript = (ctx: Record<string, unknown>): string => {
  const esc = (value: unknown): string => JSON.stringify(value).replaceAll("</", "<\\/");
  let script = `window.__HR_DESKTOP_CTX__ = ${esc(ctx)};\n(() => {\n"use strict";\n`;
  script += `if (window.__HR_DESKTOP_INSTALLED__) return;\n`;
  script += `window.__HR_DESKTOP_INSTALLED__ = true;\n`;
  script += `window.__hrd = { css: ${esc(readFileSync(join(WEBVIEW_DIR, "workbench.css"), "utf8"))} };\n`;
  for (const moduleName of WORKBENCH_MODULES) {
    script += `  {\n${readFileSync(join(WEBVIEW_DIR, moduleName), "utf8")}\n  }\n`;
  }
  script += `  delete window.__hrd;\n})();\n`;
  return script;
};

const posKeyOf = (workspace: string, docId: string): string => `hrd_pos_${workspace}_${docId}`;

// A managed skeleton tall enough to scroll: one article root plus block ids.
const LONG_DOC = (blocks: number): string => {
  const body = Array.from(
    { length: blocks },
    (_, i) => `<p data-hr-id="p${String(i)}">paragraph ${String(i)} — scroll filler text.</p>`,
  ).join("\n");
  return `<!doctype html><html><head><title>long</title></head><body><article data-hr-id="doc">${body}</article></body></html>`;
};

const DOC_RENDERED = `(() => {
  const c = document.getElementById("hr-canvas");
  const d = document.getElementById("hr-doc");
  return c && d && d.children.length > 0 && c.scrollHeight > c.clientHeight;
})()`;

const docUrl = (port: number, doc: string): string =>
  `http://127.0.0.1:${String(port)}/?doc=${encodeURIComponent(doc)}`;

describe.skipIf(skip !== undefined)("reading-position-journey", () => {
  let home: TestHome;
  let daemon: Daemon;
  let browser: Browser;

  beforeAll(async () => {
    home = sandbox("readpos");
    writeFileSync(join(home.ws, "long.html"), LONG_DOC(220), "utf8");
    writeFileSync(
      join(home.ws, "other.html"),
      `<!doctype html><html><head><title>other</title></head><body><article data-hr-id="doc"><p data-hr-id="o1">other</p></article></body></html>`,
      "utf8",
    );
    // Zero articles → foreign; one article without data-hr-id → normalizable.
    // Both mount the framed shell — the classification the position gate must
    // fail closed against.
    writeFileSync(
      join(home.ws, "foreign.html"),
      `<!doctype html><html><head><title>foreign</title></head><body><h1>Foreign</h1><p>no article anywhere</p></body></html>`,
      "utf8",
    );
    writeFileSync(
      join(home.ws, "normalizable.html"),
      `<!doctype html><html><head><title>normalizable</title></head><body><article><p>needs normalize</p></article></body></html>`,
      "utf8",
    );
    daemon = await startServe({ file: "long.html", workspace: home.ws, home: home.home });
    browser = await launchBrowser();
  }, 60_000);

  afterAll(async () => {
    await browser.close();
    await daemon.stop();
    home.cleanup();
  });

  const ctxOf = (): Record<string, unknown> => ({
    workspace: home.ws,
    docId: "long.html",
    files: ["long.html", "other.html"],
    tree: [],
    customThemes: [],
    isMacos: process.platform === "darwin",
    docError: null,
    defaultTemplate: null,
    bridgeToken: "",
  });

  test("should persist the scroll position and restore it within 2px after a doc switch", async () => {
    // daemon.url carries `?token=` — its 302 sets the auth cookie every later
    // `?doc=` navigation relies on.
    const page = await browser.open(daemon.url);
    await page.onNewDocument(initScript(ctxOf()));

    await page.navigate(docUrl(daemon.port, "long.html"));
    const ready = await page.wait(DOC_RENDERED, 20_000);
    assert(ready === true, "the managed doc never rendered a scrollable canvas");

    // Scroll to 700 — the debounced scroll write lands on its own.
    await page.eval(`document.getElementById("hr-canvas").scrollTop = 700`);
    const key = posKeyOf(home.ws, "long.html");
    const wrote = await page.wait(`localStorage.getItem(${JSON.stringify(key)}) !== null`, 10_000);
    assert(wrote === true, "scrolling never produced a saved position entry");
    const saved = await page.eval(
      `JSON.parse(localStorage.getItem(${JSON.stringify(key)}) ?? "null")`,
    );
    assert(
      typeof saved === "object" && saved !== null && Reflect.get(saved, "y") === 700,
      `unexpected saved entry shape: ${JSON.stringify(saved)}`,
    );

    // Re-scroll then leave immediately — pagehide must capture the live 300px
    // even if the 300ms debounce never fired before unload.
    await page.eval(`document.getElementById("hr-canvas").scrollTop = 300`);
    await page.navigate(docUrl(daemon.port, "other.html"));
    const otherUp = await page.wait(
      `(() => { const d = document.getElementById("hr-doc"); return d && d.children.length > 0; })()`,
      20_000,
    );
    assert(otherUp === true, "the second document never rendered");
    const carryOver = await page.eval(
      `JSON.parse(localStorage.getItem(${JSON.stringify(key)}) ?? "null")`,
    );
    assert(
      typeof carryOver === "object" && carryOver !== null && Reflect.get(carryOver, "y") === 300,
      `switching away did not save the latest position: ${JSON.stringify(carryOver)}`,
    );

    // Back to the long doc: the observer-driven restore lands within ±2px.
    await page.navigate(docUrl(daemon.port, "long.html"));
    const back = await page.wait(DOC_RENDERED, 20_000);
    assert(back === true, "the long doc did not render on the way back");
    const restored = await page.wait(
      `Math.abs(document.getElementById("hr-canvas").scrollTop - 300) <= 2`,
      15_000,
    );
    const finalTop = await page.eval(`document.getElementById("hr-canvas").scrollTop`);
    assert(
      restored === true,
      `position not restored within ±2px: scrollTop=${JSON.stringify(finalTop)}`,
    );

    const errors = page.consoleErrors().filter((e) => !e.includes("hr-desktop.local"));
    assertEq(errors.length, 0, `page errors during the journey: ${errors.join(" | ")}`);
  });

  // The framed-leak regression: both save-time windows where the marker is
  // absent (pre-mount visibilitychange→hidden, post-teardown pagehide) must
  // stay closed. Each round navigates away from a foreign doc and a
  // normalizable doc; the framed-commit attribute is the only wait condition.
  test("should never write an hrd_pos_* key for framed documents across three runs", async () => {
    const page = await browser.open(daemon.url);
    await page.onNewDocument(initScript(ctxOf()));
    const framedCommitted = `document.getElementById("hr-root").getAttribute("data-hr-doc") === "framed"`;
    const leakedCount = (docId: string): string =>
      `(() => {
        let n = 0;
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i);
          if (k && k.startsWith("hrd_pos_") && k.endsWith("_" + ${JSON.stringify(docId)})) n += 1;
        }
        return n;
      })()`;
    for (let round = 1; round <= 3; round += 1) {
      for (const doc of ["foreign.html", "normalizable.html"]) {
        await page.navigate(docUrl(daemon.port, doc));
        const framed = await page.wait(framedCommitted, 15_000);
        assert(
          framed === true,
          `round ${String(round)}: the framed shell never committed for ${doc}`,
        );
        // Leaving the doc exercises the real unload path — visibilitychange and
        // pagehide around the app's own teardown.
        await page.navigate(docUrl(daemon.port, "long.html"));
        const back = await page.wait(DOC_RENDERED, 15_000);
        assert(back === true, `round ${String(round)}: managed doc did not render after ${doc}`);
        const leaked = await page.eval(leakedCount(doc));
        assertEq(leaked, 0, `round ${String(round)}: a position key leaked for ${doc}`);
      }
    }
  });
});
