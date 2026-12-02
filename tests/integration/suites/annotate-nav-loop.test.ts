// G37 annotate-mode redirect loop, end-to-end in real Chrome against a real
// `hr serve`: a meta-refresh-0 page is pulled back by the nav guard and every
// pull-back re-mints a single-use token — the sliding-window counter must leave
// annotate mode, pin the notice and stop the token requests. Compliant pages
// must stay in annotate mode: one whose `load` waits on a slow subresource, a
// large slow-parsing page, and one that strips its own `?annotate=` query with
// replaceState. The accepted D89 limitation is pinned too: a parse-time
// `location=` escape that commits a sibling eats the navigation's credit and a
// parse-time `location.href = location.href` self-reload never commits — both
// keep annotate mode on (no annotation can land, nothing leaks) — while token
// requests stay bounded.
//
// Every assertion waits on an observable condition, never a wall clock:
// mints and sidecar GETs are counted on the network layer, iframe `load`
// events are counted in-page, the annotator's hello strictly precedes its
// sidecar fetch, and a held subresource provably parks the load event.
// The slow-subresource scenario is a request held by interception, the
// slow-parse scenario a small document under CDP CPU throttling — no
// multi-MB fixtures.
//
// Requires real Chrome (puppeteer-core); the whole suite skips without it.

import { writeFile } from "node:fs/promises";

import { afterAll, beforeAll, describe, test } from "vitest";

import { assert, assertEq } from "../harness/check.ts";
import { docPath } from "../harness/cli.ts";
import { launchBrowser, type Browser, type Page } from "../harness/chrome.ts";
import { chromeSkipReason, sandbox, until, type TestHome } from "../harness/env.ts";
import { connect, docApi, type Api } from "../harness/http.ts";
import { killAllTracked } from "../harness/proc.ts";
import { startServe, type Daemon } from "../harness/serve.ts";

const skip = chromeSkipReason();

const LOOP_SELF = "loop-self.html";
const LOOP_SIB = "loop-sib.html";
const SIBLING = "sibling.html";
const ESCAPE = "escape.html";
const SLOW = "slow.html";
const RELOAD_LOOP = "reload-loop.html";
const BIG = "big.html";
const REPLACE_STATE = "replace-state.html";
const FRAME = "#hr-foreign-frame";
const NOTICE = "这个页面在不断跳转，已退出批注模式";

// No <article> in any doc: everything classifies foreign, where the annotate
// button lives. Meta refresh fires only once the frame grants scripting — the
// annotate-mode sandbox provides it, and each pulled-back reload re-fires it.
const LOOP_SELF_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=loop-self.html"><title>loop self</title></head>
<body><main><p>Looping to itself forever.</p></main></body></html>`;

const LOOP_SIB_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=sibling.html"><title>loop sibling</title></head>
<body><main><p>Looping to a sibling.</p></main></body></html>`;

const SIBLING_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>sibling</title></head>
<body><main><p>A plain sibling.</p></main></body></html>`;

// location= during parse supersedes the pending navigation: the sibling commits
// on the annotate navigation's credit and never runs the annotator — the pure
// credit-eating escape (the D89 known limitation). scripts must be granted for
// the inline script to execute under the annotate CSP.
const ESCAPE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>escape</title></head>
<body><main><p>Parse-time escape.</p></main><script>location.href = "sibling.html";</script></body></html>`;

// A compliant page whose `load` waits on a subresource — held by request
// interception in the test, so the delayed-load ordering is produced on demand
// instead of through a multi-MB fixture.
const SLOW_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>slow</title></head>
<body><main><p>A slow-loading but compliant page.</p><img src="slow.png"></main></body></html>`;

// `location.href = location.href` during parse reloads the same URL forever:
// every navigation is superseded before committing — zero load events — so the
// mode stays on while token requests stay bounded at one. scripts must be
// granted for the inline script to execute.
const RELOAD_LOOP_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>reload loop</title></head>
<body><main><p>Parse-time self-reload.</p></main><script>location.href = location.href;</script></body></html>`;

