// The end-to-end shape on real Chrome: the BUILT unpacked extension is
// installed via CDP (`browser.installExtension` — branded Chrome ≥137 ignores
// `--load-extension`), talks to the REAL `hr native-host` through Chrome's own
// stdio framing, and a capture driven inside the service worker lands real
// bytes under a temp workspace. The manifest the test installs is produced by
// the real `hr install-browser-host` run, then copied into the spawned
// profile's `NativeMessagingHosts/` (where Chrome reads per-user hosts).
//
// Asserted end to end: index.html lands under `web/<slug>/`; every fetched
// asset's bytes are byte-identical to what origin B served; the stored html
// has no live `http://127.0.0.1` reference for a fetched asset and no
// `<script`/`<iframe`/SMIL — while the stylesheet link, inline `<style>` with
// its @font-face declarations (a `data:` font stays inline), `style`
// attributes, declarative shadow DOM and the form all land (issue #87);
// `hr meta --json` reports `createdBy: "clipper"` and the page URL as
// `sourceUrl`; and opening the saved doc through `hr serve` renders the kept
// styles (computed outline, a real loaded webfont, shadow content) inside the
// `/f/` frame with zero requests to either origin.
//
// Skip contract: no Chrome, HREADER_SKIP_CHROME=1, an installExtension
// failure, a service worker that never appears, or a missing `<all_urls>`
// grant all print SKIPPED + reason — never a silent pass.
//
// Grant note: the shipped manifest keeps <all_urls> under
// optional_host_permissions, but `chrome.permissions.request` requires a user
// gesture and its prompt is outside automation's reach (CDP has no
// extension-host-permission method; seeded Preferences get rewritten at
// install). The test therefore installs a COPY of the built dist whose
// manifest adds `host_permissions: ["<all_urls>"]` — the same `key` pins the
// same extension id, the grant lands silently at install, and the capture
// path under test is byte-identical.

import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import puppeteer, { TargetType, type Browser, type WebWorker } from "puppeteer-core";
import { afterAll, describe, expect, it } from "vitest";

import { skipLineOf, skipReasonOf } from "../../packages/cli/src/commands/print-skip.ts";
import { EXTENSION_ID } from "../../packages/cli/src/native-host/extension-id.ts";
import { runCli } from "../../packages/cli/tests/harness.ts";
import { balancedNestedHtml, nestedTagHtml } from "../adversarial/html-malformed.ts";
import { registerChild } from "../leak-guard/registry.ts";

const CLI_MAIN = fileURLToPath(new URL("../../packages/cli/src/main.ts", import.meta.url));
const EXT_PKG = fileURLToPath(new URL("../../packages/browser-extension", import.meta.url));
const EXT_DIST = join(EXT_PKG, "dist");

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

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const SKIP_REASON = skipReasonOf({ ...process.env, CHROME_BIN: chromeFoundOf() ?? "" });
if (SKIP_REASON !== null) process.stdout.write(skipLineOf(SKIP_REASON));

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const PNG_ALT = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]);
const FONT = new Uint8Array([0x77, 0x4f, 0x46, 0x46, 0x00, 0x01]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x03]);

// A real (public-domain Ahem) TrueType font: `document.fonts.check` only goes
// true for bytes the browser can actually load, so the fixture cannot fake it.
const AHEM = new Uint8Array(readFileSync(fileURLToPath(new URL("./ahem.ttf", import.meta.url))));
const AHEM_B64 = Buffer.from(AHEM).toString("base64");

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const rootOf = (tag: string): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), tag)));
  dirs.push(root);
  return root;
};

interface Site {
  readonly url: string;
  readonly hits: string[];
  readonly close: () => Promise<void>;
}

