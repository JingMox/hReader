// This layer owns `classifyDocument`'s three-way stability and exclusivity on edge documents —
// every assertion locks both "the verdict" and "the articles count"; two calls must judge
// byte-identically.

import { describe, expect, it } from "vitest";

import { classifyDocument, loadDocument, parseHtml } from "../src/index";
import type { Classification } from "../src/index";

const cls = (html: string): Classification => classifyDocument(parseHtml(html));

/** Stability: the same input judged twice gives equal results; the verdict is always one of the three values. */
const stable = (html: string): Classification => {
  const once = cls(html);
  const twice = cls(html);
  expect(twice).toEqual(once);
  expect(["managed", "normalizable", "foreign"]).toContain(once.cls);
  return once;
};

describe("classifyDocument · empty and skeleton", () => {
  it.each([
    ["empty string", ""],
    ["whitespace only", "  \n\t  "],
    ["BOM only", "\uFEFF"],
    ["only doctype", "<!doctype html>"],
    ["doctype + empty html", "<!doctype html><html></html>"],
    ["head only, no body", "<!doctype html><html><head><title>t</title></head></html>"],
    ["comment only", "<!-- nothing -->"],
  ])("should classify %s as foreign with zero articles", (_name, html) => {
    const result = stable(html);

    expect(result.cls).toBe("foreign");
    expect(result.articles).toBe(0);
    expect(result.reason).toBeDefined();
  });
});

describe("classifyDocument · article counts", () => {
  it("should count a bare article at top level (parser moves it into body)", () => {
    expect(stable('<article data-hr-id="a"><p>x</p></article>').cls).toBe("managed");
  });

  it("should count every article including nested and non-body placements", () => {
    expect(stable("<article>a<article>b</article></article>").articles).toBe(2);
    expect(
      stable('<body><div><article data-hr-id="a">x</article></div><article>y</article></body>')
        .articles,
    ).toBe(2);
  });

  it("should report foreign even when one of several articles has a valid id", () => {
    const result = stable('<article data-hr-id="a">x</article><article>y</article>');

    expect(result.cls).toBe("foreign");
    expect(result.articles).toBe(2);
  });
});

describe("classifyDocument · forged and malformed ids", () => {
  it("should treat a forged valid-shaped data-hr-id as managed (id presence is the whole test)", () => {
    // A foreign document forges `data-hr-id="root"`: classify only looks at "a legal id on
    // article" and cannot tell true from forged — that is the established convention, and
    // downstream (normalize/patch) does not judge again.
    expect(stable('<article data-hr-id="root"><p>x</p></article>').cls).toBe("managed");
  });

  it.each([
    ["empty value", 'data-hr-id=""'],
    ["space inside", 'data-hr-id="a b"'],
    ["starts with digit", 'data-hr-id="1abc"'],
    ["too long", `data-hr-id="a${"b".repeat(64)}"`],
    ["illegal char", 'data-hr-id="a.b"'],
    ["unicode escape lookalike", 'data-hr-id="a\\u0041"'],
  ])("should classify article with %s as normalizable", (_name, attr) => {
    expect(stable(`<article ${attr}><p>x</p></article>`).cls).toBe("normalizable");
  });

  it("should keep normalizable when the attribute is present but value-less", () => {
    expect(stable("<article data-hr-id><p>x</p></article>").cls).toBe("normalizable");
  });

  it("should read the first value when data-hr-id is duplicated on the article", () => {
    // parse5 keeps the first of duplicated attributes: first legal → managed; first illegal → normalizable.
    expect(stable('<article data-hr-id="good" data-hr-id="bad id"><p>x</p></article>').cls).toBe(
      "managed",
    );
    expect(stable('<article data-hr-id="bad id" data-hr-id="good"><p>x</p></article>').cls).toBe(
      "normalizable",
    );
  });
});

describe("classifyDocument · article inside inert/foreign content", () => {
  it("should count an article inside <template> (inert content still counts)", () => {
    // Current convention: tree traversal enters template.content, so an inert article counts too.
    // A foreign page with `<template><article>` is judged normalizable/managed rather than foreign — records current behavior.
    expect(stable("<template><article>x</article></template>").cls).toBe("normalizable");
    expect(stable('<template><article data-hr-id="a">x</article></template>').cls).toBe("managed");
  });

  it("should count an article inside <noscript> (scripting-disabled parse)", () => {
    expect(stable('<noscript><article data-hr-id="a">x</article></noscript>').cls).toBe("managed");
  });

  it("should count a tag named article inside <svg> foreign content", () => {
    // `<svg><article>` is not HTML's article (article is not on the foreign breakout list), but
    // this tree carries no namespace info, so a tag match counts — records current behavior.
    expect(stable('<svg><article data-hr-id="a"></article></svg>').cls).toBe("managed");
  });

  it("should ignore an article tag inside a frameset document (parser drops it)", () => {
    const result = stable("<frameset><article>x</article></frameset>");

    expect(result.cls).toBe("foreign");
    expect(result.articles).toBe(0);
  });
});

describe("classifyDocument · large documents and loadDocument consistency", () => {
  it("should classify a large document with the article at the end", () => {
    const padding = `<div>${"<p>填充</p>".repeat(200)}</div>`.repeat(40);
    const result = stable(`${padding}<article data-hr-id="a"><p>x</p></article>`);

    expect(result.cls).toBe("managed");
    expect(result.articles).toBe(1);
  });

  it("should agree with loadDocument: managed ⇒ derive succeeds, others ⇒ ok:false", () => {
    const managed = parseHtml('<article data-hr-id="a"><p>x</p></article>');
    const normalizable = parseHtml("<article><p>x</p></article>");
    const foreign = parseHtml("<p>x</p>");

    expect(loadDocument(managed).ok).toBe(true);
    expect(loadDocument(normalizable)).toMatchObject({
      ok: false,
      classification: { cls: "normalizable" },
    });
    expect(loadDocument(foreign)).toMatchObject({
      ok: false,
      classification: { cls: "foreign" },
    });
  });

  it("should keep the load gate consistent for every cls value", () => {
    for (const html of [
      '<article data-hr-id="a">x</article>',
      "<article>x</article>",
      "<p>x</p>",
      "<article>a</article><article>b</article>",
      "",
    ]) {
      const parsed = parseHtml(html);
      const load = loadDocument(parsed);
      expect(load.ok).toBe(classifyDocument(parsed).cls === "managed");
    }
  });
});
