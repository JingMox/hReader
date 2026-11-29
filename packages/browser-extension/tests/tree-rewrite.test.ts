// Round-2 regressions (N1-N3): resource urls are data, never markup — a value
// that happens to contain a former marker's bytes, or css text containing raw
// markup, must round-trip through the pipeline unchanged and stay inert. The
// finished html is re-parsed with parse5 and read off the tree, never by
// string search.

import { Window } from "happy-dom";
import { parse as parse5 } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { describe, expect, it } from "vitest";

import { processResources, type FetchLike, type PipelineDeps } from "../src/assets.ts";
import type { DomDocument } from "../src/dom.ts";
import { unsafeOutputReason } from "../src/safety.ts";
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
): Promise<{ readonly html: string }> => {
  const page = serializePage(doc);
  return processResources(
    { html: page.html, canvases: page.canvases, pageUrl: page.url },
    { fetch: refusingFetch, ...deps },
  );
};

// ---- independent parse5 walk of the emitted tree ----

type P5Node = DefaultTreeAdapterTypes.Node;
type P5Element = DefaultTreeAdapterTypes.Element;
type P5Parent = DefaultTreeAdapterTypes.ParentNode;

const childrenOf = (node: P5Node | P5Parent): readonly P5Node[] =>
  "content" in node ? node.content.childNodes : "childNodes" in node ? node.childNodes : [];

const elementsOf = (root: P5Node | P5Parent): P5Element[] => {
  // Push children reversed so pop() yields preorder document order.
  const out: P5Element[] = [];
  const stack: P5Node[] = [...childrenOf(root)].reverse();
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) break;
    if ("tagName" in node) out.push(node);
    stack.push(...[...childrenOf(node)].reverse());
  }
  return out;
};

const attrOf = (el: P5Element | undefined, name: string): string | undefined =>
  el?.attrs.find((a) => a.name === name)?.value;

const textOf = (el: P5Element | undefined): string =>
  el === undefined ? "" : el.childNodes.map((c) => ("value" in c ? c.value : "")).join("");

describe("N1 · urls that embed former marker shapes stay inert data", () => {
  it("should round-trip an img src containing a former marker string exactly", async () => {
    const url = "https://a.example/p__hreader_res_0_1_.png";
    const { doc, win } = docOf(`<body><img><style></style></body>`);
    win.document.querySelector("img")?.setAttribute("src", url);
    const style = win.document.querySelector("style");
    if (style !== null) {
      style.textContent = `"><a href=https://evil.example/>pwn<x"`;
    }
    const { html } = await run(doc);
    expect(unsafeOutputReason(html)).toBeUndefined();
    const elements = elementsOf(parse5(html));
    const img = elements.find((el) => el.tagName === "img");
    expect(attrOf(img, "src")).toBe(url);
    // The hostile css text never became markup — no anchor, no pwn element.
    expect(elements.some((el) => el.tagName === "a")).toBe(false);
    expect(attrOf(img, "src")).not.toContain("assets/");
  });

  it("should round-trip every former marker shape embedded in urls", async () => {
    const shapes = [
      "__hreader_res_0_0_",
      "__hreader_res_0_1_",
      "__hreader_res_1_0_",
      "__hreader_res_9_12_",
    ];
    const { doc, win } = docOf(`<body><div></div></body>`);
    const div = win.document.querySelector("div");
    for (const [i, shape] of shapes.entries()) {
      const img = win.document.createElement("img");
      img.setAttribute("src", `https://a.example/${String(i)}${shape}x.png`);
      div?.appendChild(img);
    }
    const { html } = await run(doc);
    const imgs = elementsOf(parse5(html)).filter((el) => el.tagName === "img");
    expect(imgs.length).toBe(shapes.length);
    for (const [i, el] of imgs.entries()) {
      expect(attrOf(el, "src")).toBe(`https://a.example/${String(i)}${shapes[i] ?? ""}x.png`);
    }
  });

  it("should keep stylesheet text that contains raw markup inert in the output tree", async () => {
    const hostile = `"><a href=https://evil.example/>pwn<x"`;
    const { doc, win } = docOf(`<body><style></style></body>`);
    const style = win.document.querySelector("style");
    if (style !== null) style.textContent = hostile;
    const { html } = await run(doc);
    expect(unsafeOutputReason(html)).toBeUndefined();
    const elements = elementsOf(parse5(html));
    expect(elements.some((el) => el.tagName === "a")).toBe(false);
    const out = elements.find((el) => el.tagName === "style");
    // The text survives as text — decoded back it is the exact hostile string.
    expect(textOf(out).replaceAll("\\/", "/")).toContain(">pwn<x");
  });
});

