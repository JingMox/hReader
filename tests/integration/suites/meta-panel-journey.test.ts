// Meta panel end-to-end in real Chrome: `hr serve` boots the reader shell →
// the statusbar meta button opens the meta panel → typing a tag + Enter writes
// {addTags:[…]} through the real route → the chip renders and persists across
// reload → a chip × writes {removeTags:[…]} → the source field writes
// {sourceUrl} on Enter and the explicit clear button writes {sourceUrl:null} →
// an agent-side POST lands in the open panel live through the doc.meta SSE →
// keyboard-only Tab/Enter/Esc drive the same surface. API shapes and limits
// live in unit tests; this suite pins only the browser journey.

import { writeFile } from "node:fs/promises";

import { afterAll, beforeAll, describe, test } from "vitest";

import { assert, assertEq } from "../harness/check.ts";
import { docPath, type JsonObject } from "../harness/cli.ts";
import { launchBrowser, type Browser, type Page } from "../harness/chrome.ts";
import { chromeSkipReason, sandbox, type TestHome } from "../harness/env.ts";
import { connect, docApi, type Api } from "../harness/http.ts";
import { killAllTracked } from "../harness/proc.ts";
import { startServe, type Daemon } from "../harness/serve.ts";

const skip = chromeSkipReason();

const DOC = "meta-panel-doc.html";
const BODY = `<!doctype html><html><head><title>手册</title></head><body><p>发动机 保养</p></body></html>`;

// Ready means the statusbar has wired the click — the template ships
// `#hr-meta-btn` `disabled` and mountStatusbar lifts it when it binds the
// intent. Element existence alone passed during boot, and a click landing in
// that window was silently dropped (the issue-#101 flake).
const READY = `(() => {
  const b = document.querySelector('#hr-meta-btn');
  const p = document.querySelector('#hr-meta-panel');
  return b && b.disabled === false && p;
})()`;
const PANEL_OPEN = `(() => {
  const p = document.querySelector('#hr-meta-panel');
  return p && !p.hidden && document.activeElement === document.querySelector('#hr-meta-tag-input');
})()`;
const PANEL_CLOSED = `(() => {
  const p = document.querySelector('#hr-meta-panel');
  return p && p.hidden;
})()`;
const CHIP_COUNT = `document.querySelectorAll('#hr-meta-tags li').length`;
const CHIP_HAS = (tag: string): string =>
  `[...document.querySelectorAll('#hr-meta-tags li .meta-tag-text')].some((el) => el.textContent === ${JSON.stringify(tag)})`;
const EMPTY_VISIBLE = `(() => {
  const e = document.querySelector('#hr-meta-empty');
  return e && !e.hidden && (e.textContent ?? '').length > 0;
})()`;
const LINK_HREF = (href: string): string =>
  `(() => {
    const a = document.querySelector('#hr-meta-source-link');
    return a && !a.hidden && a.getAttribute('href') === ${JSON.stringify(href)};
  })()`;
const LINK_HIDDEN = `(() => {
  const a = document.querySelector('#hr-meta-source-link');
  return a && a.hidden;
})()`;

const tagsOf = (body: JsonObject): readonly string[] =>
  (body["tags"] as readonly string[] | undefined) ?? [];

