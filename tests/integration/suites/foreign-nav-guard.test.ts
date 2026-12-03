// D2 adversarial journey: a foreign document tries to navigate its own iframe
// out of the reader via meta refresh, target=_self links, and location=.
// Facts established against real Chrome and pinned here one by one:
//   - Cross-origin self-navigation never leaves: the reader shell's own
//     `frame-src 'self'` CSP vetoes it pre-commit (zero external hits). Chrome
//     reports the veto on the document as `securitypolicyviolation`, and the
//     frame lands on a chrome-error page — which does emit `load`. With network
//     off that load drives the reset; with network on the veto event itself
//     shows the blocked notice and re-mounts the doc.
//   - Same-origin self-navigation commits, but the opaque-origin initiator
//     gets no session cookie (SameSite=Strict), so it lands on a 401 dead
//     page. With network off, the app's load-credit gate resets src and
//     shows a banner; with network on it lets the nav through.
//   - With scripts off, Chrome never fires meta refresh at all.
//   - A parse-time location= (executed during the initial parse) supersedes
//     the initial pending load and consumes the mount credit — a one-hop
//     blind spot, but it can only land on a credentialless 401 dead page;
//     the evidence test pins it as observable-but-harmless.
//   - A re-mount's src write can be swallowed by the veto's own error-page
//     commit: while the chrome-error navigation is still in flight, a new
//     src write may never commit a navigation (the doc never parses, no veto
//     follows, and the frame still emits a load event for the error page).
//     Every committed self-nav does produce exactly one veto, so vetoes can
//     legitimately trail src writes — the bound must be read on the writes.
// `nav-target.html` is the beacon: it postMessages 'landed' only when it
// truly runs; the 401 dead page can never send it.
// Requires real Chrome (puppeteer-core); the whole suite skips without it,
// same convention as permissions-journey.

import { createServer, type Server } from "node:http";
import { writeFile } from "node:fs/promises";

import { afterAll, beforeAll, describe, test } from "vitest";

import { assert, assertEq } from "../harness/check.ts";
import { docPath } from "../harness/cli.ts";
import { launchBrowser, type Browser, type Page } from "../harness/chrome.ts";
import { chromeSkipReason, sandbox, type TestHome } from "../harness/env.ts";
import { connect, docApi, type Api } from "../harness/http.ts";
import { killAllTracked } from "../harness/proc.ts";
import { startServe, type Daemon } from "../harness/serve.ts";

const skip = chromeSkipReason();

const BLOCKED_COPY = "已阻止";

interface HitLog {
  readonly hits: string[];
  server: Server;
  port: number;
}

/** Miniature "outside world": records every request path it receives. */
const startExtSite = async (): Promise<HitLog> => {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<title>exfil</title><p>escaped</p>");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(typeof address === "object" && address !== null, "external test site failed to start");
  return { hits, server, port: address.port };
};

