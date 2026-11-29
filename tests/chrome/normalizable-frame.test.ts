// This layer runs the `/f/` serve of a normalizable document on real Chrome:
// `page/index.html` (one `<article>` without ids → normalizable) is embedded
// through the same `<iframe sandbox="">` shell the reader's foreign widget
// mounts. Its same-directory assets (image, stylesheet, font) must actually
// load inside the opaque origin while the document's own `<script>` stays
// dead — that is the behavior issue #86 broke.
//
// Oracles: `img.naturalWidth`, `getComputedStyle`, `document.fonts.check`
// inside the frame (CDP reaches the opaque-origin context the parent's
// same-origin rules cannot), plus the browser-side request ledger — asset
// fetches must return 200 under `/f/<cap>/` and no fetch outside `/f/`
// may complete (CSP-cancelled ones surface as `requestfailed`).
//
// Skip contract: same as export-foreign-chrome — no Chrome or
// HREADER_SKIP_CHROME=1 prints SKIPPED + reason and skips (never silent).

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { launch, type Browser, type Frame, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { skipLineOf, skipReasonOf } from "../../packages/cli/src/commands/print-skip.ts";
import { nodePatchDeps } from "../../packages/core/src/io/node-fs.ts";
import { startServer, type RunningServer } from "../../packages/core/src/server/server.ts";
import { nodeStyleDeps } from "../../packages/core/src/style/index.ts";
import { killPid, registerChild } from "../leak-guard/registry.ts";

const SYSTEM_CHROME = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
];

const chromeFoundOf = (): string | undefined => {
  const override = process.env["HREADER_CHROME"];
  if (override !== undefined && override !== "") {
    return existsSync(override) ? override : undefined;
  }
  return SYSTEM_CHROME.find((path) => existsSync(path));
};

const SKIP_REASON = skipReasonOf({ ...process.env, CHROME_BIN: chromeFoundOf() ?? "" });
if (SKIP_REASON !== null) process.stdout.write(skipLineOf(SKIP_REASON));

// ---- minimal real-PNG encoder (same shape as export-foreign-chrome) ----

const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

const crc32Of = (bytes: Uint8Array): number => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

const chunkOf = (type: string, data: Uint8Array): Uint8Array => {
  const out = new Uint8Array(8 + data.length + 4);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32Of(out.subarray(4, 8 + data.length)));
  return out;
};

const pngEncode = (
  width: number,
  height: number,
  rgb: readonly [number, number, number],
): Buffer => {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // depth
  ihdr[9] = 2; // truecolor
  const raw = new Uint8Array(height * (1 + 3 * width));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + 3 * width);
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x += 1) raw.set(rgb, row + 1 + 3 * x);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunkOf("IHDR", ihdr),
    chunkOf("IDAT", deflateSync(raw)),
    chunkOf("IEND", new Uint8Array()),
  ]);
};

/**
 * A real minimal TrueType face ("HRT", one box glyph), generated offline and
 * verified against Chrome's OTS: a font that parses is required for
 * `document.fonts.check` — a bogus payload never leaves "unloaded".
 */
const TTF_BASE64 =
  "AAEAAAAKAIAAAwAgT1MvMlLKUkkAAACsAAAATmNtYXAACwBTAAAA/AAAACxnbHlmEeo3yAAAASgAAAAYaGVhZGEHQ6EAAAFAAAAANmhoZWEDIgEuAAABeAAAACRobXR4AfQAAAAAAZwAAAAEbG9jYQAAAAwAAAGgAAAABG1heHAAAwAFAAABpAAAACBuYW1lBlQWOAAAAcQAAAB2cG9zdP+fADIAAAI8AAAAIAAAAfQBkAAFAAACigK8AAAAjAKKArwAAAHgADIA+gAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAABIUkRSAEAAIAAgAyD/OAAAAyAAyAAAAAAAAQADAAEAAAAMAAQAIAAAAAQABAABAAAAIP//AAAAIP///+AAAQAAAAAAAQAAAAAB9AK8AAMAADEhESEB9P4MArwAAQAAAAEAAAPy0b1fDzz1AAAD6AAAAAAAAAAAAAAAAAAAAAAAAAAAAfQCvAAAAAgAAgAAAAAAAAABAAADIP84AAAB9AAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQH0AAAAAAAMAAEAAAABAAQAAQAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAEADYAAwABBAkAAQAGAAAAAwABBAkAAgAOAAYAAwABBAkABAAWABQAAwABBAkABgAWACoASABSAFQAUgBlAGcAdQBsAGEAcgBIAFIAVAAgAFIAZQBnAHUAbABhAHIASABSAFQALQBSAGUAZwB1AGwAYQByAAAAAwAAAAAAAP+cADIAAAAAAAAAAAAAAAAAAAAAAAAAAA==";

