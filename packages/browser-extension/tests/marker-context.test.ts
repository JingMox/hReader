// The output tree is the whole story now: a hostile value crossing a rewrite
// slot can never become live markup, because the worker assigns attribute
// values on the parse5 tree (parse5 escapes on emission), style raw text never
// emits a literal `</`, and every css URL token is re-emitted as a quoted
// `url("…")` form. Each case drives the real serializer + pipeline, re-parses
// the final HTML with parse5, and asserts the hostile value stayed data —
// plus an exact decode round-trip where the value is expected to survive.

import { Window } from "happy-dom";
import { parse as parse5 } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { describe, expect, it } from "vitest";

import { processResources, type FetchLike, type PipelineDeps } from "../src/assets.ts";
import { decodeCssEscapes } from "../src/css.ts";
import type { DomDocument } from "../src/dom.ts";
import { serializePage } from "../src/serialize.ts";

const PAGE = "https://a.example/dir/page.html";

const docOf = (html: string, url = PAGE): { readonly doc: DomDocument; readonly win: Window } => {
  const win = new Window({ url });
  win.document.write(html);
  return { doc: win.document as unknown as DomDocument, win };
};

/** A fetch that answers nothing — every url stays unfetched/skipped. */
const refusingFetch: FetchLike = () => Promise.reject(new Error("denied"));

const run = async (
  doc: DomDocument,
  deps: Partial<PipelineDeps> = {},
): Promise<{ readonly html: string; readonly assets: readonly unknown[] }> => {
  const page = serializePage(doc);
  return processResources(
    { html: page.html, canvases: page.canvases, pageUrl: page.url },
    { fetch: refusingFetch, ...deps },
  );
};

// ---- parse5 oracle: what a hostile splice must never produce ----

type P5Node = DefaultTreeAdapterTypes.Node;
type P5Element = DefaultTreeAdapterTypes.Element;
type P5Parent = DefaultTreeAdapterTypes.ParentNode;

const URL_ATTRS = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "poster",
  "data",
  "background",
  "cite",
  "longdesc",
  "ping",
  "profile",
  "manifest",
  "xlink:href",
]);

const flat = (v: string): string => v.replace(/[\s\p{Cc}]/gu, "");

const dangerousUrl = (v: string): boolean => {
  const f = flat(v).toLowerCase();
  return f.startsWith("javascript:") || f.startsWith("vbscript:") || f.startsWith("data:text/html");
};

const srcsetUrls = (v: string): readonly string[] =>
  v
    .split(",")
    .map((part) => part.trim().split(/\s+/u)[0] ?? "")
    .filter((u) => u !== "");

/** Every reason the re-parsed output would still be hostile — empty means clean. */
const dangersIn = (root: P5Parent): string[] => {
  const out: string[] = [];
  const stack: P5Node[] = [...root.childNodes];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) break;
    if (node.nodeName === "#text") continue;
    if ("tagName" in node) {
      const el = node;
      if (el.tagName === "script") out.push("script element");
      if (el.tagName === "meta") {
        const eq = el.attrs.find((a) => a.name === "http-equiv")?.value ?? "";
        if (eq.trim().toLowerCase() === "refresh") out.push("meta refresh");
      }
      if (el.tagName === "style") {
        const text = el.childNodes.map((c) => ("value" in c ? c.value : "")).join("");
        if (text.toLowerCase().includes("</style")) out.push("literal </style in style text");
      }
      for (const attr of el.attrs) {
        if (attr.name.startsWith("on")) out.push(`handler attribute ${attr.name}`);
        if (attr.name === "srcset") {
          for (const u of srcsetUrls(attr.value)) {
            if (dangerousUrl(u)) out.push(`dangerous srcset url ${u}`);
          }
        } else if (URL_ATTRS.has(attr.name) && dangerousUrl(attr.value)) {
          out.push(`dangerous ${attr.name} url`);
        }
      }
    }
    if (node.nodeName === "template" && "content" in node) {
      stack.push((node as { content: P5Parent }).content);
    }
    if ("childNodes" in node) {
      stack.push(...node.childNodes);
    }
  }
  return out;
};

