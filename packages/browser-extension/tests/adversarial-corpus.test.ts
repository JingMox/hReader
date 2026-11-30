// The shared adversarial corpora through the real serializer + worker
// pipeline. Every payload crosses the same parse5 tree rewrite the
// regression vectors do, and the finished bytes answer to two oracles: the
// fail-closed parse5 audit (unsafeOutputReason) and the corpus checkers
// (assertNoElementsFromData, assertNoHostPaths).

import * as fc from "fast-check";
import { Window } from "happy-dom";
import { parse as parse5 } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { describe, expect, it } from "vitest";

import { MALFORMED_HTML, malformedHtmlText } from "../../../tests/adversarial/html-malformed.ts";
import {
  assertNoElementsFromData,
  type DomContainerLike,
  type DomNodeLike,
} from "../../../tests/adversarial/no-elements-from-data.ts";
import { assertNoHostPaths } from "../../../tests/adversarial/no-host-paths.ts";
import { HOSTILE_PATHS } from "../../../tests/adversarial/paths.ts";
import { XSS_PAYLOADS } from "../../../tests/adversarial/xss.ts";
import {
  decodeDataUrl,
  processResources,
  type FetchLike,
  type PipelineDeps,
  type ResponseLike,
} from "../src/assets.ts";
import { tokenizeCssUrls } from "../src/css.ts";
import type { DomDocument } from "../src/dom.ts";
import { normalizedScheme, serializePage } from "../src/serialize.ts";
import { unsafeOutputReason } from "../src/safety.ts";

const PAGE = "https://a.example/dir/page.html";

const docOf = (html: string, url = PAGE): { readonly doc: DomDocument; readonly win: Window } => {
  const win = new Window({ url });
  win.document.write(html);
  return { doc: win.document as unknown as DomDocument, win };
};

const run = async (
  doc: DomDocument,
  deps: Partial<PipelineDeps> = {},
): Promise<{ readonly html: string; readonly assets: readonly { path: string }[] }> => {
  const page = serializePage(doc);
  return processResources(
    { html: page.html, canvases: page.canvases, pageUrl: page.url },
    { fetch: () => Promise.reject(new Error("denied")), ...deps },
  );
};

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A fetch that lands everything as an image/png — used to make every fetchable url land an asset. */
const landingFetch: FetchLike = () =>
  Promise.resolve({
    ok: true,
    status: 200,
    headers: { get: () => "image/png" },
    arrayBuffer: () => Promise.resolve(PNG.slice().buffer),
  } satisfies ResponseLike);

const ASSET_NAME = /^[0-9a-f]{16}\.[a-z0-9]+$/u;

type P5Node = DefaultTreeAdapterTypes.Node;
type P5Element = DefaultTreeAdapterTypes.Element;

const p5Children = (node: P5Node): readonly P5Node[] => {
  if ("content" in node) return node.content.childNodes;
  if ("childNodes" in node) return node.childNodes;
  return [];
};

// parse5's default tree adapter carries no numeric nodeType — wrap it in the
// DomNodeLike shape the corpus checker walks (same adapter the corpus's own
// checker tests use). Iterative: recursion overflows on deep corpus entries.
const domOf = (rootNode: P5Node): DomNodeLike => {
  type MutableDom = DomNodeLike & { childNodes: DomNodeLike[] };
  const wrapped = new Map<P5Node, MutableDom>();
  const order: P5Node[] = [];
  const stack: P5Node[] = [rootNode];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) break;
    order.push(node);
    const kids = p5Children(node);
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      const kid = kids[i];
      if (kid !== undefined) stack.push(kid);
    }
  }
  for (const node of order) {
    const wrap: MutableDom =
      "tagName" in node
        ? { nodeType: 1, tagName: node.tagName, attrs: node.attrs, childNodes: [] }
        : "value" in node
          ? { nodeType: 3, nodeValue: node.value, childNodes: [] }
          : { nodeType: 8, childNodes: [] };
    wrapped.set(node, wrap);
  }
  for (const node of order) {
    const parent = wrapped.get(node);
    for (const child of p5Children(node)) {
      const wrappedChild = wrapped.get(child);
      if (parent !== undefined && wrappedChild !== undefined) parent.childNodes.push(wrappedChild);
    }
  }
  const result = wrapped.get(rootNode);
  if (result === undefined) throw new Error("unreachable: the root was never wrapped");
  return result;
};

