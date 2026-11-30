// This layer pins the worker-side pipeline against a scripted fetch: the
// credential decision (same-origin vs <all_urls>), every skip reason, content
// sniffing vs content-type, dedup by url and by hash, stylesheet + @import
// recursion, data url handling, canvas snapshots, and the parse5 tree rewrite
// — which slots are fetchable (tag- and attribute-aware) and which stay put.

import { describe, expect, it, vi } from "vitest";

import {
  decodeDataUrl,
  processResources,
  toBase64,
  type FetchLike,
  type PipelineDeps,
  type ResponseLike,
} from "../src/assets.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const CSS = (t: string) => new TextEncoder().encode(t);

interface Scripted {
  readonly mime?: string;
  readonly bytes: Uint8Array | "error";
  readonly status?: number;
}

const resOf = (s: Scripted): ResponseLike => ({
  ok: s.status === undefined ? s.bytes !== "error" : s.status >= 200 && s.status < 300,
  status: s.status ?? 200,
  headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? (s.mime ?? null) : null) },
  arrayBuffer: () =>
    Promise.resolve(s.bytes === "error" ? new ArrayBuffer(0) : s.bytes.slice().buffer),
});

interface Call {
  readonly url: string;
  readonly credentials: "include" | "omit";
}

const fetchOf = (
  table: Record<string, Scripted>,
): { readonly fetch: FetchLike; readonly calls: Call[] } => {
  const calls: Call[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, credentials: init.credentials });
    const s = table[url];
    if (s === undefined || s.bytes === "error") return Promise.reject(new Error("boom"));
    return Promise.resolve(resOf(s));
  };
  return { fetch, calls };
};

const PAGE = "https://a.example/dir/page.html";
const A = "https://a.example";
const B = "https://b.example";

/** parse5 always re-emits a full document — assert against it. */
const doc = (head: string, body = ""): string =>
  `<html><head>${head}</head><body>${body}</body></html>`;

const run = (
  html: string,
  table: Record<string, Scripted> = {},
  deps: Partial<PipelineDeps> = {},
  canvases?: ReadonlyMap<string, string>,
) => {
  const { fetch, calls } = fetchOf(table);
  const input: { html: string; canvases?: ReadonlyMap<string, string>; pageUrl: string } = {
    html,
    pageUrl: PAGE,
  };
  if (canvases !== undefined) input.canvases = canvases;
  return processResources(input, { fetch, ...deps }).then((r) => ({
    ...r,
    calls,
  }));
};

