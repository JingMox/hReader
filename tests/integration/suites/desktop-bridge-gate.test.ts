// Journey (G53, desktop bridge gate): the desktop shell's token order replayed
// in real Chrome against real `hr serve`. init_script injects
// `__HR_DESKTOP_CTX__` with `bridgeToken: ""` first (here via
// evaluateOnNewDocument); the real token lands later through a page eval
// (here via `page.eval`, mirroring `sync_payload_js`). A meta-panel source link
// clicked while the token is still empty must produce ZERO hr-desktop.local
// navigations — the link is preventDefaulted and the opener early-returns.
// Once the token lands, the same click yields exactly one intercepted
// `/open-external?url=…&t=<token>` request (aborted before it can navigate).

import { writeFile } from "node:fs/promises";

import { afterAll, beforeAll, describe, test } from "vitest";

import { assert, assertEq } from "../harness/check.ts";
import { docPath } from "../harness/cli.ts";
import { launchBrowser, type Browser } from "../harness/chrome.ts";
import { chromeSkipReason, sandbox, until, type TestHome } from "../harness/env.ts";
import { connect, docApi, type Api } from "../harness/http.ts";
import { killAllTracked } from "../harness/proc.ts";
import { startServe, type Daemon } from "../harness/serve.ts";

const skip = chromeSkipReason();

const DOC = "meta-bridge-doc.html";
const BODY = `<!doctype html><html><head><title>doc</title></head><body><article data-hr-id="doc"><p data-hr-id="b1">body</p></article></body></html>`;
const SOURCE_URL = "https://example.com/manual";
const LATE_TOKEN = "late-bridge-token-9f";

// Boot-done signal: the template ships `#hr-meta-btn` `disabled` and
// mountStatusbar lifts it only when the click is bound — `disabled === false`
// is the observable "wired" edge (doc children alone can paint earlier:
// mountCanvas injects `#hr-doc` before mountStatusbar runs inside mountAll).
const DOC_RENDERED = `(() => {
  const b = document.querySelector('#hr-meta-btn');
  const d = document.querySelector('#hr-doc');
  return b && b.disabled === false && d && d.children.length > 0;
})()`;
const PANEL_OPEN = `!!(() => {
  const p = document.querySelector('#hr-meta-panel');
  return p && !p.hidden;
})()`;
const LINK_HREF = (href: string): string =>
  `(() => {
    const a = document.querySelector('#hr-meta-source-link');
    return a && !a.hidden && a.getAttribute('href') === ${JSON.stringify(href)};
  })()`;

const ctxScript = (token: string, ws: string): string =>
  `window.__HR_DESKTOP_CTX__ = ${JSON.stringify({
    workspace: ws,
    docId: DOC,
    files: [DOC],
    tree: [],
    customThemes: [],
    isMacos: process.platform === "darwin",
    docError: null,
    defaultTemplate: null,
    bridgeToken: token,
  })};`;

describe.skipIf(skip !== undefined)("desktop-bridge-gate", () => {
  let home: TestHome;
  let daemon: Daemon;
  let api: Api;
  let browser: Browser;

  beforeAll(async () => {
    home = sandbox("bridge-gate");
    await writeFile(docPath(home.ws, DOC), BODY, "utf8");
    daemon = await startServe({ file: DOC, workspace: home.ws, home: home.home });
    api = await connect(daemon.port, daemon.token);
    const set = await api.postJson(`${docApi(DOC)}/meta`, { sourceUrl: SOURCE_URL });
    assertEq(set["sourceUrl"], SOURCE_URL, "seeded sourceUrl did not stick");
    browser = await launchBrowser();
  });

  afterAll(async () => {
    await browser.close();
    await daemon.stop();
    await killAllTracked();
    home.cleanup();
  });

  test("should navigate to /open-external only after the late token lands", async () => {
    // daemon.url carries `?token=` — the 302 sets the auth cookie so the later
    // `?doc=` navigation is trusted; interception only aborts the bridge host.
    const page = await browser.open(daemon.url);
    const hits = await page.interceptBridge();

    // init_script order: ctx first (empty token), then the app's own boot.
    await page.onNewDocument(ctxScript("", home.ws));
    await page.navigate(`http://127.0.0.1:${String(daemon.port)}/?doc=${encodeURIComponent(DOC)}`);
    const booted = await page.wait(DOC_RENDERED, 25_000);
    assert(booted === true, "the managed doc never rendered");

    await page.click("#hr-meta-btn");
    const opened = await page.wait(PANEL_OPEN, 10_000);
    assert(opened === true, "the meta button did not open the meta panel");
    const linkUp = await page.wait(LINK_HREF(SOURCE_URL), 10_000);
    assert(linkUp === true, "the source link never rendered its href");

    // Empty token: the click is swallowed — zero bridge navigations.
    await page.click("#hr-meta-source-link");
    const early = await until(
      () => hits().length,
      (n) => n > 0,
      {
        timeoutMs: 800,
        stepMs: 50,
      },
    );
    assertEq(early, 0, "a bridge navigation escaped while the token was empty");

    // The late token arrives through the sync eval; the next click bridges out.
    await page.eval(ctxScript(LATE_TOKEN, home.ws));
    await page.click("#hr-meta-source-link");
    const fired = await until(
      () => hits().length,
      (n) => n > 0,
      {
        timeoutMs: 5_000,
        stepMs: 50,
      },
    );
    assertEq(fired, 1, "the token click did not produce exactly one bridge request");
    assertEq(
      hits()[0],
      `http://hr-desktop.local/open-external?url=${encodeURIComponent(SOURCE_URL)}&t=${encodeURIComponent(LATE_TOKEN)}`,
      "the /open-external request carried the wrong url/token",
    );
  });
});