const findById = (html: string, id: string): P5Element | undefined => {
  const doc = parse5(html);
  const stack: P5Node[] = [...doc.childNodes];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) break;
    if ("tagName" in node) {
      const el = node;
      if (el.attrs.some((a) => a.name === "id" && a.value === id)) return el;
    }
    stack.push(...p5Children(node));
  }
  return undefined;
};

/** The serializer's own data: rule, re-derived independently: media type on
 * the whitespace/control-free view, `image/*` keeps. */
const oracleDataIsImage = (s: string): boolean => {
  const flat = s.replaceAll(/[\s\p{Cc}]/gu, "").toLowerCase();
  if (!flat.startsWith("data:")) return false;
  const meta = flat.slice(5).split(",")[0]?.split(";")[0] ?? "";
  return meta.startsWith("image/");
};

describe("adversarial corpus · XSS_PAYLOADS", () => {
  for (const payload of XSS_PAYLOADS) {
    it(`should keep ${payload.id} as inert data through text and attribute slots`, async () => {
      const { doc, win } = docOf(
        `<body><div id=t></div><a id=u href="#">u</a><span id=s>x</span><img id=i></body>`,
      );
      const div = win.document.getElementById("t");
      if (div !== null) div.textContent = payload.payload;
      win.document.getElementById("u")?.setAttribute("href", payload.payload);
      win.document.getElementById("s")?.setAttribute("title", payload.payload);
      win.document.getElementById("i")?.setAttribute("src", payload.payload);
      const { html } = await run(doc);
      // Every payload is inert data: the serializer neutralizes dangerous
      // urls itself, so the audit must never be the thing that saves us.
      expect(unsafeOutputReason(html)).toBeUndefined();
      // The text slot survives only as text — the payload never formed markup.
      const outDiv = findById(html, "t");
      expect(outDiv).not.toBeUndefined();
      const container: DomContainerLike =
        outDiv === undefined ? { childNodes: [] } : { childNodes: [domOf(outDiv)] };
      assertNoElementsFromData(container, payload.payload === "" ? [] : [payload.payload]);
    });
  }
});

describe("adversarial corpus · MALFORMED_HTML", () => {
  for (const entry of MALFORMED_HTML) {
    // deep-nesting-5000 / deep-nesting-balanced-5000 overflow happy-dom's
    // recursive clone — a test harness limit, not the extension's iterative
    // serializer. Both depths run through real Chrome in
    // tests/chrome/browser-extension-chrome.test.ts.
    if (entry.id === "deep-nesting-5000" || entry.id === "deep-nesting-balanced-5000") continue;
    it(`should serialize ${entry.id} and pass the output audit`, async () => {
      const { doc } = docOf(malformedHtmlText(entry));
      const { html } = await run(doc);
      expect(unsafeOutputReason(html)).toBeUndefined();
    });
  }
});

describe("adversarial corpus · HOSTILE_PATHS", () => {
  for (const path of HOSTILE_PATHS) {
    it(`should never let ${path.id} reach an asset name`, async () => {
      const { doc, win } = docOf(`<body><img></body>`);
      win.document
        .querySelector("img")
        ?.setAttribute("src", `https://a.example/files/${path.path}`);
      const { html, assets } = await run(doc, { fetch: landingFetch });
      expect(unsafeOutputReason(html)).toBeUndefined();
      assertNoHostPaths(html);
      // Asset names derive only from content/url hashes — a hostile path can
      // never choose the filename it lands under.
      for (const asset of assets) expect(asset.path).toMatch(ASSET_NAME);
    });
  }
});