describe("processResources · url slots", () => {
  it("should fetch a same-origin img src, land it as assets/ and rewrite the attr", async () => {
    const r = await run(doc("", `<img src="${A}/i.png">`), {
      [`${A}/i.png`]: { mime: "image/png", bytes: PNG },
    });
    const name = r.assets[0]?.path ?? "";
    expect(name.endsWith(".png")).toBe(true);
    expect(r.html).toBe(doc("", `<img src="assets/${name}">`));
    expect(r.assets[0]?.bytes).toEqual(PNG);
    expect(r.calls[0]?.credentials).toBe("include");
    expect(r.skipped).toEqual([]);
  });

  it("should dedup the same url across elements (one fetch, one asset)", async () => {
    const r = await run(doc("", `<img src="${A}/i.png"><img src="${A}/i.png">`), {
      [`${A}/i.png`]: { mime: "image/png", bytes: PNG },
    });
    expect(r.calls.length).toBe(1);
    expect(r.assets.length).toBe(1);
    expect(r.html).toBe(
      doc(
        "",
        `<img src="assets/${r.assets[0]?.path ?? ""}"><img src="assets/${r.assets[0]?.path ?? ""}">`,
      ),
    );
  });

  it("should dedup identical bytes from different urls into one asset", async () => {
    const r = await run(doc("", `<img src="${A}/i1.png"><img src="${A}/i2.png">`), {
      [`${A}/i1.png`]: { mime: "image/png", bytes: PNG },
      [`${A}/i2.png`]: { mime: "image/png", bytes: PNG },
    });
    expect(r.calls.length).toBe(2);
    expect(r.assets.length).toBe(1);
  });

  it("should deny cross-origin fetches without <all_urls> and keep the url", async () => {
    const r = await run(doc("", `<img src="${B}/i.png">`), {
      [`${B}/i.png`]: { mime: "image/png", bytes: PNG },
    });
    expect(r.calls.length).toBe(0);
    expect(r.html).toBe(doc("", `<img src="${B}/i.png">`));
    expect(r.skipped).toEqual([{ url: `${B}/i.png`, reason: "denied" }]);
  });

  it("should fetch cross-origin urls without credentials when <all_urls> is granted", async () => {
    const r = await run(
      doc("", `<img src="${B}/i.png">`),
      { [`${B}/i.png`]: { mime: "image/png", bytes: PNG } },
      { canFetchAll: true },
    );
    expect(r.calls[0]?.credentials).toBe("omit");
    expect(r.html).toBe(doc("", `<img src="assets/${r.assets[0]?.path ?? ""}">`));
  });

  it("should count fetch errors and !ok statuses as fetch_failed", async () => {
    const r = await run(doc("", `<img src="${A}/err.png"><img src="${A}/404.png">`), {
      [`${A}/err.png`]: { bytes: "error" },
      [`${A}/404.png`]: { mime: "text/plain", bytes: GIF, status: 404 },
    });
    expect(r.skipped.map((s) => s.reason)).toEqual(["fetch_failed", "fetch_failed"]);
    expect(r.html).toBe(doc("", `<img src="${A}/err.png"><img src="${A}/404.png">`));
  });

  it("should skip an asset over the per-asset cap", async () => {
    const r = await run(
      doc("", `<img src="${A}/big.png">`),
      { [`${A}/big.png`]: { mime: "image/png", bytes: new Uint8Array(64) } },
      { limits: { perAssetBytes: 8 } },
    );
    expect(r.skipped[0]?.reason).toBe("too_large");
    expect(r.html).toBe(doc("", `<img src="${A}/big.png">`));
    expect(r.assets.length).toBe(0);
  });

  it("should stop landing assets once the total byte budget is spent", async () => {
    const r = await run(
      doc("", `<img src="${A}/a.png"><img src="${A}/b.png">`),
      {
        [`${A}/a.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/b.png`]: { mime: "image/gif", bytes: GIF },
      },
      { limits: { totalBytes: PNG.length } },
    );
    expect(r.assets.length).toBe(1);
    expect(r.skipped).toEqual([{ url: `${A}/b.png`, reason: "limit" }]);
    expect(r.html).toBe(
      doc("", `<img src="assets/${r.assets[0]?.path ?? ""}"><img src="${A}/b.png">`),
    );
  });

  it("should stop landing assets at the asset-count cap", async () => {
    const r = await run(
      doc("", `<img src="${A}/a.png"><img src="${A}/b.png">`),
      {
        [`${A}/a.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/b.png`]: { mime: "image/gif", bytes: GIF },
      },
      { limits: { assets: 1 } },
    );
    expect(r.assets.length).toBe(1);
    expect(r.skipped).toEqual([{ url: `${A}/b.png`, reason: "limit" }]);
  });

  it("should refuse markup bytes served as an image (sniffed)", async () => {
    const htmlBytes = CSS("<!doctype html><title>x</title>");
    const r = await run(doc("", `<img src="${A}/fake.png">`), {
      [`${A}/fake.png`]: { mime: "image/png", bytes: htmlBytes },
    });
    expect(r.skipped).toEqual([{ url: `${A}/fake.png`, reason: "sniffed" }]);
    expect(r.assets.length).toBe(0);
  });

  it("should let sniffed bytes win over the content-type extension", async () => {
    const r = await run(doc("", `<img src="${A}/i.png">`), {
      [`${A}/i.png`]: { mime: "image/png", bytes: GIF },
    });
    expect(r.assets[0]?.path.endsWith(".gif")).toBe(true);
  });

  it("should land unrecognised bytes as .bin", async () => {
    const r = await run(doc("", `<img src="${A}/i">`), {
      [`${A}/i`]: { mime: "application/x-mystery", bytes: new Uint8Array([1, 2, 3]) },
    });
    expect(r.assets[0]?.path.endsWith(".bin")).toBe(true);
    expect(r.assets[0]?.mime).toBe("application/x-mystery");
  });

  it("should leave non-http urls untouched and neutralize dangerous schemes in fetchable slots", async () => {
    const r = await run(
      doc(
        "",
        `<img src="chrome-extension://x/i.png"><img src="blob:https://a.example/uuid"><img src="javascript:alert(1)">`,
      ),
    );
    expect(r.calls.length).toBe(0);
    expect(r.html).toBe(
      doc(
        "",
        `<img src="chrome-extension://x/i.png"><img src="blob:https://a.example/uuid"><img src="#">`,
      ),
    );
    expect(r.skipped).toEqual([]);
  });

  it("should never fetch empty or fragment-only url attributes", async () => {
    const r = await run(
      doc("", `<img src=""><img src="#x"><video poster=""></video><input type="image" src="">`),
    );
    expect(r.calls.length).toBe(0);
    expect(r.html).toBe(
      doc("", `<img src=""><img src="#x"><video poster=""></video><input type="image" src="">`),
    );
    expect(r.skipped).toEqual([]);
  });

  it("should collapse a non-image data: url in a fetchable attr to #", async () => {
    const r = await run(doc("", `<img src="data:text/html,<b>x</b>">`));
    expect(r.html).toBe(doc("", `<img src="#">`));
    expect(r.calls.length).toBe(0);
  });

  it("should keep small data: urls inline and land large ones as assets", async () => {
    const small = `data:image/png;base64,${toBase64(PNG)}`;
    const big = `data:image/png;base64,${toBase64(new Uint8Array(32).fill(7))}`;
    const r = await run(
      doc("", `<img src="${small}"><img src="${big}">`),
      {},
      { limits: { inlineDataMaxBytes: 16 } },
    );
    expect(r.calls.length).toBe(0);
    expect(r.html).toBe(
      doc("", `<img src="${small}"><img src="assets/${r.assets[0]?.path ?? ""}">`),
    );
    expect(r.assets[0]?.path.endsWith(".png")).toBe(true);
    expect(r.assets[0]?.bytes).toEqual(new Uint8Array(32).fill(7));
  });

  it("should count a malformed image data: url as invalid", async () => {
    // A non-image data: url never reaches decode — it neutralizes to `#`. Only
    // an image mime gets this far, and a broken payload counts invalid.
    const bad = "data:image/png;base64,!!!";
    const r = await run(doc("", `<img src="${bad}">`));
    expect(r.skipped).toEqual([{ url: bad, reason: "invalid" }]);
    expect(r.html).toBe(doc("", `<img src="${bad}">`));
  });

  it("should count an aborted (timed-out) fetch as fetch_failed", async () => {
    const timer = {
      set: (fn: () => void) => {
        fn();
        return 1;
      },
      clear: () => undefined,
    };
    const slow: FetchLike = (_url, init) =>
      init.signal.aborted
        ? Promise.reject(new Error("aborted"))
        : new Promise((_, reject) => {
            init.signal.addEventListener("abort", () => {
              reject(new Error("aborted"));
            });
          });
    const r = await processResources(
      { html: doc("", `<img src="${A}/slow.png">`), pageUrl: PAGE },
      { fetch: slow, timer },
    );
    expect(r.skipped).toEqual([{ url: `${A}/slow.png`, reason: "fetch_failed" }]);
  });
});

