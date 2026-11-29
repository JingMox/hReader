// This layer: sanitizeCaptureHtml — the host-side re-scrub of captured pages; every check re-parses the output.

import { describe, expect, it } from "vitest";

import { sanitizeCaptureHtml } from "../../src/capture/sanitize";
import { parseHtml } from "../../src/html/parse";
import type { HtmlElementNode, HtmlNode } from "../../src/html/constants";

const elementsOf = (root: HtmlNode): readonly HtmlElementNode[] => {
  const out: HtmlElementNode[] = [];
  const stack: HtmlNode[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.kind === "element") out.push(node);
    if (node.kind === "element" || node.kind === "document") {
      // Reversed so the LIFO pop yields document order.
      for (let index = node.children.length - 1; index >= 0; index -= 1) {
        const child = node.children[index];
        if (child !== undefined) stack.push(child);
      }
    }
  }
  return out;
};

/** Every element in the re-parsed output, for executable-surface assertions. */
const parseElements = (html: string): readonly HtmlElementNode[] =>
  elementsOf(parseHtml(html).root);

// The capture preset keeps presentation: forms, templates, styles and media
// elements stay — only elements that can run code or re-frame the document go.
const EXECUTABLE_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "frame",
  "frameset",
  "noscript",
  "base",
  "isindex",
  "portal",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "discard",
]);

const DANGEROUS_URL = /^\s*(?:javascript|vbscript):/iu;

describe("sanitizeCaptureHtml", () => {
  it("should drop script elements and event-handler attributes", () => {
    const out = sanitizeCaptureHtml(
      `<!doctype html><html><head><title>t</title><script>alert(1)</script></head>` +
        `<body><p onclick="x()" onmouseover="y">hi</p><img src="a.png" onerror="z()"></body></html>`,
    );
    for (const el of parseElements(out)) {
      expect(EXECUTABLE_TAGS.has(el.tag), `unexpected <${el.tag}>`).toBe(false);
      for (const [name] of el.attrs) {
        expect(name.startsWith("on"), `unexpected ${name}`).toBe(false);
      }
    }
    expect(out).not.toContain("alert(1)");
    expect(out).toContain("<p");
    expect(out).toContain("hi");
  });

  it("should neutralize javascript:/vbscript:/data: link hrefs but keep https links", () => {
    const out = sanitizeCaptureHtml(
      `<a href="javascript:alert(1)">a</a><a href="vbscript:x">b</a>` +
        `<a href="data:text/html,<script>">c</a><a href="https://ex.com/p">d</a>`,
    );
    const anchors = parseElements(out).filter((el) => el.tag === "a");
    const hrefs = anchors.map((el) => el.attrs.find(([name]) => name === "href")?.[1]);
    expect(hrefs).toEqual(["#", "#", "#", "https://ex.com/p"]);
    for (const el of parseElements(out)) {
      for (const [name, value] of el.attrs) {
        expect(DANGEROUS_URL.test(value), `${name}=${value}`).toBe(false);
      }
    }
  });

  it("should remove comments and keep text and doctype", () => {
    const out = sanitizeCaptureHtml(
      `<!doctype html><!--[if IE]><script>a</script><![endif]--><p>t<!-- mid -->ext</p>`,
    );
    expect(out).toContain("<!DOCTYPE html>");
    expect(out).toContain("text");
    expect(out).not.toContain("<!--");
    expect(out).not.toContain("if IE");
  });

  it("should drop embedded-document containers but keep the presentation surface", () => {
    const out = sanitizeCaptureHtml(
      `<iframe src="https://x"></iframe><object data="x"></object><form><input></form>` +
        `<template><p>lazy</p></template><p>keep</p>`,
    );
    const tags = parseElements(out).map((el) => el.tag);
    for (const tag of ["iframe", "object"]) {
      expect(tags).not.toContain(tag);
    }
    // Forms and templates are presentation under the capture preset — kept.
    for (const tag of ["form", "input", "template", "p"]) {
      expect(tags).toContain(tag);
    }
  });

  it("should keep inline style attributes but strip data-hr-*", () => {
    const out = sanitizeCaptureHtml(
      `<p style="background:url(https://x)" data-hr-id="hr-fake1234" id="real">t</p>`,
    );
    const p = parseElements(out).find((el) => el.tag === "p");
    expect(p?.attrs.map(([name]) => name)).toEqual(["style", "id"]);
  });

  it("should drop <isindex> whole — its action URL is a script surface", () => {
    const out = sanitizeCaptureHtml(`<p>x</p><isindex action="javascript:alert(1)">`);
    expect(parseElements(out).map((el) => el.tag)).not.toContain("isindex");
    expect(out).not.toContain("javascript:");
    expect(out).toContain("<p");
  });

  it("should tolerate malformed markup and still strip executable content", () => {
    const out = sanitizeCaptureHtml(`<div><script>x</scr` + `ipt><p onclick="y">t`);
    for (const el of parseElements(out)) {
      expect(EXECUTABLE_TAGS.has(el.tag)).toBe(false);
      for (const [name] of el.attrs) {
        expect(name.startsWith("on")).toBe(false);
      }
    }
  });
});