describe.skipIf(skip !== undefined)("meta-panel-journey", () => {
  let home: TestHome;
  let daemon: Daemon;
  let api: Api;
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    home = sandbox("meta-panel-journey");
    await writeFile(docPath(home.ws, DOC), BODY, "utf8");
    daemon = await startServe({ file: DOC, workspace: home.ws, home: home.home });
    api = await connect(daemon.port, daemon.token);
    browser = await launchBrowser();
    page = await browser.open(daemon.url);
  });

  afterAll(async () => {
    await browser.close();
    await daemon.stop();
    await killAllTracked();
    home.cleanup();
  });

  /** Full reload onto the doc: the panel starts closed, and meta is reset server-side so no test inherits another's rows. */
  const startOn = async (): Promise<void> => {
    await api.postJson(`${docApi(DOC)}/meta`, { tags: [], sourceUrl: null });
    await page.navigate(`http://127.0.0.1:${String(daemon.port)}/?doc=${encodeURIComponent(DOC)}`);
    const ready = await page.wait(`(${READY}) && (${PANEL_CLOSED})`, 25_000);
    assert(ready === true, `the reader shell never came up closed on ${DOC}`);
  };

  const openPanel = async (): Promise<void> => {
    await page.click("#hr-meta-btn");
    const opened = await page.wait(PANEL_OPEN);
    assert(opened === true, "the meta button did not open the meta panel with a focused input");
  };

  test("should ship the deferred controls disabled in the served shell", async () => {
    // The served template is the deterministic half of the deferral contract:
    // `disabled` must be on the element at parse time — on base it wasn't, so
    // the button was live through the whole boot window and a click landing
    // there was silently dropped (the issue-#101 flake). The other half —
    // the mounts lift `disabled` when they bind the handler — is pinned by
    // the unit tests in packages/app/tests/widgets.test.ts and by every
    // journey below, whose READY gate only passes once the button is enabled.
    const html = await (await api.get(`/?doc=${encodeURIComponent(DOC)}`)).text();
    const deferred: readonly (readonly [string, RegExp])[] = [
      ["hr-meta-btn", /<button id="hr-meta-btn"[^>]*disabled/],
      ["hr-immersive-btn", /<button id="hr-immersive-btn"[^>]*disabled/],
      ["hr-immersive-exit", /<button id="hr-immersive-exit"[^>]*disabled/],
      ["hr-theme-select", /<select id="hr-theme-select"[^>]*disabled/],
    ];
    for (const [id, pattern] of deferred) {
      assert(pattern.test(html), `the served shell did not ship #${id} disabled`);
    }
  });

  test("should open on the meta button, show the empty state, and close on Esc", async () => {
    await startOn();
    await openPanel();
    const empty = await page.wait(EMPTY_VISIBLE);
    assert(empty === true, "the empty-state hint did not render for a doc with no meta");
    assertEq(await page.eval(CHIP_COUNT), 0, "chips for a meta-less doc");

    await page.key("Escape", "Escape", 27);
    const closed = await page.wait(PANEL_CLOSED);
    assert(closed === true, "Esc did not close the meta panel");

    // The #54-class regression: a hidden input that keeps DOM focus swallows the
    // next keydown through the editable guard — focus must have left the panel.
    const trapped = await page.eval(
      `document.querySelector('#hr-meta-panel').contains(document.activeElement)`,
    );
    assert(trapped === false, "focus stayed trapped inside the hidden panel");

    const errors = page.consoleErrors().filter((line) => !line.includes("ERR_ABORTED"));
    assert(errors.length === 0, `page errors during open/close: ${JSON.stringify(errors)}`);
  });

  test("should add a tag, persist it across reload, and remove it via the chip ×", async () => {
    await startOn();
    await openPanel();
    await page.type("#hr-meta-tag-input", "维修");
    await page.key("Enter", "Enter", 13);
    const chip = await page.wait(`(${CHIP_COUNT}) === 1`);
    assert(chip === true, "the tag chip never rendered");
    let http = await api.getJson(`${docApi(DOC)}/meta`);
    assertEq(tagsOf(http).join(","), "维修", "server tag list after add");

    // Persistence: a fresh boot re-reads meta when the panel opens.
    await page.reload();
    const back = await page.wait(`${READY} && ${PANEL_CLOSED}`, 25_000);
    assert(back === true, "the shell did not come back after reload");
    await openPanel();
    const kept = await page.wait(CHIP_HAS("维修"));
    assert(kept === true, "the tag did not survive the reload");

    await page.click("#hr-meta-tags li .meta-tag-remove");
    const gone = await page.wait(`(${CHIP_COUNT}) === 0`);
    assert(gone === true, "the chip stayed after the × click");
    http = await api.getJson(`${docApi(DOC)}/meta`);
    assertEq(tagsOf(http).length, 0, "server tag list after removal");
  });

  test("should write the source URL on Enter and clear it via the clear button", async () => {
    await startOn();
    await openPanel();
    await page.type("#hr-meta-source-input", "https://example.com/manual");
    await page.key("Enter", "Enter", 13);
    const link = await page.wait(LINK_HREF("https://example.com/manual"));
    assert(link === true, "the source link never rendered with the written href");
    let http = await api.getJson(`${docApi(DOC)}/meta`);
    assertEq(http["sourceUrl"], "https://example.com/manual", "server sourceUrl after set");

    await page.click("#hr-meta-source-clear");
    const cleared = await page.wait(LINK_HIDDEN);
    assert(cleared === true, "the link stayed visible after the clear button");
    const value = await page.eval(`document.querySelector('#hr-meta-source-input').value`);
    assertEq(value, "", "the source input kept text after the clear button");
    http = await api.getJson(`${docApi(DOC)}/meta`);
    assertEq(http["sourceUrl"], null, "server sourceUrl after clear");
  });

  test("should show an agent-side meta write live in the open panel via doc.meta SSE", async () => {
    await startOn();
    await openPanel();

    // The POST goes straight to the daemon; the reader only learns through SSE.
    const posted = await api.postJson(`${docApi(DOC)}/meta`, { addTags: ["agent-tag"] });
    assertEq(posted["changed"], true, "the agent-side post was rejected");

    const live = await page.wait(CHIP_HAS("agent-tag"), 10_000);
    assert(live === true, "the agent-side tag never landed in the open panel");
  });

  test("should drive the surface keyboard-only: Enter adds, Tab walks, Esc closes", async () => {
    await startOn();
    await openPanel();

    // Focus lands in the tag input on open — Enter writes the tag without a mouse.
    await page.type("#hr-meta-tag-input", "键盘");
    await page.key("Enter", "Enter", 13);
    const added = await page.wait(CHIP_HAS("键盘"));
    assert(added === true, "Enter did not write the typed tag");

    // Tab moves focus to another control inside the panel.
    await page.key("Tab", "Tab", 9);
    const moved = await page.wait(
      `document.querySelector('#hr-meta-panel').contains(document.activeElement) && document.activeElement !== document.querySelector('#hr-meta-tag-input')`,
    );
    assert(moved === true, "Tab did not move focus inside the panel");

    // Esc inside an editable control still closes the panel (the widget's own
    // keydown binding — the window-level intent path swallows editable Esc).
    await page.key("Escape", "Escape", 27);
    const closed = await page.wait(PANEL_CLOSED);
    assert(closed === true, "Esc inside the panel did not close it");
    const trapped = await page.eval(
      `document.querySelector('#hr-meta-panel').contains(document.activeElement)`,
    );
    assert(trapped === false, "focus stayed trapped inside the hidden panel");

    const errors = page.consoleErrors().filter((line) => !line.includes("ERR_ABORTED"));
    assert(
      errors.length === 0,
      `page errors during the keyboard journey: ${JSON.stringify(errors)}`,
    );
  });
});