describe("processResources · fetchable slot matrix", () => {
  it("should fetch only the tag/attr combinations the serializer could mark", async () => {
    const r = await run(
      doc(
        `<link rel="stylesheet" href="${A}/s.css"><link rel="icon" href="${A}/f.ico"><link rel="shortcut icon" href="${A}/f2.ico"><link rel="apple-touch-icon" href="${A}/t.png"><link rel="preload" href="${A}/p.woff2">`,
        `<img src="${A}/img.png">` +
          `<input type="image" src="${A}/ib.png"><input src="${A}/in.png">` +
          `<video poster="${A}/p.jpg" src="${A}/v.mp4"></video>` +
          `<picture><source srcset="${A}/w1.webp 1x" src="${A}/sp.png"><img src="${A}/pi.png" srcset="${A}/i1.png 1x"></picture>` +
          `<video><source src="${A}/vv.mp4" srcset="${A}/vs.png 1x"></video>` +
          `<svg><image href="${A}/im.png"></image><image xlink:href="${A}/im2.png"></image>` +
          `<use href="#inner"></use><use xlink:href="${A}/ext.svg#i"></use><feimage href="${A}/fe.png"></feimage></svg>` +
          `<div poster="${A}/pd.png"></div><embed src="${A}/e.swf"><audio src="${A}/a.mp3"></audio>`,
      ),
      {
        [`${A}/s.css`]: { mime: "text/css", bytes: CSS("a{x:y}") },
        [`${A}/f.ico`]: { mime: "image/x-icon", bytes: PNG },
        [`${A}/f2.ico`]: { mime: "image/x-icon", bytes: PNG },
        [`${A}/t.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/p.woff2`]: { bytes: "error" },
        [`${A}/img.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/ib.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/in.png`]: { bytes: "error" },
        [`${A}/p.jpg`]: { mime: "image/png", bytes: PNG },
        [`${A}/v.mp4`]: { bytes: "error" },
        [`${A}/w1.webp`]: { mime: "image/webp", bytes: PNG },
        [`${A}/sp.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/pi.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/i1.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/vv.mp4`]: { bytes: "error" },
        [`${A}/vs.png`]: { bytes: "error" },
        [`${A}/im.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/im2.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/ext.svg#i`]: { mime: "image/svg+xml", bytes: CSS("<svg></svg>") },
        [`${A}/fe.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/pd.png`]: { bytes: "error" },
        [`${A}/e.swf`]: { bytes: "error" },
        [`${A}/a.mp3`]: { bytes: "error" },
      },
    );
    const fetched = new Set(r.calls.map((c) => c.url));
    // Fetched: stylesheet, the three icon links, img src, input[type=image]
    // src, video poster, picture source src+srcset+img srcset, svg
    // image/use/feimage hrefs. Not fetched: preload, plain input src, video
    // src, video source src/srcset, div poster, embed/audio src.
    expect(fetched).toEqual(
      new Set([
        `${A}/s.css`,
        `${A}/f.ico`,
        `${A}/f2.ico`,
        `${A}/t.png`,
        `${A}/img.png`,
        `${A}/ib.png`,
        `${A}/p.jpg`,
        `${A}/w1.webp`,
        `${A}/sp.png`,
        `${A}/pi.png`,
        `${A}/i1.png`,
        `${A}/im.png`,
        `${A}/im2.png`,
        `${A}/ext.svg#i`,
        `${A}/fe.png`,
      ]),
    );
    // The untouched slots keep their absolute urls.
    expect(r.html).toContain(`href="${A}/p.woff2"`);
    expect(r.html).toContain(`src="${A}/in.png"`);
    expect(r.html).toContain(`src="${A}/v.mp4"`);
    expect(r.html).toContain(`srcset="${A}/vs.png 1x"`);
    expect(r.html).toContain(`poster="${A}/pd.png"`);
    expect(r.html).toContain(`src="${A}/e.swf"`);
    expect(r.html).toContain(`src="${A}/a.mp3"`);
    expect(r.html).toContain(`href="#inner"`);
  });

  it("should fetch the srcset candidates of an img and a picture source, but nothing else", async () => {
    const r = await run(
      doc(
        "",
        `<img srcset="${A}/a.png 1x, ${A}/b.png 2x">` +
          `<picture><source srcset="${A}/s.webp 1x"><img src="${A}/i.png"></picture>` +
          `<video><source srcset="${A}/vs.png 1x"></video>` +
          `<div srcset="${A}/d.png 1x"></div>`,
      ),
      {
        [`${A}/a.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/b.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/s.webp`]: { mime: "image/png", bytes: PNG },
        [`${A}/i.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/vs.png`]: { bytes: "error" },
        [`${A}/d.png`]: { bytes: "error" },
      },
    );
    expect(new Set(r.calls.map((c) => c.url))).toEqual(
      new Set([`${A}/a.png`, `${A}/b.png`, `${A}/s.webp`, `${A}/i.png`]),
    );
    expect(r.html).toContain(`srcset="${A}/vs.png 1x"`);
    expect(r.html).toContain(`srcset="${A}/d.png 1x"`);
  });

  it("should rewrite a fetched srcset candidate in place and keep descriptors", async () => {
    const r = await run(
      doc("", `<img srcset="${A}/a.png 1x, ${A}/gone.png 2x, ${A}/b.png 480w">`),
      {
        [`${A}/a.png`]: { mime: "image/png", bytes: PNG },
        [`${A}/gone.png`]: { bytes: "error" },
        [`${A}/b.png`]: { mime: "image/png", bytes: GIF },
      },
    );
    const srcset = /srcset="([^"]*)"/u.exec(r.html)?.[1] ?? "";
    expect(srcset).toBe(
      `assets/${r.assets[0]?.path ?? ""} 1x, ${A}/gone.png 2x, assets/${r.assets[1]?.path ?? ""} 480w`,
    );
    expect(r.skipped).toEqual([{ url: `${A}/gone.png`, reason: "fetch_failed" }]);
  });

  it("should stop rewriting srcset candidates at the global bound", async () => {
    const value = Array.from({ length: 10001 }, (_, i) => `${A}/x${String(i)}.png`).join(" ,");
    const r = await run(doc("", `<img srcset="${value}">`), {
      // every url errors — the bound must stop the fetch storm anyway
    });
    expect(r.calls.length).toBe(10000);
    const srcset = /srcset="([^"]*)"/u.exec(r.html)?.[1] ?? "";
    expect(srcset).toContain(`${A}/x10000.png`);
    expect(r.skipped.length).toBe(10000);
  });

  it("should neutralize dangerous srcset candidates and keep non-image data: ones verbatim", async () => {
    const r = await run(
      doc(
        "",
        `<img srcset="javascript:alert(1) 1x, vbscript:x 2x, file:///etc/pw 3x, ` +
          `data:text/html,<b>y</b> 4x, data:image/png;base64,${toBase64(PNG)} 5x, ${A}/ok.png 6x">`,
      ),
      {
        [`${A}/ok.png`]: { mime: "image/png", bytes: PNG },
      },
    );
    const srcset = /srcset="([^"]*)"/u.exec(r.html)?.[1] ?? "";
    expect(srcset).toBe(
      `# 1x, # 2x, # 3x, data:text/html,&lt;b&gt;y&lt;/b&gt; 4x, ` +
        `data:image/png;base64,${toBase64(PNG)} 5x, assets/${r.assets[0]?.path ?? ""} 6x`,
    );
    expect(r.calls.length).toBe(1);
  });

  it("should leave non-fetchable url attrs absolute and unfetched", async () => {
    const r = await run(
      `<html><head profile="${A}/pr"><title>t</title></head>` +
        `<body background="${A}/bg"><form action="${A}/f"><button formaction="${A}/bf"></button></form>` +
        `<object data="${A}/o"></object>` +
        `<blockquote cite="${A}/c"></blockquote><img longdesc="${A}/l">` +
        `<a ping="${A}/p" href="${A}/page">x</a></body></html>`,
    );
    expect(r.calls.length).toBe(0);
    expect(r.html).toContain(`action="${A}/f"`);
    expect(r.html).toContain(`formaction="${A}/bf"`);
    expect(r.html).toContain(`data="${A}/o"`);
    expect(r.html).toContain(`background="${A}/bg"`);
    expect(r.html).toContain(`cite="${A}/c"`);
    expect(r.html).toContain(`longdesc="${A}/l"`);
    expect(r.html).toContain(`ping="${A}/p"`);
    expect(r.html).toContain(`href="${A}/page"`);
    expect(r.html).toContain(`profile="${A}/pr"`);
  });
});