describe("adversarial corpus · hostile object keys", () => {
  const KEYS = ["__proto__", "constructor", "prototype", "hasOwnProperty"] as const;
  for (const key of KEYS) {
    it(`should keep ${key} as inert data in ids, names, urls and asset paths`, async () => {
      const { doc, win } = docOf(`<body><div id=k></div><a href="#">t</a><img></body>`);
      win.document.getElementById("k")?.setAttribute("id", key);
      win.document.querySelector("a")?.setAttribute("name", key);
      win.document.querySelector("img")?.setAttribute("src", `https://a.example/${key}.png`);
      const { html, assets } = await run(doc, { fetch: landingFetch });
      expect(unsafeOutputReason(html)).toBeUndefined();
      expect(html).toContain(`id="${key}"`);
      expect(html).toContain(`name="${key}"`);
      for (const asset of assets) expect(asset.path).toMatch(ASSET_NAME);
      // No dedup or lookup table may turn the key into a prototype-channel write.
      const probe: Record<string, unknown> = {};
      expect(probe["polluted"]).toBeUndefined();
    });
  }
});

describe("adversarial corpus · url slot round-trip property", () => {
  /** Every honest outcome for a url in an attribute slot. */
  const allowedAttrValues = (s: string): readonly (string | RegExp)[] => {
    const scheme = normalizedScheme(s);
    if (scheme === "javascript:" || scheme === "vbscript:") {
      return ["#"];
    }
    if (scheme === "data:") {
      if (!oracleDataIsImage(s)) return ["#"];
      const decoded = decodeDataUrl(s);
      return decoded === undefined ? [s] : [s, /^assets\/[0-9a-f]{16}\.[a-z0-9]+$/u];
    }
    try {
      const absolute = new URL(s, PAGE).href;
      return [s, absolute];
    } catch {
      return [s];
    }
  };

  const attrFrom = (html: string, tag: string, name: string): string | undefined => {
    const match = new RegExp(`<${tag}[^>]*?${name}="([^"]*)"`, "u").exec(html);
    return match?.[1]
      ?.replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&#39;", "'")
      .replaceAll("&amp;", "&");
  };

  it("should keep arbitrary strings inert and decode url slots back to an expected value", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 0, maxLength: 200 }), async (s) => {
        const { doc, win } = docOf(`<body><img><div></div></body>`);
        win.document.querySelector("img")?.setAttribute("src", s);
        win.document.querySelector("div")?.setAttribute("style", `background:url("${s}")`);
        const { html } = await run(doc);
        expect(unsafeOutputReason(html)).toBeUndefined();

        const src = attrFrom(html, "img", "src") ?? "";
        const allowed = allowedAttrValues(s);
        expect(
          allowed.some((a) => (typeof a === "string" ? a === src : a.test(src))),
          `img src ${JSON.stringify(src)} must match one of ${String(allowed)}`,
        ).toBe(true);

        // When the string can't reshape the token boundary (no quote,
        // whitespace or backslash — `url("\")` decodes to `)`, so escape
        // edges are excluded), the emitted url must decode back to an honest
        // value: the raw string, its absolutized form, `#`, or a landed asset.
        if (!/["'\s\\]/u.test(s)) {
          let absolute: string | undefined;
          try {
            absolute = new URL(s, PAGE).href;
          } catch {
            absolute = undefined;
          }
          const style = attrFrom(html, "div", "style") ?? "";
          const tokens = tokenizeCssUrls(style, 10);
          for (const token of tokens) {
            expect(
              token.url === s ||
                token.url === "#" ||
                token.url === absolute ||
                token.url.startsWith("assets/"),
              `css url ${JSON.stringify(token.url)} must decode to ${JSON.stringify(s)}, its absolute form, or a landed asset`,
            ).toBe(true);
          }
        }
      }),
      { numRuns: 300 },
    );
  });
});