const parseOut = (
  html: string,
): { readonly dangers: readonly string[]; readonly doc: P5Parent } => {
  const doc = parse5(html);
  return { dangers: dangersIn(doc), doc };
};

const findEl = (root: P5Parent, tag: string, nth = 0): P5Element | undefined => {
  const found: P5Element[] = [];
  const stack: P5Node[] = [...root.childNodes];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) break;
    if ("tagName" in node && node.tagName === tag) {
      found.push(node);
    }
    if (node.nodeName === "template" && "content" in node) {
      stack.push((node as { content: P5Parent }).content);
    }
    if ("childNodes" in node) stack.push(...node.childNodes);
  }
  return found[nth];
};

const attrOf = (el: P5Element | undefined, name: string): string | undefined =>
  el?.attrs.find((a) => a.name === name)?.value;

describe("tree rewrite · style-text context", () => {
  it("should keep a literal </style><script> in a <style> body from breaking out", async () => {
    const { doc, win } = docOf(`<body><style></style></body>`);
    const style = win.document.querySelector("style");
    if (style !== null) {
      style.textContent = `a{background:red}</style><script>alert(1)</script>`;
    }
    const { html } = await run(doc);
    const { dangers, doc: out } = parseOut(html);
    expect(dangers).toEqual([]);
    const text = findEl(out, "style")
      ?.childNodes.map((c) => ("value" in c ? c.value : ""))
      .join("");
    expect(decodeCssEscapes(text ?? "")).toContain("</style><script>alert(1)</script>");
  });

  it("should keep an unfetched url() containing </style><script> inside <style> text", async () => {
    // textContent assignment, not document.write: a literal `</style>` in the
    // source would close the element before the serializer ever sees the url.
    const { doc, win } = docOf(`<body><style></style></body>`);
    const style = win.document.querySelector("style");
    if (style !== null) {
      style.textContent = `a{background:url("x</style><script>alert(1)</script>")}`;
    }
    const { html } = await run(doc);
    const { dangers, doc: out } = parseOut(html);
    expect(dangers).toEqual([]);
    const text = findEl(out, "style")
      ?.childNodes.map((c) => ("value" in c ? c.value : ""))
      .join("");
    // The serializer absolutizes the url — WHATWG percent-encodes the `<`s —
    // so the decoded text carries the encoded absolute form, inert either way.
    expect(text ?? "").not.toContain("</style");
    expect(decodeCssEscapes(text ?? "")).toContain("x%3C/style%3E%3Cscript%3E");
  });

  it("should keep an unfetched @import containing </style><script> inside <style> text", async () => {
    const { doc, win } = docOf(`<body><style></style></body>`);
    const style = win.document.querySelector("style");
    if (style !== null) {
      style.textContent = `@import "x</style><script>alert(1)</script>";`;
    }
    const { html } = await run(doc);
    const { dangers, doc: out } = parseOut(html);
    expect(dangers).toEqual([]);
    const text = findEl(out, "style")
      ?.childNodes.map((c) => ("value" in c ? c.value : ""))
      .join("");
    expect(text ?? "").not.toContain("</style");
    expect(decodeCssEscapes(text ?? "")).toContain("x%3C/style%3E%3Cscript%3E");
  });

  it("should keep adoptedStyleSheets cssText containing </style><script> inside style text", async () => {
    const { doc } = docOf(`<body><p>x</p></body>`);
    Object.defineProperty(doc, "adoptedStyleSheets", {
      value: [
        {
          cssRules: [{ cssText: `a{content:"</style><script>alert(1)</script>"}` }],
        },
      ],
    });
    const { html } = await run(doc);
    const { dangers } = parseOut(html);
    expect(dangers).toEqual([]);
  });
});