describe("processResources · stylesheets", () => {
  it("should fetch a stylesheet, rewrite its urls to bare asset names and land it as .css", async () => {
    const r = await run(doc(`<link rel="stylesheet" href="${A}/s.css">`), {
      [`${A}/s.css`]: { mime: "text/css", bytes: CSS(`a{background:url(i.png)}`) },
      [`${A}/i.png`]: { mime: "image/png", bytes: PNG },
    });
    expect(r.assets.length).toBe(2);
    const cssAsset = r.assets.find((a) => a.path.endsWith(".css"));
    const pngAsset = r.assets.find((a) => a.path.endsWith(".png"));
    expect(r.html).toBe(doc(`<link rel="stylesheet" href="assets/${cssAsset?.path ?? ""}">`));
    // Inside a landed sheet, url() resolves against assets/ — bare basename.
    expect(new TextDecoder().decode(cssAsset?.bytes)).toBe(
      `a{background:url("${pngAsset?.path ?? ""}")}`,
    );
  });

  it("should keep the original href when the stylesheet fetch fails", async () => {
    const r = await run(doc(`<link rel="stylesheet" href="${A}/s.css">`), {
      [`${A}/s.css`]: { bytes: "error" },
    });
    expect(r.html).toBe(doc(`<link rel="stylesheet" href="${A}/s.css">`));
    expect(r.skipped).toEqual([{ url: `${A}/s.css`, reason: "fetch_failed" }]);
  });

  it("should refuse a stylesheet whose bytes sniff as markup", async () => {
    const r = await run(doc(`<link rel="stylesheet" href="${A}/s.css">`), {
      [`${A}/s.css`]: { mime: "text/css", bytes: CSS("<html><body>x</body></html>") },
    });
    expect(r.skipped).toEqual([{ url: `${A}/s.css`, reason: "sniffed" }]);
  });

  it("should resolve @import urls against the sheet's url, not the page's", async () => {
    const r = await run(doc(`<link rel="stylesheet" href="${A}/css/main.css">`), {
      [`${A}/css/main.css`]: { mime: "text/css", bytes: CSS(`@import "deep/inner.css";`) },
      [`${A}/css/deep/inner.css`]: { mime: "text/css", bytes: CSS(`b{x:url(dot.png)}`) },
      [`${A}/css/deep/dot.png`]: { mime: "image/png", bytes: PNG },
    });
    expect(r.calls.map((c) => c.url)).toEqual([
      `${A}/css/main.css`,
      `${A}/css/deep/inner.css`,
      `${A}/css/deep/dot.png`,
    ]);
    const inner = r.assets.find(
      (a) => a.path.endsWith(".css") && new TextDecoder().decode(a.bytes).startsWith("b{x"),
    );
    const png = r.assets.find((a) => a.path.endsWith(".png"));
    // The inner sheet's url() became the bare landed name.
    expect(new TextDecoder().decode(inner?.bytes)).toBe(`b{x:url("${png?.path ?? ""}")}`);
  });

  it("should stop @import recursion at the depth cap", async () => {
    const chain = (i: number) => `${A}/c${String(i)}.css`;
    const table: Record<string, Scripted> = {};
    for (let i = 0; i < 4; i += 1) {
      table[chain(i)] = { mime: "text/css", bytes: CSS(`@import "${chain(i + 1)}";`) };
    }
    const r = await run(doc(`<link rel="stylesheet" href="${chain(0)}">`), table, {
      limits: { importDepth: 2 },
    });
    // c0 fetched, c1 imported (depth 1), c2 imported (depth 2), c3 refused at cap.
    expect(r.calls.map((c) => c.url)).toEqual([chain(0), chain(1), chain(2)]);
    const c2 = r.assets.find(
      (a) => a.path.endsWith(".css") && new TextDecoder().decode(a.bytes).includes(chain(3)),
    );
    expect(c2).not.toBeUndefined();
  });

  it("should keep an @import cycle as the verbatim url", async () => {
    const r = await run(doc(`<link rel="stylesheet" href="${A}/loop.css">`), {
      [`${A}/loop.css`]: { mime: "text/css", bytes: CSS(`@import url("loop.css");`) },
    });
    expect(r.calls.length).toBe(1);
    const css = r.assets.find((a) => a.path.endsWith(".css"));
    expect(new TextDecoder().decode(css?.bytes)).toBe(`@import url("loop.css");`);
    expect(r.skipped).toEqual([]);
  });

  it("should break an indirect @import cycle (a -> b -> a)", async () => {
    const r = await run(doc(`<link rel="stylesheet" href="${A}/a.css">`), {
      [`${A}/a.css`]: { mime: "text/css", bytes: CSS(`@import "b.css";`) },
      [`${A}/b.css`]: { mime: "text/css", bytes: CSS(`@import "a.css";`) },
    });
    expect(r.calls.map((c) => c.url)).toEqual([`${A}/a.css`, `${A}/b.css`]);
    const bSheet = r.assets.find(
      (a) => a.path.endsWith(".css") && new TextDecoder().decode(a.bytes).includes("a.css"),
    );
    expect(bSheet).not.toBeUndefined();
  });

  it("should neutralize a dangerous stylesheet href and keep a data: one invalid", async () => {
    const r = await run(
      doc(
        `<link rel="stylesheet" href="javascript:alert(1)"><link rel="stylesheet" href="data:text/css,a{x:y}">`,
      ),
    );
    expect(r.html).toBe(
      doc(`<link rel="stylesheet" href="#"><link rel="stylesheet" href="data:text/css,a{x:y}">`),
    );
    expect(r.skipped).toEqual([{ url: "data:text/css,a{x:y}", reason: "invalid" }]);
    expect(r.calls.length).toBe(0);
  });

  it("should leave an empty or fragment stylesheet href alone", async () => {
    const r = await run(doc(`<link rel="stylesheet" href=""><link rel="stylesheet" href="#x">`));
    expect(r.html).toBe(doc(`<link rel="stylesheet" href=""><link rel="stylesheet" href="#x">`));
    expect(r.calls.length).toBe(0);
    expect(r.skipped).toEqual([]);
  });
});