const siteOf = async (
  handler: (url: string) => { type: string; body: Uint8Array } | undefined,
): Promise<Site> => {
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = String(req.url);
    hits.push(url);
    const reply = handler(url);
    if (reply === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": reply.type });
    res.end(reply.body);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("site did not bind");
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
};

const manifestSourceOf = (home: string): string =>
  process.platform === "darwin"
    ? join(
        home,
        "Library",
        "Application Support",
        "Google",
        "Chrome",
        "NativeMessagingHosts",
        "app.hreader.capture.json",
      )
    : join(home, ".config", "google-chrome", "NativeMessagingHosts", "app.hreader.capture.json");

const pageOf = (originB: string): string => `<!doctype html>
<html><head><title>Clip 页</title>
<link rel="stylesheet" href="${originB}/s.css">
<style>
@font-face { font-family: CapAsset; src: url("${originB}/f.ttf"); }
@font-face { font-family: CapData; src: url("data:font/ttf;base64,${AHEM_B64}"); }
</style>
<script>window.hrProbe = 1;</script>
</head><body>
<p class="cap-marker" style="letter-spacing: 9px">正文 hello</p>
<cap-host><template shadowrootmode="open"><style>.in-shadow { color: rgb(1,2,3) }</style><span class="in-shadow">shadow-text</span></template></cap-host>
<form><input name="q" value="keepme"></form>
<img src="${originB}/i.png">
<img src="${originB}/src.png" srcset="${originB}/src.png 1x, ${originB}/i.png 2x">
<iframe src="${originB}/frame.html"></iframe>
<svg><animate attributeName="href" values="javascript:x"></animate><circle/></svg>
</body></html>`;

/** Single-<article> page: classified normalizable — under #86 its own assets also load under /f/. */
const articlePageOf = (originB: string): string => `<!doctype html>
<html><head><link rel="stylesheet" href="${originB}/s.css"></head>
<body><article class="cap-marker"><p>art</p></article></body></html>`;

/** The slice of the /f/ frame's DOM the render assertions read (no DOM lib in this config). */
interface FrameElement {
  readonly textContent: string | null;
  readonly shadowRoot: {
    readonly textContent: string | null;
    querySelector(selector: string): FrameElement | null;
  } | null;
  getAttribute(name: string): string | null;
}

interface FrameDocument {
  querySelector(selector: string): FrameElement | null;
  readonly fonts: {
    readonly ready: Promise<unknown>;
    load(family: string): Promise<unknown>;
    check(family: string): boolean;
  };
}

interface FrameGlobal {
  readonly document: FrameDocument;
  getComputedStyle(element: FrameElement | null): {
    readonly outlineStyle: string;
    readonly color: string;
  };
}

describe("browser extension on real Chrome", () => {
  it("should capture a live page through the real native host", async () => {
    const chromePath = chromeFoundOf();
    if (SKIP_REASON !== null) {
      say(`SKIPPED: ${SKIP_REASON}`);
      return;
    }
    if (chromePath === undefined) {
      say("SKIPPED: no Chrome binary found");
      return;
    }

    const originB = await siteOf((url) => {
      switch (url) {
        case "/i.png":
          return { type: "image/png", body: PNG };
        case "/src.png":
          return { type: "image/png", body: PNG_ALT };
        case "/f.woff":
          return { type: "font/woff", body: FONT };
        case "/f.ttf":
          return { type: "font/ttf", body: AHEM };
        case "/s.css":
          return {
            type: "text/css",
            body: new TextEncoder().encode(
              `@import "/i2.css";\nbody { list-style: url("/f.woff"); }\n` +
                `.cap-marker { outline-style: dashed; font-family: CapAsset; }\n`,
            ),
          };
        case "/i2.css":
          return {
            type: "text/css",
            body: new TextEncoder().encode(`p { background: url("/g.gif"); }\n`),
          };
        case "/g.gif":
          return { type: "image/gif", body: GIF };
        case "/frame.html":
          return { type: "text/html", body: new TextEncoder().encode("<p>frame</p>") };
        default:
          return undefined;
      }
    });
    const originA = await siteOf((url) =>
      url === "/page.html"
        ? { type: "text/html", body: new TextEncoder().encode(pageOf(originB.url)) }
        : url === "/article.html"
          ? {
              type: "text/html",
              body: new TextEncoder().encode(articlePageOf(originB.url)),
            }
          : url === "/deep.html"
            ? {
                type: "text/html",
                // The corpus's two depth entries, combined: 5000 unclosed + 5000
                // balanced nestings. happy-dom's recursive clone overflows on
                // these — real Chrome serializes them fine.
                body: new TextEncoder().encode(
                  `<body>${nestedTagHtml("div", 5000, "deep-unclosed")}${balancedNestedHtml("span", 5000, "deep-balanced")}</body>`,
                ),
              }
            : undefined,
    );

    const ws = rootOf("hr-ext-ws-");
    const home = rootOf("hr-ext-home-");
    const profile = rootOf("hr-ext-profile-");
    const env = { ...process.env, HREADER_HOME: home };

    try {
      // The real install run: host manifest + launcher + workspace registration.
      const install = await runCli(
        ["install-browser-host", "--workspace", ws, "--browser", "chrome", "--json"],
        { env },
      );
      expect(install.code).toBe(0);

      // Chrome reads per-user host manifests from the user-data dir.
      const hostDir = join(profile, "NativeMessagingHosts");
      mkdirSync(hostDir, { recursive: true });
      copyFileSync(manifestSourceOf(home), join(hostDir, "app.hreader.capture.json"));

      // The built extension is what "load unpacked" would read.
      const built = spawnSync(process.execPath, [join(EXT_PKG, "scripts", "build.mjs")], {
        cwd: EXT_PKG,
        encoding: "utf8",
      });
      expect(built.status).toBe(0);
      expect(existsSync(join(EXT_DIST, "manifest.json"))).toBe(true);

      // The e2e copy adds a required host_permissions grant (see the header).
      const e2eDist = join(rootOf("hr-ext-dist-"), "ext");
      cpSync(EXT_DIST, e2eDist, { recursive: true });
      const manifest = JSON.parse(readFileSync(join(e2eDist, "manifest.json"), "utf8")) as Record<
        string,
        unknown
      >;
      manifest["host_permissions"] = ["<all_urls>"];
      writeFileSync(join(e2eDist, "manifest.json"), JSON.stringify(manifest));

      let browser: Browser;
      try {
        browser = await puppeteer.launch({
          executablePath: chromePath,
          pipe: true,
          headless: true,
          enableExtensions: true,
          env,
          args: [
            `--user-data-dir=${profile}`,
            "--enable-unsafe-extension-debugging",
            "--no-first-run",
            "--no-default-browser-check",
          ],
        });
      } catch (error) {
        say(`SKIPPED: Chrome launch failed: ${String(error)}`);
        return;
      }
      const chromeProc = browser.process();
      if (chromeProc !== null) {
        registerChild(chromeProc, { group: process.platform !== "win32", tag: "chrome" });
      }

      try {
        let extensionId: string;
        try {
          extensionId = await browser.installExtension(e2eDist);
        } catch (error) {
          say(`SKIPPED: extension load refused: ${String(error)}`);
          return;
        }
        expect(extensionId).toBe(EXTENSION_ID);

        let worker: WebWorker | undefined;
        try {
          const target = await browser.waitForTarget(
            (t) =>
              t.type() === TargetType.SERVICE_WORKER &&
              t.url().includes(`chrome-extension://${EXTENSION_ID}`),
            { timeout: 15_000 },
          );
          worker = (await target.worker()) ?? undefined;
        } catch {
          say("SKIPPED: the extension service worker never appeared");
          return;
        }
        if (worker === undefined) {
          say("SKIPPED: the extension service worker is unreachable");
          return;
        }

        const granted = await worker.evaluate(
          () =>
            (
              globalThis as {
                chrome?: { permissions?: { contains?(q: unknown): Promise<boolean> } };
              }
            ).chrome?.permissions?.contains?.({ origins: ["<all_urls>"] }) ??
            Promise.resolve(false),
        );
        if (!granted) {
          say("SKIPPED: the host_permissions grant did not take in this Chrome");
          return;
        }

        const page = await browser.newPage();
        await page.goto(`${originA.url}/page.html`, { waitUntil: "load" });
        const tabId = await worker.evaluate(() =>
          (
            globalThis as { chrome?: { tabs?: { query?(q: unknown): Promise<{ id?: number }[]> } } }
          ).chrome?.tabs
            ?.query?.({ active: true, currentWindow: true })
            .then((tabs) => tabs[0]?.id),
        );
        expect(typeof tabId).toBe("number");

        const reply = (await worker.evaluate(
          (id) =>
            (
              globalThis as { __hreaderCapture?: (input: unknown) => Promise<unknown> }
            ).__hreaderCapture?.({
              tabId: id,
              dir: "web",
              title: "",
            }),
          tabId,
        )) as { ok: boolean; path?: string; skipped?: number; code?: string; message?: string };
        expect(reply).toMatchObject({ ok: true });
        const rel = reply.path ?? "";
        expect(rel.endsWith("/index.html")).toBe(true);
        expect(rel.startsWith("web/")).toBe(true);

        const indexAbs = join(ws, rel);
        expect(existsSync(indexAbs)).toBe(true);
        const html = readFileSync(indexAbs, "utf8");
        // Executable content still never lands: scripts, iframes and SMIL go.
        expect(html).not.toContain("<script");
        expect(html).not.toContain("<iframe");
        expect(html).not.toContain("<animate");
        for (const assetPath of [
          "/i.png",
          "/src.png",
          "/s.css",
          "/i2.css",
          "/f.woff",
          "/f.ttf",
          "/g.gif",
        ]) {
          expect(html).not.toContain(`${originB.url}${assetPath}`);
        }
        // The scrub drops iframes — the absolute URL the serializer kept never
        // reaches disk either way.
        expect(html).not.toContain("/frame.html");
        // Presentation lands (issue #87: the capture preset keeps styles): the
        // stylesheet link rewritten to a landed asset, both inline @font-face
        // declarations (the data: font stays inline), style attributes, the
        // declarative shadow template and the form all survive.
        expect(html).toMatch(/<link[^>]*stylesheet[^>]*assets\//u);
        expect(html).toContain("@font-face");
        expect(html).toContain("data:font/ttf;base64,");
        expect(html).toContain('style="letter-spacing: 9px"');
        expect(html).toContain('shadowrootmode="open"');
        expect(html).toContain("shadow-text");
        expect(html).toContain("<form");
        expect(html).toContain('name="q"');

        // N4: every request to either origin is an expected path — the page
        // itself and the assets it references. A detached clone must never
        // fire a request (the old marker-src clone hit /__hreader_res_*), and
        // the worker only fetches what the serializer emitted.
        const allowedA = new Set(["/page.html", "/article.html", "/deep.html", "/favicon.ico"]);
        for (const hit of originA.hits) {
          expect(allowedA.has(hit), `unexpected request on origin A: ${hit}`).toBe(true);
        }
        const allowedB = new Set([
          "/s.css",
          "/i2.css",
          "/i.png",
          "/src.png",
          "/f.woff",
          "/f.ttf",
          "/g.gif",
          "/frame.html",
        ]);
        for (const hit of originB.hits) {
          expect(allowedB.has(hit), `unexpected request on origin B: ${hit}`).toBe(true);
        }
        expect([...originA.hits, ...originB.hits].every((hit) => !hit.includes("__hreader"))).toBe(
          true,
        );

        // Every landed asset's bytes equal what origin B served.
        const landed = new Map<string, Uint8Array>();
        for (const name of readdirSync(join(dirname(indexAbs), "assets"))) {
          landed.set(name, new Uint8Array(readFileSync(join(dirname(indexAbs), "assets", name))));
        }

        const served = [PNG, PNG_ALT, FONT, AHEM, GIF];
        for (const bytes of served) {
          expect(
            [...landed.values()].some(
              (got) => got.length === bytes.length && got.every((b, i) => b === bytes[i]),
            ),
          ).toBe(true);
        }
        expect(landed.size).toBeGreaterThanOrEqual(5);

        // The corpus depth entries serialize in real Chrome — the iterative
        // walk is what happy-dom cannot emulate (its recursive clone overflows,
        // which is why the unit corpus test skips these two entries).
        await page.goto(`${originA.url}/deep.html`, { waitUntil: "load" });
        const tabIdDeep = await worker.evaluate(() =>
          (
            globalThis as { chrome?: { tabs?: { query?(q: unknown): Promise<{ id?: number }[]> } } }
          ).chrome?.tabs
            ?.query?.({ active: true, currentWindow: true })
            .then((tabs) => tabs[0]?.id),
        );
        expect(typeof tabIdDeep).toBe("number");
        const deep = (await worker.evaluate(
          (id) =>
            (
              globalThis as { __hreaderCapture?: (input: unknown) => Promise<unknown> }
            ).__hreaderCapture?.({
              tabId: id,
              dir: "deep",
              title: "",
            }),
          tabIdDeep,
        )) as { ok: boolean; path?: string; code?: string };
        expect(deep).toMatchObject({ ok: true });
        const deepHtml = readFileSync(join(ws, deep.path ?? ""), "utf8");
        expect(deepHtml).toContain("deep-unclosed");
        expect(deepHtml).toContain("deep-balanced");
        expect(deepHtml).not.toContain("<script");

        // The doc meta the host wrote: clipper + source URL.
        const meta = await runCli(["meta", rel, "--json"], { cwd: ws, env });
        expect(meta.code).toBe(0);
        const doc =
          (JSON.parse(meta.stdout.trim()) as { data?: { createdBy?: string; sourceUrl?: string } })
            .data ?? {};
        expect(doc.createdBy).toBe("clipper");
        expect(doc.sourceUrl).toBe(`${originA.url}/page.html`);

        // Open the saved doc through hr serve: rendering must hit neither origin.
        const hitsB = originB.hits.length;
        const hitsA = originA.hits.length;
        const serve = spawn(
          process.execPath,
          ["--experimental-strip-types", CLI_MAIN, "serve", rel, "--json", "--home", home],
          { cwd: ws, env, stdio: ["ignore", "pipe", "pipe"] },
        );
        registerChild(serve, { group: process.platform !== "win32", tag: "hr-serve" });
        const firstLine = await new Promise<string>((resolve, reject) => {
          let buffer = "";
          serve.stdout.on("data", (chunk: string) => {
            buffer += chunk;
            const newline = buffer.indexOf("\n");
            if (newline >= 0) resolve(buffer.slice(0, newline));
          });
          serve.on("exit", () => {
            reject(new Error(`hr serve exited: ${buffer}`));
          });
        });
        const daemon = (JSON.parse(firstLine) as { data?: { port: number; token: string } })
          .data ?? { port: 0, token: "" };
        try {
          const docId = encodeURIComponent(rel);
          await page.goto(
            `http://127.0.0.1:${String(daemon.port)}/s/${docId}?token=${daemon.token}`,
            {
              waitUntil: "load",
            },
          );
          await page.waitForNetworkIdle({ idleTime: 500, timeout: 15_000 }).catch(() => undefined);
          // Network off: nothing reaches either origin — every asset is a
          // sibling file served under /f/.
          expect(originB.hits.length).toBe(hitsB);
          expect(originA.hits.length).toBe(hitsA);

          // The captured page renders through /f/ as a foreign document: the
          // external stylesheet applies (computed outline), the inline-declared
          // webfont loads from its landed asset (the data: font stays a kept
          // markup string — network-off font-src 'self' cannot load data:), the
          // declarative shadow root is attached and styled, and the form kept
          // its field.
          const frame = page.frames().find((f) => f.url().includes("/f/"));
          expect(frame, "the saved doc must render inside a /f/ frame").toBeDefined();
          const rendered = await frame?.evaluate(async () => {
            const g = globalThis as unknown as FrameGlobal;
            const marker = g.document.querySelector(".cap-marker");
            const host = g.document.querySelector("cap-host");
            const shadowSpan = host?.shadowRoot?.querySelector(".in-shadow") ?? null;
            await g.document.fonts.ready;
            await g.document.fonts.load("12px CapAsset").catch(() => []);
            return {
              outline: marker === null ? "" : g.getComputedStyle(marker).outlineStyle,
              font: g.document.fonts.check("12px CapAsset"),
              shadowText: host?.shadowRoot?.textContent ?? "",
              shadowColor: shadowSpan === null ? "" : g.getComputedStyle(shadowSpan).color,
              formValue:
                g.document.querySelector("form input[name=q]")?.getAttribute("value") ?? "",
            };
          });
          expect(rendered?.outline).toBe("dashed");
          expect(rendered?.font).toBe(true);
          expect(rendered?.shadowText).toContain("shadow-text");
          expect(rendered?.shadowColor).toBe("rgb(1, 2, 3)");
          expect(rendered?.formValue).toBe("keepme");
        } finally {
          serve.kill("SIGTERM");
        }

        // A captured single-<article> page is normalizable — since #86 it also
        // renders its own stylesheet assets under /f/.
        await page.goto(`${originA.url}/article.html`, { waitUntil: "load" });
        const tabIdArt = await worker.evaluate(() =>
          (
            globalThis as { chrome?: { tabs?: { query?(q: unknown): Promise<{ id?: number }[]> } } }
          ).chrome?.tabs
            ?.query?.({ active: true, currentWindow: true })
            .then((tabs) => tabs[0]?.id),
        );
        expect(typeof tabIdArt).toBe("number");
        const artReply = (await worker.evaluate(
          (id) =>
            (
              globalThis as { __hreaderCapture?: (input: unknown) => Promise<unknown> }
            ).__hreaderCapture?.({
              tabId: id,
              dir: "art",
              title: "",
            }),
          tabIdArt,
        )) as { ok: boolean; path?: string };
        expect(artReply).toMatchObject({ ok: true });
        const artRel = artReply.path ?? "";

        const hitsB2 = originB.hits.length;
        const hitsA2 = originA.hits.length;
        const serveArt = spawn(
          process.execPath,
          ["--experimental-strip-types", CLI_MAIN, "serve", artRel, "--json", "--home", home],
          { cwd: ws, env, stdio: ["ignore", "pipe", "pipe"] },
        );
        registerChild(serveArt, { group: process.platform !== "win32", tag: "hr-serve" });
        const firstLineArt = await new Promise<string>((resolve, reject) => {
          let buffer = "";
          serveArt.stdout.on("data", (chunk: string) => {
            buffer += chunk;
            const newline = buffer.indexOf("\n");
            if (newline >= 0) resolve(buffer.slice(0, newline));
          });
          serveArt.on("exit", () => {
            reject(new Error(`hr serve exited: ${buffer}`));
          });
        });
        const daemonArt = (JSON.parse(firstLineArt) as { data?: { port: number; token: string } })
          .data ?? { port: 0, token: "" };
        try {
          const docId = encodeURIComponent(artRel);
          await page.goto(
            `http://127.0.0.1:${String(daemonArt.port)}/s/${docId}?token=${daemonArt.token}`,
            {
              waitUntil: "load",
            },
          );
          await page.waitForNetworkIdle({ idleTime: 500, timeout: 15_000 }).catch(() => undefined);
          expect(originB.hits.length).toBe(hitsB2);
          expect(originA.hits.length).toBe(hitsA2);
          const frameArt = page.frames().find((f) => f.url().includes("/f/"));
          expect(frameArt, "the article capture must render inside a /f/ frame").toBeDefined();
          const artOutline = await frameArt?.evaluate(
            () =>
              (globalThis as unknown as FrameGlobal).getComputedStyle(
                (globalThis as unknown as FrameGlobal).document.querySelector(".cap-marker"),
              ).outlineStyle,
          );
          expect(artOutline).toBe("dashed");
        } finally {
          serveArt.kill("SIGTERM");
        }
      } finally {
        await browser.close().catch(() => undefined);
      }
    } finally {
      await originA.close();
      await originB.close();
    }
  }, 120_000);
});
