// Adversarial surface: external CSS escape surfaces in the print preset's style attribute.
// The sister cases pin the `url(...)` family (including CSS escape decoding); this file hits the
// **image functions without url(** — `image-set("https://…")`, `-webkit-image-set()`,
// `image("…")`, `cross-fade("…","…")`, `src("…")` all accept bare-string URLs per CSS Images
// syntax, Chrome historically supports image-set's bare-string form, and print exports are
// rendered by Chrome (pdf/png) — letting one through is intranet/local-file SSRF.

import { describe, expect, it } from "vitest";

import { parseHtml, sanitizedAttributesOf } from "../src/index";
import type { HtmlElementNode, HtmlNode } from "../src/index";

const childrenOf = (node: HtmlNode): readonly HtmlNode[] =>
  node.kind === "element" || node.kind === "document" ? node.children : [];

const elementsOf = (html: string): HtmlElementNode[] => {
  const found: HtmlElementNode[] = [];
  const stack: HtmlNode[] = [parseHtml(html).root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) break;
    if (node.kind === "element") found.push(node);
    stack.push(...childrenOf(node));
  }
  return found;
};

const styleAttrOf = (html: string): string | undefined =>
  elementsOf(html)
    .flatMap((node) => node.attrs)
    .find(([name]) => name.toLowerCase() === "style")?.[1];

/** Whether a style survives the print preset's stripping: a surviving value = an external-link string leaked into the export. */
const keptStyleOf = (html: string): string | undefined =>
  elementsOf(html)
    .flatMap((node) => sanitizedAttributesOf(node, "print"))
    .find(([name]) => name === "style")?.[1];

describe("bare-string image functions inside print style", () => {
  it.each([
    'background:image-set("https://intranet.example/x.png" 1x)',
    'background:-webkit-image-set("https://intranet.example/x.png" 1x)',
    'background:-moz-image-set("https://intranet.example/x.png" 1x)',
    "background:image-set('//intranet.example/x.png' 1x)",
    'background:image-set( "http://169.254.169.254/latest/meta-data" 1x)',
    'list-style-image:image-set("https://intranet.example/m.png" 1x)',
    'content:image-set("https://intranet.example/x.png" 1x)',
    'background:cross-fade("https://intranet.example/a.png","https://intranet.example/b.png")',
    'background:image("https://intranet.example/x.png")',
    'background:src("https://intranet.example/x.png")',
    'background:im\\61 ge-set("https://intranet.example/x.png" 1x)',
  ])("should always strip style on a bare-string external link: %s", (style) => {
    const html = `<p style="${style.replaceAll('"', "&quot;")}">x</p>`;
    expect(keptStyleOf(html)).toBeUndefined();
  });

  it.each([
    "background:image-set(url(https://intranet.example/x.png) 1x)",
    "background:-webkit-image-set(url(//intranet.example/x.png) 1x)",
  ])("should also strip style nesting url( inside a function: %s", (style) => {
    const html = `<p style="${style.replaceAll('"', "&quot;")}">x</p>`;
    expect(keptStyleOf(html)).toBeUndefined();
  });

  it.each(["background:image-set('x.png' 1x, 'y.png' 2x)", "background:url(x.png)", "color:red"])(
    "should leave relative paths and pure attributes unhurt: %s",
    (style) => {
      const html = `<p style="${style.replaceAll('"', "&quot;")}">x</p>`;
      expect(keptStyleOf(html)).toBe(style);
    },
  );
});

describe("url() image-function defense pinned", () => {
  it.each([
    "background:url(https://intranet.example/x.png)",
    "background: url( ' //intranet.example/x.png' )",
    "background:u\\72 l(//intranet.example/x.png)",
    "background:URL(HTTPS://INTRANET.EXAMPLE/x.png)",
    "background:url(https://evil:80@127.0.0.1/x.png)",
  ])("should still strip url() external links: %s", (style) => {
    const html = `<p style="${style.replaceAll('"', "&quot;")}">x</p>`;
    expect(keptStyleOf(html)).toBeUndefined();
    // Confirm the input really carries style (don't misread "stripped everything" as "never written").
    expect(styleAttrOf(html)).toBeDefined();
  });

  it("should strip a style that splits url( across a CSS line continuation", () => {
    // `\` + newline is line continuation per CSS syntax (deleted after decoding): `u\<LF>rl(` is the same request as `url(`.
    const style = "background:u\\\nrl(http://intranet.example/x.png)";
    const html = `<p style="${style}">x</p>`;

    expect(styleAttrOf(html)).toBeDefined();
    expect(keptStyleOf(html)).toBeUndefined();
  });

  it("should keep a style whose decoded escape is not an ASCII url char", () => {
    // `\d800` is a surrogate code point, decoding to U+FFFD (non-ASCII): `//` not at the parameter's start does not count as external, so the attribute stays.
    const style = "background:url(\\d800//intranet.example/x.png)";
    const html = `<p style="${style}">x</p>`;

    expect(keptStyleOf(html)).toBe(style);
  });
});