describe("processResources · inline css", () => {
  it("should rewrite style-element urls with the assets/ prefix and leave the rest verbatim", async () => {
    const r = await run(doc(`<style>a{background:url(${A}/dir/i.png);color:red}</style>`), {
      [`${A}/dir/i.png`]: { mime: "image/png", bytes: PNG },
    });
    const png = r.assets[0]?.path ?? "";
    expect(r.html).toBe(doc(`<style>a{background:url("assets/${png}");color:red}</style>`));
  });

  it("should rewrite urls inside a style attribute the same way", async () => {
    const r = await run(doc("", `<p style="background:url(${A}/dir/in.png)">x</p>`), {
      [`${A}/dir/in.png`]: { mime: "image/png", bytes: PNG },
    });
    const png = r.assets[0]?.path ?? "";
    expect(r.html).toBe(doc("", `<p style="background:url(&quot;assets/${png}&quot;)">x</p>`));
  });

  it("should neutralize javascript: urls inside css and keep data:/blob: verbatim", async () => {
    const r = await run(
      doc(
        `<style>a{x:url(javascript:evil)}b{y:url(data:image/png;base64,AA==)}c{z:url(blob:x)}</style>`,
      ),
    );
    expect(r.html).toBe(
      doc(`<style>a{x:url("#")}b{y:url("data:image/png;base64,AA==")}c{z:url("blob:x")}</style>`),
    );
    expect(r.calls.length).toBe(0);
  });

  it("should keep font data: urls in css and collapse document data: urls", async () => {
    const r = await run(
      doc(
        `<style>a{x:url(data:text/html,<b>x</b>)}` +
          `b{y:url(data:font/woff2;base64,AAAA)}` +
          `c{z:url(data:image/svg+xml,<svg/>)}</style>`,
      ),
    );
    expect(r.html).toContain('a{x:url("#")}');
    expect(r.html).toContain('b{y:url("data:font/woff2;base64,AAAA")}');
    // The svg image stays; its `<` is CSS-escaped as `\3c ` inside the emitted quoted token.
    expect(r.html).toContain('c{z:url("data:image/svg+xml,\\3c svg/>")}');
    expect(r.calls.length).toBe(0);
  });

  it("should keep non-http and unresolvable css urls verbatim", async () => {
    const r = await run(doc(`<style>a{x:url(ftp://f.bin)}b{y:url(http://[bad)}</style>`));
    expect(r.html).toBe(doc(`<style>a{x:url("ftp://f.bin")}b{y:url("http://[bad")}</style>`));
    expect(r.calls.length).toBe(0);
  });

  it("should keep a failed css url fetch verbatim", async () => {
    const r = await run(doc(`<style>a{x:url(${A}/dir/fail.png)}</style>`), {
      [`${A}/dir/fail.png`]: { bytes: "error" },
    });
    expect(r.html).toBe(doc(`<style>a{x:url("${A}/dir/fail.png")}</style>`));
    expect(r.skipped).toEqual([{ url: `${A}/dir/fail.png`, reason: "fetch_failed" }]);
  });

  it("should fetch a repeated css url once", async () => {
    const r = await run(doc(`<style>a{x:url(${A}/dir/i.png)}b{y:url(${A}/dir/i.png)}</style>`), {
      [`${A}/dir/i.png`]: { mime: "image/png", bytes: PNG },
    });
    expect(r.calls.length).toBe(1);
    const png = r.assets[0]?.path ?? "";
    expect(r.html).toBe(doc(`<style>a{x:url("assets/${png}")}b{y:url("assets/${png}")}</style>`));
  });

  it("should land a large data: url inside css as an asset", async () => {
    const data = `data:image/png;base64,${toBase64(new Uint8Array(64).fill(3))}`;
    const r = await run(
      doc(`<style>a{x:url(${data})}</style>`),
      {},
      { limits: { inlineDataMaxBytes: 8 } },
    );
    expect(r.assets[0]?.bytes).toEqual(new Uint8Array(64).fill(3));
    expect(r.html).toBe(doc(`<style>a{x:url("assets/${r.assets[0]?.path ?? ""}")}</style>`));
  });

  it("should never fetch fragment-only or empty css url() references", async () => {
    const r = await run(
      doc(`<style>a{x:url(#a)}b{y:url()}c{z:url("")}d{w:url( )}e{v:url(" ")}</style>`),
    );
    // Resolved against the base each of these names the page itself — nothing
    // fetchable, so the values stay exactly as authored (in decoded form).
    expect(r.calls.length).toBe(0);
    expect(r.html).toBe(
      doc(`<style>a{x:url("#a")}b{y:url("")}c{z:url("")}d{w:url("")}e{v:url(" ")}</style>`),
    );
    expect(r.skipped).toEqual([]);
  });

  it("should never fetch fragment-only or empty @import urls", async () => {
    const r = await run(doc(`<style>@import "#a";@import "";@import " #b ";@import " ";</style>`));
    expect(r.calls.length).toBe(0);
    expect(r.html).toBe(
      doc(`<style>@import url("#a");@import url("");@import url(" #b ");@import url(" ");</style>`),
    );
    expect(r.skipped).toEqual([]);
  });

  it("should never fetch fragment or empty references inside a landed stylesheet", async () => {
    const r = await run(doc(`<link rel="stylesheet" href="${A}/s.css">`), {
      [`${A}/s.css`]: {
        mime: "text/css",
        bytes: CSS(`a{x:url(#a)}b{y:url()}@import "#b";@import " #c ";`),
      },
    });
    // Only the stylesheet url itself is fetched — the in-sheet fragment and
    // empty references resolve to the sheet, never to a request.
    expect(r.calls.map((c) => c.url)).toEqual([`${A}/s.css`]);
    const css = r.assets.find((a) => a.path.endsWith(".css"));
    expect(new TextDecoder().decode(css?.bytes)).toBe(
      `a{x:url("#a")}b{y:url("")}@import url("#b");@import url(" #c ");`,
    );
  });
});