// A slow-parsing compliant page — made slow by CDP CPU throttling in the test
// instead of megabytes of markup. The annotator's arrival (its sidecar GET) is
// the observable end of the parse.
const BIG_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>big</title></head>
<body><main><p>${"x".repeat(1024 * 1024)}</p></main></body></html>`;

// `history.replaceState` during parse strips the `?annotate=` query before the
// deferred annotator script runs — the annotator still arrives, so the mode
// stays. scripts must be granted for the inline script to execute.
const REPLACE_STATE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>replace state</title></head>
<body><main><p>Strips its own query.</p></main><script>history.replaceState({}, "", location.pathname);</script></body></html>`;

describe.skipIf(skip !== undefined)("annotate-nav-loop", () => {
  let home: TestHome;
  let daemon: Daemon;
  let api: Api;
  let browser: Browser;
  let page: Page;
  let sidecars: () => number;

  /**
   * Per-top-document probes: a fetch wrapper counts annotate token mints the
   * reader shell issues; a capturing load listener on the document counts
   * committed frame navigations (one `load` per iframe element per commit —
   * element loads capture to `document`, not `window` — and none for
   * superseded navigations). Both reset on every top navigation — per-test
   * zero.
   */
  const installProbes = async (): Promise<void> => {
    await page.onNewDocument(`(() => {
      window.__hrMints = 0;
      window.__hrFrameLoads = 0;
      document.addEventListener("load", (e) => {
        if (e.target && e.target.tagName === "IFRAME") window.__hrFrameLoads += 1;
      }, true);
      const origFetch = window.fetch.bind(window);
      window.fetch = function (input, init) {
        try {
          const url = typeof input === "string" ? input : input && input.url ? input.url : "";
          const method = (init && init.method) || (input && input.method) || "GET";
          if (method === "POST" && /\\/api\\/doc\\/[^/]+\\/annotate$/.test(url)) {
            window.__hrMints += 1;
          }
        } catch (e) { /* counting must never break the app */ }
        return origFetch(input, init);
      };
    })()`);
  };

  const mints = async (): Promise<number> => {
    const value: unknown = await page.eval("window.__hrMints");
    return typeof value === "number" ? value : -1;
  };

  const frameLoads = async (): Promise<number> => {
    const value: unknown = await page.eval("window.__hrFrameLoads");
    return typeof value === "number" ? value : -1;
  };

  const frameAttr = async (name: string): Promise<unknown> =>
    await page.eval(
      `(() => { const f = document.querySelector(${JSON.stringify(FRAME)}); return f ? f.getAttribute(${JSON.stringify(name)}) : "no-frame"; })()`,
    );

  const errorText = async (): Promise<unknown> =>
    await page.eval(
      `(() => { const e = document.querySelector("#hr-foreign-error"); return e ? e.textContent : "no-slot"; })()`,
    );

  const openDoc = async (docId: string): Promise<void> => {
    await page.navigate(
      `http://127.0.0.1:${String(daemon.port)}/?doc=${encodeURIComponent(docId)}`,
    );
    const ready = await page.wait(
      `(() => { const b = document.querySelector("#hr-annotate-btn"); const f = document.querySelector(${JSON.stringify(FRAME)}); return b && !b.hidden && f && f.getAttribute("src"); })()`,
      25_000,
    );
    assert(ready !== false, `annotate shell never mounted for ${docId}`);
  };

  const enterAnnotate = async (): Promise<void> => {
    const clicked = await page.eval(`(() => {
      const b = document.querySelector("#hr-annotate-btn");
      if (!b || b.hidden) return false;
      b.click();
      return true;
    })()`);
    assert(clicked === true, "annotate toggle missing or hidden");
  };

  const waitNotice = async (): Promise<void> => {
    const ok = await page.wait(
      `(() => { const e = document.querySelector("#hr-foreign-error"); return e && e.textContent === ${JSON.stringify(NOTICE)}; })()`,
      20_000,
    );
    assert(ok === true, "the loop-exit notice never appeared");
  };

  /**
   * Wait for `expected` cumulative frame `load` events. Every committed frame
   * navigation fires exactly one on the iframe element; superseded
   * navigations fire none. The frame runs an opaque origin — contentDocument
   * probes are impossible — so load events are the commit signal.
   */
  const waitFrameLoads = async (expected: number): Promise<void> => {
    const landed = await until(frameLoads, (n) => n >= expected, { timeoutMs: 20_000 });
    assert(
      landed >= expected,
      `fewer than ${String(expected)} frame loads landed (saw ${String(landed)})`,
    );
  };

  /**
   * Let the frame's initial about:blank commit land, then return the load
   * count — the baseline every subsequent commit delta is measured from.
   */
  const settleFrameLoads = async (): Promise<number> => {
    return await until(frameLoads, (n) => n >= 1, { timeoutMs: 20_000 });
  };

  /**
   * `openDoc` loads the doc in normal view: the iframe's about:blank commit
   * plus exactly one inert commit (scripts and meta refresh are blocked under
   * the restored sandbox="") make for a deterministic total of two.
   */
  const waitNormalViewSettled = async (): Promise<void> => {
    await waitFrameLoads(2);
  };

  /** Wait until the annotator's hello has landed — its sidecar GET is the observable signal. */
  const waitHello = async (baseline: number): Promise<void> => {
    const seen = await until(sidecars, (n) => n >= baseline + 1, { timeoutMs: 20_000 });
    assert(seen >= baseline + 1, "the annotator's hello never arrived");
  };

  /** The post-exit shell: permission sandbox restored, plain doc URL, toggle off, reader responsive. */
  const assertExited = async (docId: string, sandbox: string): Promise<void> => {
    assertEq(await frameAttr("sandbox"), sandbox, "frame sandbox after the exit");
    const src = await frameAttr("src");
    assert(
      typeof src === "string" && src.includes(docId) && !src.includes("annotate="),
      `frame src should be the plain doc URL: ${String(src)}`,
    );
    const on = await page.eval(
      `(() => { const b = document.querySelector("#hr-annotate-btn"); return b && b.getAttribute("data-on"); })()`,
    );
    assertEq(on, "false", "annotate toggle should be off after the exit");
    const responsive = await page.eval(
      `(() => { const banner = document.querySelector("#hr-foreign"); const b = document.querySelector("#hr-annotate-btn"); return !!banner && !!b; })()`,
    );
    assert(responsive === true, "the reader shell is gone or unresponsive");
  };

  /** The still-annotating shell: minted frame URL, allow-scripts sandbox, toggle on, no notice. */
  const assertAnnotating = async (): Promise<void> => {
    const src = await frameAttr("src");
    assert(
      typeof src === "string" && src.includes("annotate="),
      `the annotate frame URL is gone — a false exit happened: ${String(src)}`,
    );
    assertEq(await frameAttr("sandbox"), "allow-scripts", "the annotate sandbox dropped");
    const on = await page.eval(
      `(() => { const b = document.querySelector("#hr-annotate-btn"); return b && b.getAttribute("data-on"); })()`,
    );
    assertEq(on, "true", "the annotate toggle flipped off");
    const notice = await page.eval(
      `(() => { const e = document.querySelector("#hr-foreign-error"); return e && e.textContent; })()`,
    );
    assert(notice !== NOTICE, "the loop-exit notice appeared while annotate mode stayed on");
  };

  beforeAll(async () => {
    home = sandbox("annotate-nav-loop");
    await writeFile(docPath(home.ws, LOOP_SELF), LOOP_SELF_HTML, "utf8");
    await writeFile(docPath(home.ws, LOOP_SIB), LOOP_SIB_HTML, "utf8");
    await writeFile(docPath(home.ws, SIBLING), SIBLING_HTML, "utf8");
    await writeFile(docPath(home.ws, ESCAPE), ESCAPE_HTML, "utf8");
    await writeFile(docPath(home.ws, SLOW), SLOW_HTML, "utf8");
    await writeFile(docPath(home.ws, "slow.png"), Buffer.alloc(256));
    await writeFile(docPath(home.ws, RELOAD_LOOP), RELOAD_LOOP_HTML, "utf8");
    await writeFile(docPath(home.ws, BIG), BIG_HTML, "utf8");
    await writeFile(docPath(home.ws, REPLACE_STATE), REPLACE_STATE_HTML, "utf8");
    daemon = await startServe({ file: LOOP_SELF, workspace: home.ws, home: home.home });
    api = await connect(daemon.port, daemon.token);
    browser = await launchBrowser();
    page = await browser.open("about:blank");
    await installProbes();
    sidecars = page.countRequests("sidecar");
    await page.navigate(daemon.url); // the token bootstrap installs the probes + the auth cookie
  });

  afterAll(async () => {
    await browser.close();
    await daemon.stop();
    await killAllTracked();
    home.cleanup();
  });

  test("should exit annotate mode within three pull-backs on a meta-refresh loop to itself", async () => {
    await openDoc(LOOP_SELF);
    await enterAnnotate();
    await waitNotice();
    assertEq(await mints(), 3, "enter + two re-mints; the third pull-back exits without minting");
    await assertExited(LOOP_SELF, "");
    // The notice is written by the nav guard itself — ordered after every
    // nav-blocked write — and the restored sandbox="" makes the doc inert
    // (its own meta refresh can never fire again), so nothing can overwrite
    // it. The held notice is asserted on the settled shell.
    assertEq(await errorText(), NOTICE, "the looping page overwrote the loop-exit notice");
  });

  test("should exit annotate mode on a meta-refresh loop to a sibling", async () => {
    await openDoc(LOOP_SIB);
    await enterAnnotate();
    await waitNotice();
    assertEq(await mints(), 3, "enter + two re-mints; the third pull-back exits without minting");
    await assertExited(LOOP_SIB, "");
    assertEq(await errorText(), NOTICE, "the looping page overwrote the loop-exit notice");
  });

  test("should keep annotate mode when a parse-time escape eats the navigation's credit", async () => {
    const res = await api.post(`${docApi(ESCAPE)}/permissions`, { scripts: true });
    assertEq(res.status, 200, "scripts grant for the escape doc");
    const sidecarsBefore = sidecars();
    const sibNavs = page.countRequests(SIBLING);
    await openDoc(ESCAPE);
    // Normal view runs the granted scripts too, so the sibling commit already
    // happens here; wait until that view has settled before entering annotate.
    await waitNormalViewSettled();
    const loadsBefore = await frameLoads();
    const sibBefore = sibNavs();
    await enterAnnotate();
    // D89 known limitation: the sibling's commit consumes the navigation's
    // credit — one post-click sibling request, one more commit, no pull-back
    // and no annotator hello (nothing leaks; the user can toggle off).
    const committed = await until(sibNavs, (n) => n >= sibBefore + 1, { timeoutMs: 20_000 });
    assert(committed >= sibBefore + 1, "the escape never navigated to the sibling");
    await waitFrameLoads(loadsBefore + 1);
    await assertAnnotating();
    assertEq(await mints(), 1, "the credit-eating escape never triggers a re-mint");
    assertEq(await frameLoads(), loadsBefore + 1, "exactly one commit consumed the credit");
    assertEq(sidecars() - sidecarsBefore, 0, "the sibling never ran the annotator");
  });

  test("should stay in annotate mode on a compliant page with a slow subresource", async () => {
    const hold = await page.holdRequests("slow.png");
    const sidecarsBefore = sidecars();
    await openDoc(SLOW);
    const loadsBefore = await settleFrameLoads();
    try {
      await enterAnnotate();
      // The img request precedes the deferred annotator, so the landed hello
      // proves the load event is still parked on the held subresource.
      await waitHello(sidecarsBefore);
      await assertAnnotating();
      assertEq(
        await frameLoads(),
        loadsBefore,
        "a load event fired while the subresource was held",
      );
      assertEq(await mints(), 1, "a compliant page never re-mints");
    } finally {
      await hold.release();
    }
    await waitFrameLoads(loadsBefore + 1);
    await assertAnnotating();
    assertEq(await mints(), 1, "the released load must not trigger a pull-back re-mint");
  });

  test("should stay in annotate mode on a large slow-parsing page", async () => {
    const sidecarsBefore = sidecars();
    await openDoc(BIG);
    await waitNormalViewSettled();
    await page.throttleCpu(6);
    try {
      const loadsBefore = await frameLoads();
      await enterAnnotate();
      // ~1 MB under 6x CPU throttle: the annotator's hello lands long after
      // any proof-deadline would have fired — D89 has none, so the mode stays.
      await waitHello(sidecarsBefore);
      await waitFrameLoads(loadsBefore + 1);
      await assertAnnotating();
      assertEq(await mints(), 1, "a compliant page never re-mints");
    } finally {
      await page.throttleCpu(1);
    }
  });

  test("should stay in annotate mode when the page strips its annotate query", async () => {
    const res = await api.post(`${docApi(REPLACE_STATE)}/permissions`, { scripts: true });
    assertEq(res.status, 200, "scripts grant for the replaceState doc");
    const sidecarsBefore = sidecars();
    await openDoc(REPLACE_STATE);
    await waitNormalViewSettled();
    const loadsBefore = await frameLoads();
    await enterAnnotate();
    // history.replaceState removes `?annotate=` before the deferred annotator
    // reads it — harmless under D89: the hello needs nothing from the URL.
    // The annotator only exists in the annotate-served document, so its
    // landed hello is itself the commit's ordering anchor.
    await waitHello(sidecarsBefore);
    await waitFrameLoads(loadsBefore + 1);
    await assertAnnotating();
    assertEq(await mints(), 1, "a compliant page never re-mints");
    assertEq(await frameLoads(), loadsBefore + 1, "exactly one commit — no pull-back, no reload");
  });

  test("should keep annotate mode with bounded mints when a parse-time self-reload never commits", async () => {
    const res = await api.post(`${docApi(RELOAD_LOOP)}/permissions`, { scripts: true });
    assertEq(res.status, 200, "scripts grant for the reload-loop doc");
    const sidecarsBefore = sidecars();
    const navs = page.countRequests(`${RELOAD_LOOP}?annotate`);
    await openDoc(RELOAD_LOOP);
    // Scripts are granted, so the self-reload loop already spins in normal
    // view — superseded navigations never commit, so the only load ever seen
    // is the iframe's initial about:blank.
    const loadsBefore = await settleFrameLoads();
    const before = navs();
    await enterAnnotate();
    // The other half of the D89 limitation: every parse-time self-reload
    // issues a fresh request carrying the annotate URL and every one is
    // superseded before committing — zero load events, no hello, mode stays.
    const grown = await until(navs, (n) => n >= before + 3, { timeoutMs: 20_000 });
    assert(grown >= before + 3, "the self-reload loop stopped spinning");
    await assertAnnotating();
    assertEq(await mints(), 1, "the self-reload loop must not mint tokens repeatedly");
    assertEq(await frameLoads(), loadsBefore, "a superseded navigation fired a load event");
    assertEq(sidecars() - sidecarsBefore, 0, "no annotator ever arrived");
    const more = await until(navs, (n) => n >= grown + 3, { timeoutMs: 20_000 });
    assert(more >= grown + 3, "the self-reload loop stopped spinning");
    assertEq(await mints(), 1, "the self-reload loop minted again while spinning");
  });
});