describe("tree rewrite · attr context", () => {
  it("should keep a raw quote in a kept data: img src from splitting the attribute", async () => {
    const hostile = `data:image/png,x" onmouseover="alert(1)`;
    const { doc, win } = docOf(`<body><img></body>`);
    win.document.querySelector("img")?.setAttribute("src", hostile);
    const { html } = await run(doc);
    const { dangers, doc: out } = parseOut(html);
    expect(dangers).toEqual([]);
    const img = findEl(out, "img");
    expect(attrOf(img, "src")).toBe(hostile);
    expect(img?.attrs.filter((a) => a.name.startsWith("on"))).toEqual([]);
  });

  it("should keep a raw quote in a declined cross-origin link href from splitting the attribute", async () => {
    const hostile = `https://b.example/x.css" media="evil`;
    const { doc, win } = docOf(`<body><link rel="stylesheet"></body>`);
    win.document.querySelector("link")?.setAttribute("href", hostile);
    const { html } = await run(doc, { canFetchAll: false });
    const { dangers, doc: out } = parseOut(html);
    expect(dangers).toEqual([]);
    const link = findEl(out, "link");
    // The serializer absolutizes — WHATWG percent-encodes `"` in the path —
    // and the escape keeps the encoded form inside the attribute.
    expect(attrOf(link, "href")).toBe(new URL(hostile, PAGE).href);
    expect(link?.attrs.some((a) => a.name === "media" && a.value === "evil")).toBe(false);
  });

  it("should keep a raw quote in a declined cross-origin img src from splitting the attribute", async () => {
    const hostile = `https://b.example/x.png"'<>&`;
    const { doc, win } = docOf(`<body><img></body>`);
    win.document.querySelector("img")?.setAttribute("src", hostile);
    const { html } = await run(doc, { canFetchAll: false });
    const { dangers, doc: out } = parseOut(html);
    expect(dangers).toEqual([]);
    const img = findEl(out, "img");
    expect(attrOf(img, "src")).toBe(new URL(hostile, PAGE).href);
    expect(img?.attrs.length).toBe(1);
  });

  it("should keep a raw quote inside a data: srcset candidate from splitting the attribute", async () => {
    const hostile = `data:image/png,a" onmouseover="1 1x`;
    const { doc, win } = docOf(`<body><img></body>`);
    win.document.querySelector("img")?.setAttribute("srcset", hostile);
    const { html } = await run(doc);
    const { dangers, doc: out } = parseOut(html);
    expect(dangers).toEqual([]);
    const img = findEl(out, "img");
    expect(attrOf(img, "srcset")).toBe(hostile);
    expect(img?.attrs.filter((a) => a.name.startsWith("on"))).toEqual([]);
  });
});

describe("tree rewrite · style-attr context", () => {
  it("should keep a raw quote inside a style-attr url() from splitting the attribute", async () => {
    const { doc, win } = docOf(`<body><div></div></body>`);
    win.document.querySelector("div")?.setAttribute("style", `background:url(x" onmouseover="1)`);
    const { html } = await run(doc);
    const { dangers, doc: out } = parseOut(html);
    expect(dangers).toEqual([]);
    const div = findEl(out, "div");
    expect(div?.attrs.every((a) => !a.name.startsWith("on"))).toBe(true);
    const style = attrOf(div, "style") ?? "";
    expect(style).not.toBe("");
    // The serializer absolutizes the url — WHATWG percent-encodes the quote —
    // so the decoded token carries the encoded absolute form, inert either way.
    expect(decodeCssEscapes(style)).toContain(`x%22%20onmouseover=%221`);
  });

  it("should keep a data: url inside a style attr inline and inert", async () => {
    const { doc, win } = docOf(`<body><div></div></body>`);
    win.document
      .querySelector("div")
      ?.setAttribute("style", `background:url("data:image/png,a%22%20onmouseover%3D1")`);
    const { html } = await run(doc);
    const { dangers } = parseOut(html);
    expect(dangers).toEqual([]);
  });
});