describe("N2 · data: urls inside css keep fonts, still drop documents", () => {
  const cssCases: [string, string][] = [
    ["font woff2", "data:font/woff2;base64,AAAA"],
    ["application/font-woff", "data:application/font-woff;base64,AAAA"],
    ["application/x-font-ttf", "data:application/x-font-ttf;base64,AAAA"],
    ["application/vnd.ms-fontobject", "data:application/vnd.ms-fontobject;base64,AAAA"],
  ];
  for (const [label, url] of cssCases) {
    it(`should keep ${label} in a css url()`, async () => {
      const { doc, win } = docOf(`<body><style></style></body>`);
      const style = win.document.querySelector("style");
      if (style !== null) {
        style.textContent = `@font-face{src:url(${url}) format("woff2")}`;
      }
      const { html } = await run(doc);
      expect(unsafeOutputReason(html)).toBeUndefined();
      const out = elementsOf(parse5(html)).find((el) => el.tagName === "style");
      expect(textOf(out)).toContain(`url("${url}")`);
      expect(textOf(out)).not.toContain('url("#")');
    });
  }

  it('should still collapse a document data: url inside css to url("#")', async () => {
    const { doc, win } = docOf(`<body><style></style></body>`);
    const style = win.document.querySelector("style");
    if (style !== null) {
      style.textContent = `a{x:url(data:text/html,<b>y</b>)}b{z:url(data:image/png;base64,AA==)}`;
    }
    const { html } = await run(doc);
    const out = elementsOf(parse5(html)).find((el) => el.tagName === "style");
    expect(textOf(out)).toContain('a{x:url("#")}');
    expect(textOf(out)).toContain('b{z:url("data:image/png;base64,AA==")}');
  });
});

describe("N3 · SMIL animation elements are removed everywhere", () => {
  it("should drop every SMIL animation element from the serialized html", () => {
    const { doc } = docOf(
      `<body><svg>` +
        `<a><animate attributeName="href" to="javascript:alert(1)"/></a>` +
        `<a><set attributeName="xlink:href" to="javascript:alert(1)"/></a>` +
        `<animate attributeName="x" from="javascript:alert(1)"/>` +
        `<animate attributeName="y" by="javascript:alert(1)"/>` +
        `<animate attributeName="z" values="a;javascript:alert(1)"/>` +
        `<animateMotion path="M0 0"/><animateTransform type="rotate"/><discard/>` +
        `</svg></body>`,
    );
    const html = serializePage(doc).html;
    for (const tag of ["animate", "set", "animatemotion", "animatetransform", "discard"]) {
      expect(
        elementsOf(parse5(html)).every((el) => el.tagName.toLowerCase() !== tag),
        `no <${tag}> may reach the output`,
      ).toBe(true);
    }
    // The anchors and the svg itself stay.
    const elements = elementsOf(parse5(html));
    expect(elements.some((el) => el.tagName === "svg")).toBe(true);
    expect(elements.filter((el) => el.tagName === "a").length).toBe(2);
    expect(unsafeOutputReason(html)).toBeUndefined();
  });

  it("should also drop SMIL elements the page-side parse keeps inside <template>", () => {
    const { doc } = docOf(
      `<body><template><svg><animate attributeName="href" to="javascript:x"/></svg></template></body>`,
    );
    const html = serializePage(doc).html;
    expect(elementsOf(parse5(html)).every((el) => el.tagName.toLowerCase() !== "animate")).toBe(
      true,
    );
  });

  it("should refuse a crafted final html containing any SMIL animation element", () => {
    for (const inner of [
      `<svg><animate attributeName="href" to="x"/></svg>`,
      `<svg><set attributeName="href" to="x"/></svg>`,
      `<svg><animateMotion/></svg>`,
      `<svg><animateTransform/></svg>`,
      `<svg><discard/></svg>`,
      `<svg><a><animate attributeName="href" to="javascript:alert(1)"/></a></svg>`,
      `<template><svg><animate to="x"/></svg></template>`,
    ]) {
      expect(unsafeOutputReason(inner)).not.toBeUndefined();
    }
  });

  it("should refuse SMIL elements that arrive through the pipeline input", async () => {
    const { doc } = docOf(
      `<body><svg><a><animate attributeName="href" to="javascript:alert(1)"/></a></svg></body>`,
    );
    const { html } = await run(doc);
    expect(unsafeOutputReason(html)).toBeUndefined();
    expect(elementsOf(parse5(html)).every((el) => el.tagName.toLowerCase() !== "animate")).toBe(
      true,
    );
  });
});

describe("tree rewrite · depth", () => {
  it("should rewrite a 5000-deep balanced page without a stack overflow", async () => {
    const depth = 5000;
    const input =
      `<div>`.repeat(depth) +
      `<img src="https://a.example/deep.png"><style>a{x:url(https://a.example/s.png)}</style>` +
      `</div>`.repeat(depth);
    const r = await processResources({ html: input, pageUrl: PAGE }, { fetch: refusingFetch });
    expect(unsafeOutputReason(r.html)).toBeUndefined();
    // The img keeps its (unfetched) absolute url; the element count is intact.
    expect(elementsOf(parse5(r.html)).filter((el) => el.tagName === "div").length).toBe(depth);
    expect(
      elementsOf(parse5(r.html)).some(
        (el) => el.tagName === "img" && attrOf(el, "src") === "https://a.example/deep.png",
      ),
    ).toBe(true);
  });

  it("should rewrite a 5000-deep unclosed page the same way", async () => {
    const input = `<div>`.repeat(5000) + `<img src="https://a.example/deep.png">`;
    const r = await processResources({ html: input, pageUrl: PAGE }, { fetch: refusingFetch });
    expect(unsafeOutputReason(r.html)).toBeUndefined();
    expect(elementsOf(parse5(r.html)).some((el) => el.tagName === "img")).toBe(true);
  });
});