describe("processResources · canvas snapshots", () => {
  it("should resolve a data-hr-canvas id into an assets/ src", async () => {
    const r = await run(
      doc("", `<img data-hr-canvas="c0" alt="" width="4" height="4">`),
      {},
      {},
      new Map([["c0", `data:image/png;base64,${toBase64(PNG)}`]]),
    );
    expect(r.assets.length).toBe(1);
    expect(r.assets[0]?.bytes).toEqual(PNG);
    expect(r.html).toBe(
      doc("", `<img alt="" width="4" height="4" src="assets/${r.assets[0]?.path ?? ""}">`),
    );
    expect(r.html).not.toContain("data-hr-canvas");
  });

  it("should keep an undecodable canvas data url inline in src", async () => {
    const r = await run(
      doc("", `<img data-hr-canvas="c0">`),
      {},
      {},
      new Map([["c0", "data:image/png;base64,%%%"]]),
    );
    expect(r.html).toBe(doc("", `<img src="data:image/png;base64,%%%">`));
    expect(r.assets.length).toBe(0);
  });

  it("should drop a data-hr-canvas attr that has no snapshot and never leak it", async () => {
    const r = await run(doc("", `<img data-hr-canvas="nope" src="${A}/i.png">`), {
      [`${A}/i.png`]: { mime: "image/png", bytes: PNG },
    });
    expect(r.html).not.toContain("data-hr-canvas");
    expect(r.html).toContain(`src="assets/${r.assets[0]?.path ?? ""}"`);
  });

  it("should keep an oversized canvas data url inline", async () => {
    const data = `data:image/png;base64,${toBase64(new Uint8Array(64).fill(9))}`;
    const r = await run(
      doc("", `<img data-hr-canvas="c0">`),
      {},
      { limits: { perAssetBytes: 8 } },
      new Map([["c0", data]]),
    );
    expect(r.html).toBe(doc("", `<img src="${data}">`));
  });
});