// ---- fixture workspace: a normalizable page plus same-directory assets ----

const PAGE_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="assets/s.css">
<link rel="stylesheet" href="https://unused.invalid/never.css">
<script>
  document.documentElement.setAttribute("data-pwned", "1");
  fetch("https://beacon.invalid/x.png");
</script>
</head><body><article>
<h1>fixture</h1>
<div id="styled">styled box</div>
<img id="a" src="assets/a.png">
<p id="fontprobe">probe</p>
</article></body></html>`;

const STYLE_CSS = `@font-face { font-family: "HRT"; src: url("hrt.ttf") format("truetype"); }
#styled { width: 200px; height: 40px; background-image: url("b.png"); }
#fontprobe { font-family: "HRT", sans-serif; }
`;

interface Box {
  readonly root: string;
  readonly ws: string;
  readonly home: string;
}

const seedOf = (root: string): Box => {
  const ws = join(root, "ws");
  const home = join(root, "home");
  mkdirSync(join(ws, "page", "assets"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(ws, "page", "index.html"), PAGE_HTML);
  writeFileSync(join(ws, "page", "assets", "s.css"), STYLE_CSS);
  writeFileSync(join(ws, "page", "assets", "a.png"), pngEncode(16, 16, [0x00, 0x80, 0x00]));
  writeFileSync(join(ws, "page", "assets", "b.png"), pngEncode(24, 24, [0x00, 0x00, 0x80]));
  writeFileSync(join(ws, "page", "assets", "hrt.ttf"), Buffer.from(TTF_BASE64, "base64"));
  return { root, ws, home };
};

// ---- minimal HTTP client: just enough to follow /s/ -> /f/ ----

interface Entry {
  readonly status: number;
  readonly location: string | undefined;
}

const getOf = (port: number, path: string, token: string): Promise<Entry> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        headers: { cookie: `hr=${token}` },
        timeout: 4000,
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          const location = res.headers.location;
          resolve({
            status: res.statusCode ?? 0,
            location: typeof location === "string" ? location : undefined,
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("HTTP request timed out"));
    });
    req.on("error", reject);
    req.end();
  });

const CHROME_ARGS: readonly string[] = [
  "--disable-gpu",
  "--no-sandbox",
  "--no-first-run",
  "--disable-extensions",
  "--remote-allow-origins=*",
];

const frameOf = (page: Page): Frame | undefined =>
  page.frames().find((frame) => frame.url().includes("/f/"));

/** Poll inside the matching frame until the expression is truthy or the deadline passes. */
const frameWait = async (page: Page, expression: string, timeoutMs = 20_000): Promise<unknown> => {
  const wrapped = `(() => { try { return (${expression}); } catch (error) { return false; } })()`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const frame = frameOf(page);
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    if (frame === undefined) {
      // The iframe navigation is asynchronous — keep polling for it to appear.
      await new Promise((resolve) => setTimeout(resolve, 60));
      continue;
    }
    try {
      const handle = await frame.waitForFunction(wrapped, {
        polling: 60,
        timeout: remaining,
      });
      const value: unknown = await handle.jsonValue();
      await handle.dispose();
      return value;
    } catch {
      // Context destroyed mid-navigation or a transient disconnect: retry until the deadline.
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }
};

describe.skipIf(SKIP_REASON !== null)("normalizable document in the iframe shell", () => {
  let server: RunningServer | undefined;
  let browser: Browser | undefined;
  let page: Page | undefined;
  let frameUrl = "";
  let box: Box | undefined;
  const requests: string[] = [];
  const failed = new Set<string>();
  const responses: { url: string; status: number }[] = [];

  beforeAll(async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hr-norm-chrome-")));
    box = seedOf(root);
    server = await startServer(
      { workspace: box.ws, port: 0, home: box.home, docId: "page/index.html", appDir: "" },
      { patch: nodePatchDeps, style: nodeStyleDeps(box.ws), now: Date.now },
    );
    const entry = await getOf(
      server.port,
      `/s/${encodeURIComponent("page/index.html")}`,
      server.token,
    );
    expect(entry.status).toBe(302);
    frameUrl = `http://127.0.0.1:${String(server.port)}${entry.location ?? ""}`;

    const bin = chromeFoundOf();
    if (bin === undefined) throw new Error("no Chrome binary");
    browser = await launch({
      executablePath: bin,
      headless: true,
      args: [...CHROME_ARGS],
      timeout: 30_000,
    });
    const proc = browser.process();
    if (proc !== null) {
      registerChild(proc, { group: process.platform !== "win32", tag: "chrome" });
    }
    page = await browser.newPage();
    page.on("request", (request) => {
      requests.push(request.url());
    });
    page.on("requestfailed", (request) => {
      failed.add(request.url());
    });
    page.on("response", (response) => {
      responses.push({ url: response.url(), status: response.status() });
    });
    // The reader shell for a normalizable doc: the foreign widget mounts an
    // iframe with an empty sandbox attribute — the tightest possible cage.
    // The embedder must sit on the server origin: the served CSP's
    // `frame-ancestors 'self'` refuses any other parent (about:blank is
    // opaque and would fail the check), so the shell rides on /healthz.
    await page.goto(`http://127.0.0.1:${String(server.port)}/healthz`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    await page.evaluate(
      `document.body.innerHTML = '<iframe sandbox="" src=${JSON.stringify(frameUrl)} width="800" height="600"></iframe>'`,
    );
  }, 60_000);

  afterAll(async () => {
    const proc = browser?.process() ?? null;
    await browser?.close().catch(() => undefined);
    if (proc !== null && proc.exitCode === null && proc.signalCode === null) {
      killPid(proc.pid ?? -1, process.platform !== "win32");
    }
    await server?.close();
    if (box !== undefined) rmSync(box.root, { recursive: true, force: true });
  });

  it("should load every same-directory asset when the normalizable doc is framed", async () => {
    expect(page).toBeDefined();
    if (page === undefined) throw new Error("no page");
    const loaded = await frameWait(page, `document.readyState === "complete"`, 25_000);
    expect(loaded).toBe(true);
    const frame = frameOf(page);
    expect(frame).toBeDefined();
    if (frame === undefined) throw new Error("no /f/ frame");

    // Every same-directory asset came back 200 from /f/ — the browser-side
    // ledger, since CSP-blocked fetches never produce a response.
    const fDir = frameUrl.slice(0, frameUrl.lastIndexOf("/"));
    const okFor = (path: string) =>
      responses.some((entry) => entry.url === `${fDir}/assets/${path}` && entry.status === 200);
    for (const path of ["s.css", "a.png", "b.png", "hrt.ttf"]) {
      expect(okFor(path), path).toBe(true);
    }

    // Image decoded, stylesheet rule applied, web font usable.
    expect(await frame.evaluate(`document.querySelector("#a").naturalWidth`)).toBe(16);
    expect(await frame.evaluate(`getComputedStyle(document.querySelector("#styled")).width`)).toBe(
      "200px",
    );
    expect(await frameWait(page, `document.fonts.check('16px "HRT"')`, 15_000)).toBe(true);
  });

  it("should keep the document script inert and no request outside /f/ when the doc is sandboxed", async () => {
    expect(page).toBeDefined();
    if (page === undefined) throw new Error("no page");
    const frame = frameOf(page);
    expect(frame).toBeDefined();
    if (frame === undefined) throw new Error("no /f/ frame");
    expect(server).toBeDefined();
    if (server === undefined) throw new Error("no server");

    // script-src 'none' + the bare sandbox: the inline script is inert — no
    // DOM marker, and its beacon fetch was never even attempted.
    expect(await frame.evaluate(`document.documentElement.getAttribute("data-pwned")`)).toBeNull();
    expect(requests.some((url) => url.includes("beacon.invalid"))).toBe(false);

    // CSP-cancelled fetches still surface as `request` events (dispatched,
    // then `requestfailed` with a csp failure): what must not happen is a
    // completed fetch outside /f/. The shell page on /healthz and the
    // browser's own favicon lookup are the only benign non-/f/ entries.
    const fPrefix = `http://127.0.0.1:${String(server.port)}/f/`;
    const allowed = new Set([
      `http://127.0.0.1:${String(server.port)}/healthz`,
      `http://127.0.0.1:${String(server.port)}/favicon.ico`,
    ]);
    const escaped = requests.filter(
      (url) => !url.startsWith(fPrefix) && !allowed.has(url) && !failed.has(url),
    );
    expect(escaped).toEqual([]);
    expect(failed.has("https://unused.invalid/never.css")).toBe(true);
  });
});
