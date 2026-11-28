// Journey (thumbnail grid): the desktop sidebar's thumbnail view on a real
// `hr serve` + real Chrome. Verifies the SSE refresh path end to end: the
// server writes `id:`/`data:` frames only, so cards must refresh off `message`
// frames — library.changed for a non-active document and doc.changed for the
// served one, each bumping only its own card's `?v=` src.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, test } from "vitest";

import { assert, assertEq } from "../harness/check.ts";
import { launchBrowser, type Browser, type Page } from "../harness/chrome.ts";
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
// handle is deleted. bridgeToken stays empty — the shell only needs it on the
// native-navigation path, which this page never takes.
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

const imgSrcOf = (docId: string): string =>
  `(() => { const i = document.querySelector('[data-hrd-file="${docId}"] .hrd-thumb-img'); return i && i.getAttribute("src"); })()`;

const DOC_HTML = (title: string, marker: string): string =>
  `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><p>${marker}</p></body></html>`;

describe.skipIf(skip !== undefined)("thumb-grid-journey", () => {
  let home: TestHome;
  let daemon: Daemon;
  let browser: Browser;

  beforeAll(async () => {
    home = sandbox("thumbgrid");
    writeFileSync(join(home.ws, "active.html"), DOC_HTML("Active", "first"), "utf8");
    writeFileSync(join(home.ws, "other.html"), DOC_HTML("Other", "first"), "utf8");
    daemon = await startServe({
      file: "active.html",
      workspace: home.ws,
      home: home.home,
    });
    browser = await launchBrowser();
  }, 60_000);

  afterAll(async () => {
    await browser.close();
    await daemon.stop();
    home.cleanup();
  });

  const openGrid = async (): Promise<Page> => {
    const page = await browser.open(daemon.url);
    await page.navigate(
      `http://127.0.0.1:${String(daemon.port)}/?doc=${encodeURIComponent("active.html")}`,
    );
    await page.eval(`localStorage.setItem(${JSON.stringify("hrd_tree_view_" + home.ws)}, "grid")`);
    await page.eval(
      initScript({
        workspace: home.ws,
        docId: "active.html",
        files: ["active.html", "other.html"],
        tree: [],
        customThemes: [],
        isMacos: process.platform === "darwin",
        docError: null,
        defaultTemplate: null,
        bridgeToken: "",
      }),
    );
    const cardCount = await page.wait(
      `document.querySelectorAll(".hrd-thumb-card").length >= 2`,
      15_000,
    );
    assert(cardCount === true, "thumbnail grid did not render two cards");
    return page;
  };

  test("should bump only the edited card's img src through the real SSE channel", async () => {
    const page = await openGrid();

    const otherBefore = await page.eval(imgSrcOf("other.html"));
    const activeBefore = await page.eval(imgSrcOf("active.html"));
    assertEq(otherBefore, "/api/doc/other.html/thumb", "initial other-card src");
    assertEq(activeBefore, "/api/doc/active.html/thumb", "initial active-card src");

    // Non-active doc edit -> watcher -> library.changed { path } -> that card.
    writeFileSync(join(home.ws, "other.html"), DOC_HTML("Other", "second"), "utf8");
    const bumped = await page.wait(`${imgSrcOf("other.html")}.includes("?v=")`, 15_000);
    assert(bumped === true, "library.changed did not bump the edited card's img src");
    const activeAfterLibrary = await page.eval(imgSrcOf("active.html"));
    assertEq(
      activeAfterLibrary,
      activeBefore,
      "a library.changed frame must not touch other cards",
    );

    // Active doc edit -> doc.changed { docId } -> only its own card.
    const otherAfter = await page.eval(imgSrcOf("other.html"));
    writeFileSync(join(home.ws, "active.html"), DOC_HTML("Active", "second"), "utf8");
    const bumpedActive = await page.wait(`${imgSrcOf("active.html")}.includes("?v=")`, 15_000);
    assert(bumpedActive === true, "doc.changed did not bump the active card's img src");
    const otherFinal = await page.eval(imgSrcOf("other.html"));
    assertEq(otherFinal, otherAfter, "a doc.changed frame must not touch other cards");

    const apiErrors = page.consoleErrors().filter((e) => e.includes("/api/"));
    assertEq(apiErrors.length, 0, `api errors on the page: ${apiErrors.join(" | ")}`);
  });
});