describe("processResources · hostile canvas ids", () => {
  const pngUrl = `data:image/png;base64,${toBase64(PNG)}`;

  // A crafted data-hr-canvas value must never reach a prototype lookup: every
  // id below either shadows an Object.prototype member or simply misses the
  // snapshot table.
  it.each([
    { label: "__proto__", id: "__proto__" },
    { label: "constructor", id: "constructor" },
    { label: "prototype", id: "prototype" },
    { label: "hasOwnProperty", id: "hasOwnProperty" },
    { label: "toString", id: "toString" },
    { label: "an empty id", id: "" },
    { label: "a 10000-char id", id: "x".repeat(10_000) },
    { label: "an id missing from the table", id: "no-such-snapshot" },
  ])(
    "should drop the attr, add no src and count the slot skipped when the id is $label",
    async ({ id }) => {
      const r = await run(doc("", `<img data-hr-canvas="${id}" alt="">`), {}, {}, new Map());
      expect(r.html).toBe(doc("", `<img alt="">`));
      expect(r.html).not.toContain("data-hr-canvas");
      expect(r.skipped).toEqual([{ url: `data-hr-canvas:${id}`, reason: "invalid" }]);
      expect(r.assets).toEqual([]);
    },
  );

  it("should still land a snapshot whose id is a hostile object key", async () => {
    const r = await run(
      doc("", `<img data-hr-canvas="__proto__" alt="">`),
      {},
      {},
      new Map([["__proto__", pngUrl]]),
    );
    expect(r.assets.length).toBe(1);
    expect(r.assets[0]?.bytes).toEqual(PNG);
    expect(r.html).toBe(doc("", `<img alt="" src="assets/${r.assets[0]?.path ?? ""}">`));
    expect(r.skipped).toEqual([]);
  });
});

describe("processResources · defense removal on the tree", () => {
  it("should collapse non-text children of a crafted <svg><style> into the rewritten text", async () => {
    // Foreign-content <style> is not rawtext — a comment stays a child. The
    // rewrite replaces the children wholesale, so the comment never survives.
    const r = await run(doc("", `<svg><style><!--c-->a{x:y}</style></svg>`));
    expect(r.html).toContain("<svg><style>a{x:y}</style></svg>");
    expect(r.html).not.toContain("<!--");
  });

  it("should drop SMIL elements that arrive in crafted input html", async () => {
    const r = await run(
      doc(
        "",
        `<svg><a><animate attributeName="href" to="javascript:alert(1)"/></a>` +
          `<set attributeName="href" to="javascript:x"/>` +
          `<animateMotion/><animateTransform/><discard/><img src="${A}/i.png"></svg>`,
      ),
      { [`${A}/i.png`]: { mime: "image/png", bytes: PNG } },
    );
    expect(r.html).not.toContain("animate");
    expect(r.html).not.toContain("<set");
    expect(r.html).not.toContain("discard");
    expect(r.html).toContain(`src="assets/${r.assets[0]?.path ?? ""}"`);
  });

  it("should walk template contents for both removal and rewrite", async () => {
    const r = await run(
      doc("", `<template><svg><animate to="x"/></svg><img src="${A}/i.png"></template>`),
      { [`${A}/i.png`]: { mime: "image/png", bytes: PNG } },
    );
    expect(r.html).not.toContain("animate");
    expect(r.html).toContain(`src="assets/${r.assets[0]?.path ?? ""}"`);
  });
});

describe("decodeDataUrl / toBase64", () => {
  it("should decode base64 and percent data urls byte-exact", () => {
    expect(decodeDataUrl(`data:image/png;base64,${toBase64(PNG)}`)).toEqual({
      mime: "image/png",
      bytes: PNG,
    });
    expect(decodeDataUrl("data:text/plain,a%20b%FF")).toEqual({
      mime: "text/plain",
      bytes: new Uint8Array([97, 32, 98, 255]),
    });
    expect(decodeDataUrl("data:,hi")).toEqual({ mime: "", bytes: new Uint8Array([104, 105]) });
  });

  it("should return undefined for non-data urls and malformed payloads", () => {
    expect(decodeDataUrl("https://x/")).toBeUndefined();
    expect(decodeDataUrl("data:")).toBeUndefined();
    expect(decodeDataUrl("data:;base64,%%%")).toBeUndefined();
  });

  it("should round-trip toBase64", () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 251);
    expect(decodeDataUrl(`data:;base64,${toBase64(bytes)}`)?.bytes).toEqual(bytes);
  });

  it("should still resolve a fetch on a malformed http url (origin parse fails open)", async () => {
    const r = await run(doc("", `<img src="http://[bad">`), {}, { canFetchAll: true });
    // isHttp matches on scheme; originOf fails to "" — cross-origin fetch attempted and rejected by the fake.
    expect(r.skipped).toEqual([{ url: "http://[bad", reason: "fetch_failed" }]);
  });

  it("should treat a fragment url as nothing to fetch", async () => {
    const r = await run(doc("", `<a href="#fragment">x</a>`));
    expect(r.html).toBe(doc("", `<a href="#fragment">x</a>`));
    expect(r.skipped).toEqual([]);
  });

  it("should land unknown bytes without a content-type as octet-stream .bin", async () => {
    const r = await run(doc("", `<img src="${A}/x">`), {
      [`${A}/x`]: { bytes: new Uint8Array([9, 8, 7]) },
    });
    expect(r.assets[0]?.path.endsWith(".bin")).toBe(true);
    expect(r.assets[0]?.mime).toBe("application/octet-stream");
  });

  it("should decode percent and literal bytes in a non-base64 data url", () => {
    expect(decodeDataUrl("data:,%zz%41")).toEqual({
      mime: "",
      bytes: new Uint8Array([0x25, 0x7a, 0x7a, 0x41]),
    });
    expect(decodeDataUrl("data:,%")).toEqual({ mime: "", bytes: new Uint8Array([0x25]) });
  });
});