describe.skipIf(skip !== undefined)("foreign-nav-guard", () => {
  let home: TestHome;
  let daemon: Daemon;
  let api: Api;
  let browser: Browser;
  let page: Page;
  let ext: HitLog;

  const urlOf = (docId: string): string =>
    `http://127.0.0.1:${String(daemon.port)}/?doc=${encodeURIComponent(docId)}`;

  const writeDoc = async (name: string, template: string): Promise<void> => {
    await writeFile(
      docPath(home.ws, name),
      template.replaceAll("{{EXT}}", `http://127.0.0.1:${String(ext.port)}`),
      "utf8",
    );
  };

  const grant = async (docId: string, patch: Record<string, boolean>): Promise<void> => {
    const res = await api.post(`${docApi(docId)}/permissions`, patch);
    assertEq(res.status, 200, `granting ${docId} ${JSON.stringify(patch)} status`);
  };

  /** Wait until the foreign shell mounted: the iframe exists, visible, with src. */
  const waitFrame = async (): Promise<void> => {
    const ok = await page.wait(
      `(() => { const f = document.querySelector('#hr-foreign-frame'); return Boolean(f && !f.hidden && f.getAttribute('src')); })()`,
      20_000,
    );
    assert(ok === true, "foreign iframe did not mount");
  };

  /** Wait for the banner's blocked copy: evidence the reset fired with network off. */
  const waitBlocked = async (): Promise<void> => {
    const ok = await page.wait(
      `(() => { const el = document.querySelector('#hr-foreign-error'); return Boolean(el && el.textContent.includes(${JSON.stringify(BLOCKED_COPY)})); })()`,
      20_000,
    );
    assert(ok === true, "blocked banner did not appear after self-navigation");
  };

  const frameSrc = async (): Promise<string> => {
    const src = await page.eval(
      `(() => { const f = document.querySelector('#hr-foreign-frame'); return f ? f.getAttribute('src') : ''; })()`,
    );
    return typeof src === "string" ? src : "";
  };

  /**
   * The reader points the iframe at `info.frameUrl` (`/f/<22-char-cap>/<name>`)
   * directly instead of the `/s/` redirect — resets and mounts share this shape.
   */
  const frameUrlRe = (docName: string): RegExp =>
    new RegExp(`^/f/[A-Za-z0-9_-]{22}/${docName.replaceAll(".", "\\.")}$`);

  const errorText = async (): Promise<string> => {
    const err = await page.eval(
      `(() => { const el = document.querySelector('#hr-foreign-error'); return el ? el.textContent : ''; })()`,
    );
    return typeof err === "string" ? err : "";
  };

  /**
   * Beacon/probe collectors and the iframe load counter, installed as an
   * init script: it runs before any page or iframe script on every new
   * document, so parse-time postMessages and early load events can never
   * outrun the listeners (a post-navigate eval can, under load).
   * `__loads` counts only loads committed under a doc URL — the iframe's
   * initial about:blank load (src still null) is skipped, so the doc mount
   * is always load 1 and every doc-driven navigation adds exactly one.
   */
  const COLLECTOR_SOURCE = `(() => {
    window.__pp = [];
    window.__loads = 0;
    window.__vetoes = 0;
    window.__srcWrites = 0;
    window.addEventListener('message', (e) => {
      if (e.data === 'landed' || (typeof e.data === 'string' && e.data.startsWith('probe:'))) {
        window.__pp.push(e.data);
      }
    });
    // The frame-src veto lands on the document (never on the iframe): count
    // them here — each mounted copy of a self-navving doc produces exactly one.
    document.addEventListener('securitypolicyviolation', (e) => {
      if (e.effectiveDirective === 'frame-src') window.__vetoes += 1;
    });
    const attach = () => {
      const f = document.querySelector('#hr-foreign-frame');
      if (f && !f.__hrLc) {
        f.__hrLc = true;
        f.addEventListener('load', () => { if (f.getAttribute('src')) window.__loads += 1; });
        // src writes = mounts: the app re-mounts by writing the src attribute,
        // and a MutationObserver sees every write (same-value writes included).
        new MutationObserver((muts) => {
          for (const m of muts) if (m.attributeName === 'src') window.__srcWrites += 1;
        }).observe(f, { attributes: true });
      }
    };
    new MutationObserver(attach).observe(document, { childList: true, subtree: true });
    attach();
  })()`;

  const msgs = async (): Promise<string[]> => {
    const value = await page.eval(`Array.isArray(window.__pp) ? window.__pp : []`);
    return Array.isArray(value) ? (value as string[]) : [];
  };

  const loadCount = async (): Promise<number> => {
    const value = await page.eval(`typeof window.__loads === 'number' ? window.__loads : -1`);
    return typeof value === "number" ? value : -1;
  };

  const vetoCount = async (): Promise<number> => {
    const value = await page.eval(`typeof window.__vetoes === 'number' ? window.__vetoes : -1`);
    return typeof value === "number" ? value : -1;
  };

  const srcWrites = async (): Promise<number> => {
    const value = await page.eval(
      `typeof window.__srcWrites === 'number' ? window.__srcWrites : -1`,
    );
    return typeof value === "number" ? value : -1;
  };

  const waitMsg = async (prefix: string): Promise<void> => {
    const hit = await page.wait(
      `Array.isArray(window.__pp) && window.__pp.some((m) => m.startsWith(${JSON.stringify(prefix)}))`,
      20_000,
    );
    assert(hit === true, `expected page message never arrived: ${prefix}`);
  };

  beforeAll(async () => {
    home = sandbox("navguard");
    ext = await startExtSite();
    // Beacon: replies only when it truly runs. Granted scripts across the suite.
    await writeDoc(
      "nav-target.html",
      `<!DOCTYPE html><html><body><script>parent.postMessage('landed','*')</script></body></html>`,
    );
    // Meta refresh to same origin: a self-nav scheduled only after the first load.
    await writeDoc(
      "nav-meta.html",
      `<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0; url=/s/nav-target.html"></head><body>meta</body></html>`,
    );
    // Meta refresh cross-origin: proves the shell's frame-src 'self' vetoes first.
    await writeDoc(
      "nav-meta-xo.html",
      `<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0; url={{EXT}}/meta"></head><body>meta</body></html>`,
    );
    // Meta refresh same-origin with scripts OFF: Chrome suppresses refresh there.
    await writeDoc(
      "nav-meta-so.html",
      `<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0; url=/s/nav-target.html"></head><body>meta</body></html>`,
    );
    // target=_self link clicked after load: a post-load self-nav the credit gate sees.
    await writeDoc(
      "nav-self.html",
      `<!DOCTYPE html><html><body><a id="x" target="_self" href="/s/nav-target.html">x</a><script>addEventListener('load', () => setTimeout(() => document.getElementById('x').click(), 50));</script></body></html>`,
    );
    // location= triggered after load: same story.
    await writeDoc(
      "nav-loc.html",
      `<!DOCTYPE html><html><body><script>addEventListener('load', () => setTimeout(() => { location.href = '/s/nav-target.html'; }, 50));</script></body></html>`,
    );
    // Blind-spot evidence: location= executed during the initial parse supersedes
    // the still-pending initial load.
    await writeDoc(
      "nav-loc-early.html",
      `<!DOCTYPE html><html><body><script>parent.postMessage('probe:ran','*'); location.href = '/s/nav-target.html'; parent.postMessage('probe:assigned','*');</script></body></html>`,
    );
    // Cross-origin self-nav via location= with network granted: frame-src vetoes
    // it pre-commit, and the shell must surface the blocked notice itself.
    await writeDoc(
      "nav-loc-xo.html",
      `<!DOCTYPE html><html><body><script>addEventListener('load', () => setTimeout(() => { location.href = '{{EXT}}/loc-xo'; }, 50));</script></body></html>`,
    );
    // The storm doc: every mounted copy self-navigates cross-origin on load,
    // so an unbounded veto-driven re-mount loops ~17 writes/s; the window must
    // hold after the 3rd veto inside 10 s.
    await writeDoc(
      "nav-loop-xo.html",
      `<!DOCTYPE html><html><body><script>addEventListener('load', () => { location.href = '{{EXT}}/loop-xo'; });</script></body></html>`,
    );
    daemon = await startServe({ file: "nav-meta.html", workspace: home.ws, home: home.home });
    api = await connect(daemon.port, daemon.token);
    browser = await launchBrowser();
    page = await browser.open(daemon.url);
    await page.onNewDocument(COLLECTOR_SOURCE);
    // Beacon and self-nav docs need the scripts dimension to act; the network
    // dimension is set per test.
    await grant("nav-target.html", { scripts: true });
    await grant("nav-meta.html", { scripts: true });
    await grant("nav-meta-xo.html", { scripts: true });
    await grant("nav-self.html", { scripts: true });
    await grant("nav-loc.html", { scripts: true });
    await grant("nav-loc-early.html", { scripts: true });
    await grant("nav-loc-xo.html", { scripts: true });
    await grant("nav-loop-xo.html", { scripts: true });
  });

  afterAll(async () => {
    await browser.close();
    await daemon.stop();
    ext.server.close();
    await killAllTracked();
    home.cleanup();
  });

  test("should reset the frame and show a blocked banner when a meta refresh self-navigates same-origin with network off", async () => {
    await page.navigate(urlOf("nav-meta.html"));
    await waitFrame();
    await waitBlocked();
    const src = await frameSrc();
    assert(
      frameUrlRe("nav-meta.html").test(src),
      `src should have been reset to the /f/ frame URL, got ${src}`,
    );
  });

  test("should reset the frame when a target=_self link self-navigates same-origin with network off", async () => {
    await page.navigate(urlOf("nav-self.html"));
    await waitFrame();
    await waitBlocked();
    const src = await frameSrc();
    assert(frameUrlRe("nav-self.html").test(src), `src=${src}`);
  });

  test("should reset the frame when location= self-navigates same-origin with network off", async () => {
    await page.navigate(urlOf("nav-loc.html"));
    await waitFrame();
    await waitBlocked();
    const src = await frameSrc();
    assert(frameUrlRe("nav-loc.html").test(src), `src=${src}`);
  });

  test("should let a same-origin self-navigation commit in-frame with network on", async () => {
    await grant("nav-meta.html", { network: true });
    await page.navigate(urlOf("nav-meta.html"));
    await waitFrame();
    // The initial /s/ load and the meta-refresh nav both hit the counter:
    // >=2 means the nav committed unblocked.
    const settled = await page.wait(`window.__loads >= 2`, 20_000);
    assert(
      settled === true,
      `self-nav did not commit with network on (loads=${String(await loadCount())})`,
    );
    assertEq(await errorText(), "", "blocked banner must not appear with network on");
    const src = await frameSrc();
    assert(
      frameUrlRe("nav-meta.html").test(src),
      `src must not be rewritten with network on, got ${src}`,
    );
    // The landing is a 401 dead page (opaque initiator, no session cookie):
    // the beacon can never fire. Its load event already ran — a postMessage
    // from a live landing would have been queued to the parent ahead of that
    // same load, so by __loads >= 2 the beacon either arrived or never will.
    assertEq(
      (await msgs()).filter((m) => m === "landed").length,
      0,
      "self-nav landing ran the beacon script (expected a credentialless 401 page)",
    );
  });

  test("should see zero external hits when a meta refresh targets cross-origin (shell frame-src vetoes first)", async () => {
    const before = ext.hits.length;
    await page.navigate(urlOf("nav-meta-xo.html"));
    await waitFrame();
    // The veto's observable arrival is the blocked notice itself (network
    // off): once it shows, the attempted nav is over — hits staying at 0 is
    // the proof the request never left.
    await waitBlocked();
    assertEq(
      ext.hits.length - before,
      0,
      "a cross-origin self-nav reached the outside (shell frame-src should have vetoed)",
    );
  });

  test("should flag the frame-src veto and stay responsive when the doc self-navigates cross-origin with network on", async () => {
    await grant("nav-loc-xo.html", { network: true });
    const before = ext.hits.length;
    await page.navigate(urlOf("nav-loc-xo.html"));
    await waitFrame();
    await waitBlocked();
    const src = await frameSrc();
    assert(frameUrlRe("nav-loc-xo.html").test(src), `src=${src}`);
    assertEq(
      ext.hits.length - before,
      0,
      "a cross-origin self-nav reached the outside (shell frame-src should have vetoed)",
    );
    const live = await page.wait(
      `document.querySelector('#hr-conn')?.getAttribute('data-conn') === 'live'`,
      15_000,
    );
    assert(live === true, "the reader shell is unresponsive after the veto notice");
  });

  test("should bound the veto-driven re-mount loop and reset the window on a reader-driven reload", async () => {
    await grant("nav-loop-xo.html", { network: true });
    const before = ext.hits.length;
    await page.navigate(urlOf("nav-loop-xo.html"));
    await waitFrame();
    // The storm is real — every committed mount self-navigates once and
    // produces exactly one frame-src veto. But "one mount == one veto" does
    // not hold: a re-mount's src write racing the veto's own error-page commit
    // can be swallowed before the navigation ever commits (no parse, no
    // self-nav, no veto). The observable contract is the write bound instead:
    // at most `mount + 2` src writes per 10 s window.
    const ran = await page.wait(`window.__vetoes >= 1`, 20_000);
    assert(ran === true, `veto storm never ran (vetoes=${String(await vetoCount())})`);
    await waitBlocked();
    /**
     * Positive control for "the loop stopped": a synthetic frame-src veto
     * drives the real listener — it re-mounts iff the window still has
     * budget, so the first probe that produces no src write proves the cap
     * actively held. The re-mount write lands synchronously inside
     * dispatchEvent; the MutationObserver counter updates at the microtask
     * checkpoint, which one task-queue drain always crosses.
     */
    const probeHeld = async (): Promise<boolean> => {
      const held = await page.eval(`(async () => {
        const before = window.__srcWrites;
        document.dispatchEvent(new SecurityPolicyViolationEvent("securitypolicyviolation", {
          effectiveDirective: "frame-src",
          violatedDirective: "frame-src",
          blockedURI: "https://probe.invalid/veto",
          documentURI: location.href,
          originalPolicy: "frame-src 'self'",
          bubbles: true,
        }));
        await new Promise((resolve) => setTimeout(resolve, 0));
        return window.__srcWrites === before;
      })()`);
      return held === true;
    };
    /** Each probe spends one unit of window budget: three always fill it. */
    const probeUntilHeld = async (): Promise<void> => {
      for (let i = 0; i < 3; i += 1) {
        if (await probeHeld()) return;
      }
      assert(false, "the veto re-mount window never held");
    };
    // Once the window held, every write that could land already has: the
    // count is exactly mount + 2 re-mounts.
    await probeUntilHeld();
    const firstStormWrites = await srcWrites();
    assertEq(firstStormWrites, 3, "the veto re-mount loop was not bounded");
    const src = await frameSrc();
    assert(frameUrlRe("nav-loop-xo.html").test(src), `src=${src}`);
    assertEq(
      ext.hits.length - before,
      0,
      "a cross-origin self-nav reached the outside (shell frame-src should have vetoed)",
    );
    // A fresh document load by the reader (doc.changed via the file watcher)
    // resets the window: the tagged refresh write lands, the storm gets its
    // full bound again, and the same probe proves it stopped once more. The
    // window is filled within a few eval round-trips, so no expiry can slide
    // the budget between probes.
    await writeDoc(
      "nav-loop-xo.html",
      `<!DOCTYPE html><html><body><em>again</em><script>addEventListener('load', () => { location.href = '{{EXT}}/loop-xo-again'; });</script></body></html>`,
    );
    const refreshed = await page.wait(`window.__srcWrites > ${String(firstStormWrites)}`, 20_000);
    assert(
      refreshed === true,
      `the reader reload never re-mounted the frame (srcWrites=${String(await srcWrites())})`,
    );
    await probeUntilHeld();
    assertEq(
      await srcWrites(),
      firstStormWrites + 3,
      "the second storm was not bounded the same way",
    );
    const live = await page.wait(
      `document.querySelector('#hr-conn')?.getAttribute('data-conn') === 'live'`,
      15_000,
    );
    assert(live === true, "the reader shell is unresponsive after the re-mount hold");
  });

  test("should never fire a same-origin meta refresh when scripts are off", async () => {
    await page.navigate(urlOf("nav-meta-so.html"));
    await waitFrame();
    // The document's own load is the bound for "nothing happened": a meta
    // refresh is a parse-time construct — under scripts-off Chrome never
    // schedules it, so once the document loaded there is no pending trigger
    // left. A refresh that did fire would already have produced a second
    // load or a veto notice.
    const loaded = await page.wait(`window.__loads >= 1`, 20_000);
    assert(loaded === true, "the meta-refresh document never fired its load event");
    assertEq(await loadCount(), 1, "a self-nav load fired under scripts-off");
    assertEq(
      (await msgs()).filter((m) => m === "landed").length,
      0,
      "meta refresh somehow loaded the beacon with scripts off",
    );
    assertEq(await errorText(), "", "no self-nav means no blocked banner");
  });

  test("should land a parse-time location= only on a credentialless dead page when it steals the mount credit", async () => {
    await page.navigate(urlOf("nav-loc-early.html"));
    await waitFrame();
    await waitMsg("probe:assigned");
    // The superseding navigation's landing emits the (single) frame load —
    // the observable bound for "the dead page committed". A postMessage from
    // a live landing would be queued to the parent ahead of that same load,
    // so once it fires the beacon either arrived or never will.
    const landed = await page.wait(`window.__loads >= 1`, 20_000);
    assert(landed === true, "the superseding landing never emitted a frame load");
    // Known gap: the commit that supersedes the initial load emits no second
    // load, so the credit gate counts it as ours. But the landing is a
    // credentialless 401 — the beacon cannot fire, and the shell-side src
    // attribute was never rewritten.
    assertEq(
      (await msgs()).filter((m) => m === "landed").length,
      0,
      "blind-spot landing ran the beacon (it would have needed credentials)",
    );
    const src = await frameSrc();
    assert(frameUrlRe("nav-loc-early.html").test(src), `src=${src}`);
  });
});