describe("processResources · sniffing", () => {
  const cases: [string, readonly number[] | string, string][] = [
    ["jpg", [0xff, 0xd8, 0xff, 0xe0], ".jpg"],
    ["webp", "RIFFxxxxWEBP", ".webp"],
    ["avif", "xxxxftypavif", ".avif"],
    ["ico", [0x00, 0x00, 0x01, 0x00], ".ico"],
    ["bmp", "BMxxxx", ".bmp"],
    ["woff", "wOFFxxxx", ".woff"],
    ["wof2", "wOF2xxxx", ".woff2"],
    ["ttf", [0x00, 0x01, 0x00, 0x00], ".ttf"],
    ["otf", "OTTOxxxx", ".otf"],
    ["svg", '<svg xmlns="x"></svg>', ".svg"],
    ["xml-svg", '<?xml version="1"?><svg></svg>', ".svg"],
  ];
  for (const [label, bytes, ext] of cases) {
    it(`should sniff ${label} bytes to ${ext}`, async () => {
      const payload = typeof bytes === "string" ? CSS(bytes) : new Uint8Array(bytes);
      const r = await run(doc("", `<img src="${A}/x">`), {
        [`${A}/x`]: { mime: "application/octet-stream", bytes: payload },
      });
      expect(r.assets[0]?.path.endsWith(ext)).toBe(true);
    });
  }
});

describe("processResources · remaining edges", () => {
  it("should keep an oversized data: url inline without counting it skipped", async () => {
    const data = `data:image/png;base64,${toBase64(new Uint8Array(64).fill(3))}`;
    const r = await run(
      doc("", `<img src="${data}">`),
      {},
      {
        limits: { inlineDataMaxBytes: 1, perAssetBytes: 8 },
      },
    );
    expect(r.html).toBe(doc("", `<img src="${data}">`));
    expect(r.assets.length).toBe(0);
  });

  it("should keep non-http and unresolvable @import urls verbatim", async () => {
    const r = await run(doc(`<link rel="stylesheet" href="${A}/s.css">`), {
      [`${A}/s.css`]: {
        mime: "text/css",
        bytes: CSS(`@import url("ftp://x.css");@import url("http://[bad");`),
      },
    });
    const css = r.assets.find((a) => a.path.endsWith(".css"));
    expect(new TextDecoder().decode(css?.bytes)).toBe(
      `@import url("ftp://x.css");@import url("http://[bad");`,
    );
  });

  it("should count a failed @import fetch as skipped and keep the url", async () => {
    const r = await run(doc(`<link rel="stylesheet" href="${A}/s.css">`), {
      [`${A}/s.css`]: { mime: "text/css", bytes: CSS(`@import url("gone.css");`) },
      [`${A}/gone.css`]: { bytes: "error" },
    });
    expect(r.skipped).toEqual([{ url: `${A}/gone.css`, reason: "fetch_failed" }]);
    const css = r.assets.find((a) => a.path.endsWith(".css"));
    expect(new TextDecoder().decode(css?.bytes)).toBe(`@import url("gone.css");`);
  });

  it("should count a stylesheet landing past the per-asset cap as too_large", async () => {
    const r = await run(
      doc(`<link rel="stylesheet" href="${A}/big.css">`),
      { [`${A}/big.css`]: { mime: "text/css", bytes: CSS(`a{x:y}`) } },
      { limits: { perAssetBytes: 4 } },
    );
    expect(r.skipped).toEqual([{ url: `${A}/big.css`, reason: "too_large" }]);
    expect(r.html).toBe(doc(`<link rel="stylesheet" href="${A}/big.css">`));
  });

  it("should hash deterministically when subtle crypto is absent", async () => {
    vi.stubGlobal("crypto", undefined);
    try {
      const r = await run(doc("", `<img src="${A}/i.png">`), {
        [`${A}/i.png`]: { mime: "image/png", bytes: PNG },
      });
      expect(r.assets[0]?.path).toMatch(/^[0-9a-f]{16}\.png$/u);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("should fetch a granted cross-origin url with credentials omitted", async () => {
    const r = await run(
      doc("", `<img src="${A}/a.png"><img src="${B}/b.png">`),
      {
        [`${A}/a.png`]: { mime: "image/png", bytes: PNG },
        [`${B}/b.png`]: { mime: "image/png", bytes: GIF },
      },
      { canFetchAll: true },
    );
    // Same-origin keeps cookies; cross-origin must not send credentials even under <all_urls>.
    expect(r.calls).toEqual([
      { url: `${A}/a.png`, credentials: "include" },
      { url: `${B}/b.png`, credentials: "omit" },
    ]);
    expect(r.assets.length).toBe(2);
  });

  it("should mime a data url with an empty media type from the sniffed ext", async () => {
    // Attrs and css neutralize a mime-less data: url before decode — the
    // canvas snapshot is the one path that decodes whatever it is handed.
    const data = `data:;base64,${toBase64(PNG)}`;
    const r = await run(
      doc("", `<img data-hr-canvas="c0" alt="">`),
      {},
      {},
      new Map([["c0", data]]),
    );
    expect(r.assets[0]?.path.endsWith(".png")).toBe(true);
    expect(r.assets[0]?.mime).toBe("image/png");
  });
});
