// The "capture" preset contract through the public entry point: presentation
// (stylesheets, inline styles, shadow DOM, forms, SVG/MathML, media) survives,
// executable content is removed, dangerous URL schemes are neutralized to `#`,
// and the serialized output never lets raw-text content close its shell early.
// Every assertion re-parses the scrubbed bytes with parse5 the way a browser
// would (scripting enabled), because the output is what a browser will load.

import { parse as parse5 } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { describe, expect, it } from "vitest";

import { sanitizeCaptureHtml } from "../../src/capture/sanitize";
import type { HtmlElementNode, HtmlNode } from "../../src/html/constants";
import { parseHtml } from "../../src/html/parse";
import { hasExternalResource } from "../../src/html/sanitize";
import {
  MALFORMED_HTML,
  malformedHtmlText,
  nestedTagHtml,
} from "../../../../tests/adversarial/html-malformed.ts";
import { malformedHtmlSample } from "../../../../tests/adversarial/html-generator.ts";
import {
  assertNoElementsFromData,
  type DomNodeLike,
} from "../../../../tests/adversarial/no-elements-from-data.ts";
import { assertNoHostPaths } from "../../../../tests/adversarial/no-host-paths.ts";
import { XSS_PAYLOADS } from "../../../../tests/adversarial/xss.ts";

/* ------------------------------ tree helpers ------------------------------ */

type P5Document = DefaultTreeAdapterTypes.Document;
type P5Element = DefaultTreeAdapterTypes.Element;
type P5Node = DefaultTreeAdapterTypes.Node;
type P5Template = DefaultTreeAdapterTypes.Template;
type P5TextNode = DefaultTreeAdapterTypes.TextNode;
type P5Attr = P5Element["attrs"][number];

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

const parsedElements = (html: string): readonly HtmlElementNode[] =>
  elementsOf(parseHtml(html).root);

/** Every element a browser would build, including template content. */
const browserElementsOf = (doc: P5Document): readonly P5Element[] => {
  const out: P5Element[] = [];
  const stack: P5Node[] = [...doc.childNodes].reverse();
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if ("tagName" in node) {
      out.push(node);
      if ("content" in node) stack.push(...[...node.content.childNodes].reverse());
    }
    if ("childNodes" in node) stack.push(...[...node.childNodes].reverse());
  }
  return out;
};

const textOf = (element: P5Element): string => {
  const parts: string[] = [];
  const stack: P5Node[] = [...element.childNodes];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.nodeName === "#text") parts.push((node as P5TextNode).value);
    if ("childNodes" in node) stack.push(...node.childNodes);
  }
  return parts.join("");
};

const attrNameOf = (attr: P5Attr): string =>
  attr.prefix === undefined ? attr.name.toLowerCase() : `${attr.prefix}:${attr.name}`;

const attrValueOf = (element: P5Element, name: string): string | undefined =>
  element.attrs.find((attr) => attrNameOf(attr) === name)?.value;

const domLikeOf = (node: HtmlNode): DomNodeLike => {
  if (node.kind === "element") {
    return {
      nodeType: 1,
      tagName: node.tag,
      attrs: node.attrs.map(([name, value]) => ({ name, value })),
      childNodes: node.children.map(domLikeOf),
    };
  }
  if (node.kind === "text") return { nodeType: 3, nodeValue: node.value, childNodes: [] };
  return { nodeType: 8, childNodes: [] };
};

/* ------------------------- the independent oracle ------------------------- */

const FORBIDDEN_TAGS: ReadonlySet<string> = new Set([
  "script",
  "noscript",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "base",
  "isindex",
  "portal",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "discard",
]);

const ALLOWED_LINK_RELS: ReadonlySet<string> = new Set([
  "stylesheet",
  "icon",
  "shortcut",
  "apple-touch-icon",
  "mask-icon",
]);

const FORBIDDEN_META_EQUIV: ReadonlySet<string> = new Set(["refresh", "content-security-policy"]);

/** Attributes the URL rules cover — checked on the qualified name. */
const URL_ATTRS: ReadonlySet<string> = new Set([
  "href",
  "src",
  "action",
  "poster",
  "cite",
  "background",
  "longdesc",
  "ping",
  "xlink:href",
  "data",
  "manifest",
  "profile",
  "codebase",
  "icon",
]);

const normalizeForScheme = (value: string): string =>
  value.replaceAll(/[\s\p{Cc}]/gu, "").toLowerCase();

const dataMimeOf = (normalized: string): string =>
  normalized.slice("data:".length).split(",")[0]?.split(";")[0] ?? "";

const imageDataUrl = (normalized: string): boolean => dataMimeOf(normalized).startsWith("image/");

const CSS_DATA_OK =
  /^(?:image|font)\/|^application\/(?:x-)?font-|^application\/vnd\.ms-fontobject$/iu;

const dangerousUrl = (value: string, navigable: boolean): boolean => {
  const normalized = normalizeForScheme(value);
  if (normalized.startsWith("javascript:") || normalized.startsWith("vbscript:")) return true;
  if (normalized.startsWith("data:")) return navigable || !imageDataUrl(normalized);
  return false;
};

/** srcset candidates, split the way the spec does: on commas, url is the first non-space run. */
const srcsetDangerous = (value: string): boolean =>
  value.split(",").some((piece) => {
    const match = /^\s*(\S+)/u.exec(piece);
    return match !== null && dangerousUrl(match[1] ?? "", false);
  });

const pingDangerous = (value: string): boolean =>
  value.split(/\s+/u).some((token) => token !== "" && dangerousUrl(token, false));

/*  A CSS-escape decoder plus a small scanner written for this oracle only —
    deliberately not the production tokenizer. */
const decodeCss = (text: string): string =>
  text.replace(/\\(?:[0-9a-f]{1,6}\s?|\r\n|.)/gisu, (escape) => {
    const body = escape.slice(1);
    if (/^[\n\r\f]/u.test(body)) return "";
    const hex = /^[0-9a-f]{1,6}$/iu.test(body)
      ? body
      : /^[0-9a-f]{1,6}\s$/iu.test(body)
        ? body.slice(0, -1)
        : undefined;
    if (hex === undefined) return body;
    const point = Number.parseInt(hex, 16);
    return point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)
      ? "�"
      : String.fromCodePoint(point);
  });

// `url(` preceded by a name char (`@importurl(`, `x-url(`) is part of a longer
// ident, not a url token.
const CSS_URL = /(?<![\w\\-])url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/giu;
const CSS_IMPORT = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^);,{]*))/giu;
const CSS_EXPRESSION = /expression\s*\(/iu;
const CSS_DEAD_PROPERTY = /(?:^|[;{])\s*[*_]*(?:behavior|-moz-binding)\s*:/iu;
const CSS_COMMENT = /\/\*[^]*?\*\//gu;
const CSS_STRING = /"([^"]*)"|'([^']*)'/gu;

const cssUrlDangerous = (raw: string): boolean => {
  const normalized = normalizeForScheme(raw);
  if (normalized.startsWith("javascript:") || normalized.startsWith("vbscript:")) return true;
  return normalized.startsWith("data:") && !CSS_DATA_OK.test(dataMimeOf(normalized));
};

/** Every dangerous CSS construct the oracle knows how to find, after escape decoding. */
const cssDangerOf = (text: string): readonly string[] => {
  const decoded = decodeCss(text);
  const found: string[] = [];
  for (const match of decoded.matchAll(CSS_URL)) {
    const url = match[1] ?? match[2] ?? match[3] ?? "";
    if (cssUrlDangerous(url)) found.push(`url(${url})`);
  }
  for (const match of decoded.matchAll(CSS_IMPORT)) {
    const url = (match[1] ?? match[2] ?? match[3] ?? "").replace(/url\(|\)/giu, "");
    if (cssUrlDangerous(url)) found.push(`@import ${url}`);
  }
  if (CSS_EXPRESSION.test(decoded)) found.push("expression()");
  if (CSS_DEAD_PROPERTY.test(decoded)) found.push("behavior/-moz-binding");
  /* Every quoted string in scrubbed CSS is a potential URL under the capture
     contract — one that decodes to a dangerous scheme must have been rewritten
     to `"#"`. Comments are stripped first: their text is verbatim and inert. */
  const withoutComments = decoded.replaceAll(CSS_COMMENT, "");
  for (const match of withoutComments.matchAll(CSS_STRING)) {
    const value = match[1] ?? match[2] ?? "";
    if (cssUrlDangerous(value)) found.push(`"${value}"`);
  }
  return found;
};

const NAVIGABLE_TAGS: ReadonlySet<string> = new Set(["a", "area"]);

/**
 * The end-to-end judgment on the scrubbed output, re-parsed as a browser would
 * parse it. Fails on the first violation found; returns when the page is clean.
 */
const assertClean = (html: string): void => {
  const doc = parse5(html, { scriptingEnabled: true });
  for (const el of browserElementsOf(doc)) {
    const tag = el.tagName.toLowerCase();
    expect(FORBIDDEN_TAGS.has(tag), `<${tag}> survived`).toBe(false);
    if (tag === "link") {
      const rel = attrValueOf(el, "rel") ?? "";
      const tokens = rel.trim().toLowerCase().split(/\s+/u);
      expect(
        tokens.every((token) => ALLOWED_LINK_RELS.has(token)),
        `<link rel="${rel}"> survived`,
      ).toBe(true);
    }
    if (tag === "meta") {
      const equiv = attrValueOf(el, "http-equiv");
      if (equiv !== undefined) {
        expect(
          FORBIDDEN_META_EQUIV.has(normalizeForScheme(equiv)),
          `<meta http-equiv="${equiv}"> survived`,
        ).toBe(false);
      }
    }
    const navigable = NAVIGABLE_TAGS.has(tag);
    for (const attr of el.attrs) {
      const name = attrNameOf(attr);
      expect(name.startsWith("on"), `${name} survived`).toBe(false);
      expect(name === "formaction" || name === "srcdoc", `${name} survived`).toBe(false);
      expect(name.startsWith("data-hr-"), `${name} survived`).toBe(false);
      if (name === "style") {
        expect(cssDangerOf(attr.value), `style=${attr.value}`).toEqual([]);
      } else if (name === "srcset" || name === "imagesrcset") {
        expect(srcsetDangerous(attr.value), `${name}=${attr.value}`).toBe(false);
      } else if (name === "ping") {
        expect(pingDangerous(attr.value), `ping=${attr.value}`).toBe(false);
      } else if (URL_ATTRS.has(name)) {
        const isNavigable =
          name === "action" || (navigable && (name === "href" || name === "xlink:href"));
        expect(dangerousUrl(attr.value, isNavigable), `${name}=${attr.value}`).toBe(false);
      }
    }
    if (tag === "style") {
      const text = textOf(el);
      if (el.namespaceURI.includes("/xhtml")) {
        expect(/<\//iu.test(text), `html <style> text holds a raw close: ${text}`).toBe(false);
      }
      expect(cssDangerOf(text), `<style> ${text.slice(0, 80)}`).toEqual([]);
    }
  }
};

const scrubbed = (html: string): string => {
  const out = sanitizeCaptureHtml(html);
  assertNoHostPaths(out);
  return out;
};

/* ------------------------------- keep surface ----------------------------- */

describe("capture preset · presentation survives", () => {
  it("should keep an external stylesheet link byte-for-byte", () => {
    const out = scrubbed(
      '<html><head><link rel="stylesheet" href="assets/x.css" media="screen"></head><body></body></html>',
    );
    expect(out).toContain('<link rel="stylesheet" href="assets/x.css" media="screen">');
    assertClean(out);
  });

  it.each([
    '<link rel="ICON" href="favicon.ico">',
    '<link rel="shortcut icon" href="favicon.ico">',
    '<link rel="apple-touch-icon" href="touch.png">',
    '<link rel="mask-icon" href="mask.svg" color="red">',
    // rel must be found after other attributes, and trimmed/split on real runs
    // of whitespace — a padded or double-spaced token list still keeps.
    '<link href="favicon.ico" rel="icon">',
    '<link rel=" icon " href="favicon.ico">',
    '<link rel="icon  shortcut" href="favicon.ico">',
  ])("should keep the allowlisted link %s", (link) => {
    const out = scrubbed(`<head>${link}</head>`);
    const kept = parsedElements(out).filter((el) => el.tag === "link");
    expect(kept.length).toBe(1);
    assertClean(out);
  });

  it("should keep inline style text with font data URLs and relative url() untouched", () => {
    const css =
      "@font-face { font-family: cap; src: url(data:font/woff2;base64,AAAA) }" +
      'p.hero { background: url("assets/a.png"); list-style: url(https://cdn.example/b.png) }';
    const out = scrubbed(`<html><head><style>${css}</style></head></html>`);
    expect(out).toContain(`<style>${css}</style>`);
    assertClean(out);
  });

  it("should keep style attributes with allowed url() untouched", () => {
    const out = scrubbed(
      '<p style="color:red;background:url(assets/b.png)">a</p>' +
        '<p style="margin:0 url( https://cdn.example/c.png )">b</p>',
    );
    expect(out).toContain('style="color:red;background:url(assets/b.png)"');
    expect(out).toContain('style="margin:0 url( https://cdn.example/c.png )"');
    assertClean(out);
  });

  it("should keep declarative shadow DOM with its scrubbed content", () => {
    const out = scrubbed(
      '<my-card><template shadowrootmode="open" shadowrootdelegatesfocus>' +
        "<style>.x { fill: red }</style><slot></slot><script>x</script></template>" +
        "<span>light</span></my-card>",
    );
    const doc = parse5(out, { scriptingEnabled: true });
    const template = browserElementsOf(doc).find((el) => el.tagName === "template");
    expect(template).toBeDefined();
    if (template === undefined) return;
    expect(attrValueOf(template, "shadowrootmode")).toBe("open");
    expect(attrValueOf(template, "shadowrootdelegatesfocus")).toBe("");
    const inner = (template as P5Template).content.childNodes;
    const innerTags = inner.flatMap((node) => ("tagName" in node ? [node.tagName] : []));
    expect(innerTags).toEqual(["style", "slot"]);
    expect(out).not.toContain("<script");
    assertClean(out);
  });

  it("should keep svg, svg style, use, and mathml subtrees", () => {
    const markup =
      '<svg viewBox="0 0 1 1"><style>.a{fill:red}</style><defs><path id="i" d="M0 0"/></defs>' +
      '<use href="#i"/><a xlink:href="https://ok.example/x"><circle r="1"/></a></svg>' +
      '<math><mtext>ℏ</mtext><mglyph src="g.png"/></math>';
    const out = scrubbed(markup);
    expect(out).toContain("<style>.a{fill:red}</style>");
    expect(out).toContain('<use href="#i">');
    expect(out).toContain("<mglyph");
    assertClean(out);
  });

  it("should keep forms and their controls with safe attributes", () => {
    const out = scrubbed(
      '<form action="/search" method="get"><fieldset><legend>q</legend>' +
        '<label for="q">Q</label><input id="q" name="q" value="v" checked>' +
        '<select><option selected>a</option><optgroup label="g"><option>b</option></optgroup></select>' +
        '<textarea>t</textarea><button type="submit">go</button></fieldset></form>',
    );
    for (const tag of [
      "form",
      "fieldset",
      "legend",
      "label",
      "input",
      "select",
      "option",
      "optgroup",
      "textarea",
      "button",
    ]) {
      expect(
        parsedElements(out).some((el) => el.tag === tag),
        `<${tag}> missing`,
      ).toBe(true);
    }
    expect(out).toContain('action="/search"');
    assertClean(out);
  });

  it("should keep picture/source, video/audio and data:image sources", () => {
    const out = scrubbed(
      '<picture><source srcset="assets/c.webp 1x"><img src="data:image/png;base64,AAAA" alt="a"></picture>' +
        '<video src="assets/v.mp4" poster="assets/p.png" controls></video>' +
        '<audio src="assets/a.ogg"></audio><track src="assets/t.vtt">',
    );
    expect(out).toContain('srcset="assets/c.webp 1x"');
    expect(out).toContain('src="data:image/png;base64,AAAA"');
    expect(out).toContain('src="assets/v.mp4"');
    expect(out).toContain('poster="assets/p.png"');
    assertClean(out);
  });

  it("should keep ordinary meta elements and all class/id/aria/data attributes", () => {
    const out = scrubbed(
      '<meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
        '<meta name="description" content="d"><meta property="og:title" content="t">' +
        '<p id="a" class="c d" aria-label="l" data-note="n" role="main">x</p>',
    );
    const metas = parsedElements(out).filter((el) => el.tag === "meta");
    expect(metas.length).toBe(4);
    const p = parsedElements(out).find((el) => el.tag === "p");
    expect(p?.attrs.map(([name]) => name)).toEqual([
      "id",
      "class",
      "aria-label",
      "data-note",
      "role",
    ]);
    assertClean(out);
  });

  it("should keep template content scrubbed by the same rules, nested deeply", () => {
    const depth = 100;
    const html = "<template>".repeat(depth) + '<p onclick="x">core</p>';
    const out = scrubbed(html);
    const doc = parse5(out, { scriptingEnabled: true });
    expect(browserElementsOf(doc).filter((el) => el.tagName === "template").length).toBe(depth);
    expect(out).toContain("core");
    expect(out).not.toContain("onclick");
    assertClean(out);
  });
});

/* ------------------------------ remove surface ---------------------------- */

describe("capture preset · executable surface removed", () => {
  it.each([
    "<script>alert(1)</script>",
    "<noscript><p>n</p></noscript>",
    '<iframe src="https://x"></iframe>',
    "<frame src=x>",
    "<frameset><frame></frameset>",
    '<object data="x"></object>',
    "<embed src=x>",
    "<applet code=x></applet>",
    '<base href="javascript:x">',
    '<isindex action="x">',
    "<portal src=x></portal>",
  ])("should drop the element payload %s", (html) => {
    // <p>keep</p> precedes the payload: <isindex> expansion eats following text,
    // so a leading sibling is what proves the drop did not escape.
    const out = scrubbed(`<body><p>keep</p>${html}</body>`);
    expect(out).toContain("<p>keep</p>");
    assertClean(out);
  });

  it.each(["animate", "animateMotion", "animateTransform", "set", "discard"])(
    "should drop SMIL <%s> anywhere including inside svg",
    (tag) => {
      const out = scrubbed(
        `<svg><${tag} attributeName="href" values="javascript:alert(1)"/><circle/></svg>` +
          `<p><${tag}/></p>`,
      );
      expect(out).not.toContain(`<${tag.toLowerCase()}`);
      assertClean(out);
    },
  );

  it.each([
    "prefetch",
    "preconnect",
    "dns-prefetch",
    "prerender",
    "modulepreload",
    "import",
    "manifest",
    "stylesheet prefetch",
    "stylesheet alternate",
    "preload",
    "",
  ])("should drop <link rel=%s> outside the keep list", (rel) => {
    const out = scrubbed(`<head><link rel="${rel}" href="assets/x.css"></head>`);
    expect(parsedElements(out).some((el) => el.tag === "link")).toBe(false);
    assertClean(out);
  });

  it("should drop a link with no rel attribute", () => {
    const out = scrubbed('<head><link href="assets/x.css"></head>');
    expect(parsedElements(out).some((el) => el.tag === "link")).toBe(false);
  });

  it.each([
    "refresh",
    "Refresh",
    "REFRESH",
    " content-security-policy ",
    "Content-Security-Policy",
  ])("should drop <meta http-equiv=%s>", (equiv) => {
    const out = scrubbed(`<head><meta http-equiv="${equiv}" content="0;url=x"></head>`);
    expect(parsedElements(out).some((el) => el.tag === "meta")).toBe(false);
    assertClean(out);
  });

  it("should strip on*, formaction, srcdoc and data-hr-* attributes", () => {
    const out = scrubbed(
      '<p onclick="x()" ONMOUSEOVER="y" id="k">t</p>' +
        '<button formaction="javascript:x">b</button>' +
        '<div srcdoc="<script>x</script>" data-hr-id="hr-x" data-hr-adopted="1" data-note="k">d</div>',
    );
    const p = parsedElements(out).find((el) => el.tag === "p");
    expect(p?.attrs).toEqual([["id", "k"]]);
    const button = parsedElements(out).find((el) => el.tag === "button");
    expect(button?.attrs).toEqual([]);
    const div = parsedElements(out).find((el) => el.tag === "div");
    expect(div?.attrs).toEqual([["data-note", "k"]]);
    assertClean(out);
  });

  it("should drop script inside template content too", () => {
    const out = scrubbed(
      "<template><script>x</script><p>in</p></template>" +
        "<template shadowrootmode=open><iframe src=x></iframe><style>.a{}</style></template>",
    );
    const doc = parse5(out, { scriptingEnabled: true });
    const templates = browserElementsOf(doc).filter((el) => el.tagName === "template");
    expect(templates.length).toBe(2);
    for (const template of templates) {
      const inner = (template as P5Template).content.childNodes;
      for (const node of inner) {
        if ("tagName" in node) expect(FORBIDDEN_TAGS.has(node.tagName)).toBe(false);
      }
    }
    expect(out).toContain("<style>.a{}</style>");
    assertClean(out);
  });
});

/* ---------------------------- URL neutralization -------------------------- */

describe("capture preset · URL neutralization", () => {
  it.each([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "  javascript:alert(1)",
    "vbscript:msgbox(1)",
    "&#x6A;avascript:alert(1)",
    "&#106;avascript:alert(1)",
    "java&#09;script:alert(1)",
    "java&Tab;script:alert(1)",
    "data:text/html;base64,PHNjcmlwdD4=",
    "data:TEXT/HTML,<b>x</b>",
    "data:text/plain,hi",
  ])("should neutralize a dangerous href %s to '#'", (href) => {
    const out = scrubbed(`<a href="${href}">x</a>`);
    const a = parsedElements(out).find((el) => el.tag === "a");
    expect(a?.attrs.find(([name]) => name === "href")?.[1]).toBe("#");
    assertClean(out);
  });

  it.each(["data:image/png;base64,AAAA", "data:image/svg+xml,<svg onload=x/>"])(
    "should neutralize data: on a navigable href even for image types: %s",
    (href) => {
      const out = scrubbed(
        `<a href="${href.replaceAll('"', "&quot;")}">x</a><area href="${href.replaceAll('"', "&quot;")}">`,
      );
      for (const el of parsedElements(out)) {
        if (el.tag === "a" || el.tag === "area") {
          expect(el.attrs.find(([name]) => name === "href")?.[1]).toBe("#");
        }
      }
      assertClean(out);
    },
  );

  it("should keep data:image in non-navigable URL slots but neutralize other data:", () => {
    const out = scrubbed(
      '<img src="data:image/png;base64,AAAA">' +
        '<img src="data:text/html,<b>x</b>">' +
        '<video poster="data:image/jpeg;base64,BBBB" src="data:text/plain,x"></video>' +
        '<blockquote cite="data:text/plain,x">q</blockquote>' +
        '<svg><image href="data:image/png;base64,AAAA" xlink:href="data:text/html,x"/>' +
        '<use href="data:image/svg+xml,<svg onload=x/>"/></svg>',
    );
    const imgs = parsedElements(out).filter((el) => el.tag === "img");
    expect(imgs[0]?.attrs).toEqual([["src", "data:image/png;base64,AAAA"]]);
    expect(imgs[1]?.attrs).toEqual([["src", "#"]]);
    const video = parsedElements(out).find((el) => el.tag === "video");
    expect(video?.attrs).toContainEqual(["poster", "data:image/jpeg;base64,BBBB"]);
    expect(video?.attrs).toContainEqual(["src", "#"]);
    const quote = parsedElements(out).find((el) => el.tag === "blockquote");
    expect(quote?.attrs).toEqual([["cite", "#"]]);
    const image = parsedElements(out).find((el) => el.tag === "image");
    expect(image?.attrs).toContainEqual(["href", "data:image/png;base64,AAAA"]);
    const use = parsedElements(out).find((el) => el.tag === "use");
    expect(use?.attrs).toEqual([["href", "data:image/svg+xml,<svg onload=x/>"]]);
    assertClean(out);
  });

  it("should neutralize javascript:/vbscript: in every URL-bearing attribute", () => {
    const out = scrubbed(
      '<img src="javascript:x">' +
        '<form action="vbscript:x"></form>' +
        '<video poster=" javascript:x "></video>' +
        '<svg><image xlink:href="javascript:x"/><a xlink:href="javascript:x"><text>t</text></a></svg>' +
        '<body background="javascript:x">' +
        '<table background="vbscript:x">' +
        '<blockquote cite="javascript:x">' +
        '<head profile="javascript:x">' +
        '<html manifest="javascript:x">',
    );
    assertClean(out);
    for (const el of parsedElements(out)) {
      for (const [name, value] of el.attrs) {
        if (URL_ATTRS.has(name)) expect(value, `${el.tag} ${name}`).toBe("#");
      }
    }
  });

  it("should neutralize per srcset candidate, keeping safe candidates and descriptors", () => {
    const out = scrubbed(
      '<img srcset="data:image/png;base64,AAAA 1x, javascript:x 2x, assets/b.png 3x, data:text/html,<b> 4x">' +
        '<source srcset="vbscript:x 480w, https://cdn.example/a.png 800w">',
    );
    const img = parsedElements(out).find((el) => el.tag === "img");
    const srcset = img?.attrs.find(([name]) => name === "srcset")?.[1] ?? "";
    expect(srcset).toContain("data:image/png;base64,AAAA 1x");
    expect(srcset).toContain("assets/b.png 3x");
    expect(srcset).not.toContain("javascript:");
    expect(srcset).not.toContain("data:text/html");
    const source = parsedElements(out).find((el) => el.tag === "source");
    const srcset2 = source?.attrs.find(([name]) => name === "srcset")?.[1] ?? "";
    expect(srcset2).toContain("https://cdn.example/a.png 800w");
    expect(srcset2).not.toContain("vbscript:");
    assertClean(out);
  });

  it("should treat a comma attached to the url as its terminator in srcset", () => {
    const out = scrubbed('<img srcset="javascript:x, 1x, assets/b.png 2x">');
    const srcset = parsedElements(out)
      .find((el) => el.tag === "img")
      ?.attrs.find(([name]) => name === "srcset")?.[1];
    expect(srcset).toContain("#, 1x");
    expect(srcset).toContain("assets/b.png 2x");
    assertClean(out);
  });

  it("should neutralize dangerous tokens inside a ping list", () => {
    const out = scrubbed(
      '<a href="/ok" ping="https://t.example/a javascript:x https://t.example/b">x</a>',
    );
    const a = parsedElements(out).find((el) => el.tag === "a");
    const ping = a?.attrs.find(([name]) => name === "ping")?.[1] ?? "";
    expect(ping).toContain("https://t.example/a");
    expect(ping).toContain("https://t.example/b");
    expect(ping).not.toContain("javascript:");
    assertClean(out);
  });

  it("should keep a non-navigable data: ping target while neutralizing javascript:", () => {
    const out = scrubbed(
      '<a ping="data:image/png;base64,x https://ok.example/p javascript:x">x</a>',
    );
    const a = parsedElements(out).find((el) => el.tag === "a");
    const ping = a?.attrs.find(([name]) => name === "ping")?.[1] ?? "";
    expect(ping).toBe("data:image/png;base64,x https://ok.example/p #");
    assertClean(out);
  });

  it("should neutralize a dangerous stylesheet link href but keep relative ones", () => {
    const out = scrubbed(
      '<head><link rel="stylesheet" href="javascript:x"><link rel="stylesheet" href="assets/ok.css">' +
        '<link rel="icon" href="data:image/png;base64,AAAA"></head>',
    );
    const links = parsedElements(out).filter((el) => el.tag === "link");
    expect(links.length).toBe(3);
    expect(links[0]?.attrs).toContainEqual(["href", "#"]);
    expect(links[1]?.attrs).toContainEqual(["href", "assets/ok.css"]);
    expect(links[2]?.attrs).toContainEqual(["href", "data:image/png;base64,AAAA"]);
    assertClean(out);
  });
});

/* -------------------------------- CSS scrub ------------------------------- */

describe("capture preset · CSS scrub", () => {
  it.each([
    "vbscript:x",
    "\\6A avascript:x",
    "data:text/css,body{}",
    "data:text/html,<b>",
    "data:application/pdf,x",
    "data:,x",
  ])("should rewrite a dangerous stylesheet url(%s) to url(#)", (url) => {
    const out = scrubbed(`<style>p{background:url(${url})}</style>`);
    const style = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
      (el) => el.tagName === "style",
    );
    const text = style === undefined ? "" : textOf(style);
    expect(text).toContain('url("#")');
    expect(cssDangerOf(text)).toEqual([]);
    assertClean(out);
  });

  it.each(['"javascript:alert(1)"', "'javascript:alert(1)'", "  ' javascript:alert(1) '  "])(
    "should rewrite the dangerous string argument of a url(%s) function",
    (url) => {
      const out = scrubbed(`<style>p{background:url(${url})}</style>`);
      const style = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
        (el) => el.tagName === "style",
      );
      const text = style === undefined ? "" : textOf(style);
      // The string token rewrites in place — url( and spacing stay verbatim.
      expect(text).toContain('"#"');
      expect(cssDangerOf(text)).toEqual([]);
      assertClean(out);
    },
  );

  it.each([
    // `(` inside an unquoted url( payload makes the whole token a bad url —
    // bad tokens fail closed and take the containing declaration with them.
    "javascript:alert(1)",
    "\\6a avascript:alert(1)",
  ])("should drop the declaration when url(%s) is a bad url", (url) => {
    const out = scrubbed(`<style>p{background:url(${url})}</style>`);
    const style = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
      (el) => el.tagName === "style",
    );
    const text = style === undefined ? "" : textOf(style);
    expect(text).toBe("p{}");
    expect(cssDangerOf(text)).toEqual([]);
    assertClean(out);
  });

  it.each([
    "data:font/woff2;base64,AAAA",
    "data:FONT/WOFF;base64,AAAA",
    "data:image/png;base64,AAAA",
    "data:application/font-woff;base64,AAAA",
    "data:application/x-font-ttf;base64,AAAA",
    "data:application/vnd.ms-fontobject,AAAA",
    "assets/a.png",
    "https://cdn.example/a.png",
    "#frag",
  ])("should keep an allowed stylesheet url(%s)", (url) => {
    const out = scrubbed(`<style>p{background:url(${url})}</style>`);
    const style = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
      (el) => el.tagName === "style",
    );
    expect(style === undefined ? "" : decodeCss(textOf(style))).toContain(url);
    assertClean(out);
  });

  it("should keep a url() whose svg data payload needs < escaping", () => {
    const url = "data:image/svg+xml,<svg onload=x>";
    const out = scrubbed(`<style>p{background:url("${url}")}</style>`);
    const style = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
      (el) => el.tagName === "style",
    );
    const text = style === undefined ? "" : decodeCss(textOf(style));
    expect(text).toContain(url);
    assertClean(out);
  });

  it("should scrub dangerous url() inside style attributes too", () => {
    const out = scrubbed(
      '<p style="background:url(javascript:x);color:red">a</p>' +
        "<p style=\"list-style:u\\72l( 'vbscript:x' )\">b</p>" +
        '<p style="background:url( data:image/png;base64,AAAA )">c</p>',
    );
    const ps = parsedElements(out).filter((el) => el.tag === "p");
    const s0 = ps[0]?.attrs.find(([name]) => name === "style")?.[1] ?? "";
    expect(s0).toContain('url("#")');
    expect(s0).toContain("color:red");
    expect(s0).not.toContain("javascript:");
    const s1 = ps[1]?.attrs.find(([name]) => name === "style")?.[1] ?? "";
    expect(cssDangerOf(s1)).toEqual([]);
    const s2 = ps[2]?.attrs.find(([name]) => name === "style")?.[1] ?? "";
    expect(s2).toContain("data:image/png;base64,AAAA");
    assertClean(out);
  });

  it.each([
    '@import "javascript:x";',
    "@import url(javascript:x);",
    "@import url( 'vbscript:x' );",
    "@import url(data:text/css,body{color:red});",
    "@import 'data:text/css,x';",
    "@import url(\\6a avascript:x) screen;",
  ])("should drop a dangerous @import rule: %s", (rule) => {
    const css = `p{color:red}${rule}q{color:blue}`;
    const out = scrubbed(`<style>${css}</style>`);
    const style = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
      (el) => el.tagName === "style",
    );
    const text = style === undefined ? "" : textOf(style);
    expect(text).toContain("p{color:red}");
    expect(text).toContain("q{color:blue}");
    expect(text).not.toContain("@import");
    assertClean(out);
  });

  it.each(['@import "assets/a.css" screen;', "@import url(assets/b.css);", "@import foo;"])(
    "should keep a safe @import rule: %s",
    (rule) => {
      const out = scrubbed(`<style>p{color:red}${rule}</style>`);
      const style = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
        (el) => el.tagName === "style",
      );
      expect(style === undefined ? "" : textOf(style)).toContain(rule);
      assertClean(out);
    },
  );

  it.each([
    "@\\69mport url(javascript:x);",
    "@\\69 mport url(javascript:x);",
    "@\\000069mport url(javascript:x);",
    "@IMPORT url(javascript:x);",
    "@im\\70ort url(javascript:x);",
    '@\\69mport "javascript:x";',
  ])("should drop a dangerous @import whose name decodes from escapes or case: %s", (rule) => {
    const out = scrubbed(`<style>p{color:red}${rule}q{color:blue}</style>`);
    expect(styleTextOf(out)).toBe("p{color:red}q{color:blue}");
    assertClean(out);
  });

  it.each([
    "behavior:url(x.htc)",
    "-moz-binding:url(x.xml)",
    "-\\6d oz-binding:url(x.xml)",
    "*behavior:url(x)",
    "_behavior:url(x)",
    "width:expression(alert(1))",
    "width:e\\78 pression(x)",
    "width:expression (x)",
    "--custom:expression(x)",
    "behavior:u\\72l(x)",
  ])("should remove the declaration %s", (decl) => {
    const out = scrubbed(`<style>p{${decl};top:0}</style><p style="${decl};left:0">x</p>`);
    const style = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
      (el) => el.tagName === "style",
    );
    const text = style === undefined ? "" : textOf(style);
    expect(text).toContain("top:0");
    expect(cssDangerOf(text)).toEqual([]);
    const styleAttr =
      parsedElements(out)
        .find((el) => el.tag === "p")
        ?.attrs.find(([name]) => name === "style")?.[1] ?? "";
    expect(styleAttr).toContain("left:0");
    expect(cssDangerOf(styleAttr)).toEqual([]);
    assertClean(out);
  });

  it.each(["behaviors:url(x)", "behavioral:url(x)"])("should keep the declaration %s", (decl) => {
    const out = scrubbed(`<style>p{${decl};top:0}</style>`);
    const style = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
      (el) => el.tagName === "style",
    );
    const text = style === undefined ? "" : textOf(style);
    expect(text).toContain(decl);
    assertClean(out);
  });

  it("should drop a <style> that exceeds the safe size bound", () => {
    const big = "a".repeat(5_500_000); // > 5 MB of CSS text
    const out = scrubbed(`<style>${big}</style><p>x</p>`);
    expect(parsedElements(out).some((el) => el.tag === "style")).toBe(false);
    expect(out).toContain("<p>x</p>");
  });

  it("should drop a <style> whose token count exceeds the bound", () => {
    const many = "a{} ".repeat(60_001); // ~240k tokens, well past the 50k cap
    const out = scrubbed(`<style>${many}</style><p>x</p>`);
    expect(parsedElements(out).some((el) => el.tag === "style")).toBe(false);
    expect(out).toContain("<p>x</p>");
  });

  it("should drop a style attribute whose token count exceeds the bound", () => {
    const many = "a ".repeat(60_001);
    const out = scrubbed(`<p style="${many}" id="k">x</p>`);
    const p = parsedElements(out).find((el) => el.tag === "p");
    expect(p?.attrs).toEqual([["id", "k"]]);
  });

  const styleTextOf = (out: string): string => {
    const style = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
      (el) => el.tagName === "style",
    );
    return style === undefined ? "" : textOf(style);
  };

  it.each([
    "p/* kept comment */{color:red}",
    "p{color:red /* unclosed comment",
    'p{content:"a\\\nb"}',
    'p{content:"a\\zb"}',
    "p{a:url(a )}",
    "p{a:url(abc",
    "p{a:url( ",
    'p{a:url("x")}',
    "p{a:url()}",
    "p{a:url( a)}",
    "p{x:y\\",
    "p{x:y\\\n z:w}",
    "-\\61 bc{top:0}",
    "p{-a:0; --x:1}",
    "p{\\0:x}",
    "p{\\110000:x}",
    "p{\\d800:x}",
    "p{x: -",
    "@-weird {a:b}",
    "@1",
    "@",
    "@import",
    "p{a:url( 'x' )}",
    "p{x:expression",
    "p{behavior}",
  ])("should keep the css edge input %s inert and stable", (css) => {
    const out = scrubbed(`<style>${css}</style>`);
    const text = styleTextOf(out);
    expect(text).toContain(css.replaceAll("</", "<\\/"));
    assertClean(out);
  });

  it.each(["a\\&#13;&#10;b", "a\\&#13;b"])(
    "should keep an escaped cr line continuation in a style attribute: %s",
    (payload) => {
      const out = scrubbed(`<p style="content:&quot;${payload}&quot;">x</p>`);
      const styleAttr =
        parsedElements(out)
          .find((el) => el.tag === "p")
          ?.attrs.find(([name]) => name === "style")?.[1] ?? "";
      expect(styleAttr).toContain("content:");
      assertClean(out);
    },
  );

  it("should drop a dangerous @import that ends at a close brace", () => {
    const out = scrubbed("<style>@import url(javascript:x)}p{a:b}</style>");
    expect(styleTextOf(out)).not.toContain("javascript");
    assertClean(out);
  });

  it("should drop a dangerous @import spanning a balanced block", () => {
    const out = scrubbed("<style>@import url(javascript:x){p{a:b}}p{top:0}</style>");
    const text = styleTextOf(out);
    expect(text).not.toContain("javascript");
    expect(text).toContain("top:0");
    assertClean(out);
  });

  it("should drop a dangerous @import that runs to end of input", () => {
    const out = scrubbed("<style>q{a:b}@import url(javascript:x) p{</style>");
    const text = styleTextOf(out);
    expect(text).toContain("q{a:b}");
    expect(text).not.toContain("javascript");
    assertClean(out);
  });

  it("should neutralize an unterminated dangerous url()", () => {
    const out = scrubbed("<style>p{a:url(javascript:x</style>");
    expect(styleTextOf(out)).toContain('url("#")');
    assertClean(out);
  });

  it.each(["p{behavior:url(x", "p{width:expression(x"])(
    "should drop an unterminated dangerous declaration: %s",
    (css) => {
      const out = scrubbed(`<style>${css}</style>`);
      expect(cssDangerOf(styleTextOf(out))).toEqual([]);
      assertClean(out);
    },
  );

  /* Exact emitted bytes — the scrub contract is byte-preserving except for the
     removed constructs, so every variant here pins a decision boundary that a
     `not.toContain` assertion cannot see. */
  it.each([
    ["p{a:url(javascript:x);b:c}", 'p{a:url("#");b:c}'],
    ["p{a:url( javascript:x )}", 'p{a:url("#")}'],
    ["p{a:url(\\6a avascript:x)}", 'p{a:url("#")}'],
    ["p{a:url(\\4a avascript:x)}", 'p{a:url("#")}'],
    ["p{a:url(j\\61vascript:x)}", 'p{a:url("#")}'],
    // Whitespace or a `\`+newline inside the unquoted payload makes a bad url —
    // the containing declaration drops with it.
    ["p{a:url(java\tscript:x)}", "p{}"],
    ["p{a:url(java\\\nscript:x)}", "p{}"],
    ["p{a:url(xscript:x)}", "p{a:url(xscript:x)}"],
    ["p{a:url(data:image/svg+xml,x)}", "p{a:url(data:image/svg+xml,x)}"],
    ['p{a:url("javascript:x");b:c}', 'p{a:url("#");b:c}'],
    ["p{a:url('javascript:x')}", 'p{a:url("#")}'],
    ['p{a:url( "javascript:x" )}', 'p{a:url( "#" )}'],
    ['p{a:url("javascript:x"', 'p{a:url("#"'],
    ["p{a:url('javascript:x')x}", 'p{a:url("#")x}'],
    ["p{a:url(javascript:x)b:c}", 'p{a:url("#")b:c}'],
    ["p{a:url()", "p{a:url()"],
    ["p{a:url(data:text/css,x)}", 'p{a:url("#")}'],
    // data: media-type allowlist is anchored — a prefix/suffix variant must not match.
    ["p{a:url(data:xximage/png,AAAA)}", 'p{a:url("#")}'],
    ["p{a:url(data:abapplication/x-font-woff,AAA)}", 'p{a:url("#")}'],
    ["p{a:url(data:application/vnd.ms-fontobjectx,AAA)}", 'p{a:url("#")}'],
    ["p{a:url(data:xxapplication/vnd.ms-fontobject,AAA)}", 'p{a:url("#")}'],
    ["p{x:expression(y);top:0}", "p{top:0}"],
    ["p{x:expression(a;b)}", "p{}"],
    ["p{x:expression(y}", "p{"],
    ["p{x:expression(y", "p{"],
    ["p{x:\\65 xpression(y)}", "p{}"],
    ["p{x:expression/**/ (y)}", "p{}"],
    ["p{x:EXPRESSION(y)}", "p{}"],
    ["p{x:expression(y)q}", "p{}"],
    ["p{behavior:url(x);top:0}", "p{top:0}"],
    ["p{*behavior:url(x)}", "p{}"],
    ["p{_behavior:url(x)}", "p{}"],
    ["p{behavior :url(x)}", "p{}"],
    ["p{BEHAVIOR:url(x)}", "p{}"],
    ["p{-moz-binding:url(x)}", "p{}"],
    ["p{-m\\4f z-binding:url(x)}", "p{}"],
    ["p{-m\\4F z-binding:url(x)}", "p{}"],
    ["p{\\000062ehavior:url(x)}", "p{}"],
    ["p{\\62 ehavior:url(x)}", "p{}"],
    ["p{behavior:url(x)}q{y:z}", "p{}q{y:z}"],
    ["p{behavior}", "p{behavior}"],
    ["p{behavioral:url(x)}", "p{behavioral:url(x)}"],
    ["p{x:expression:x}", "p{x:expression:x}"],
    ["p{x:expressions(y)}", "p{x:expressions(y)}"],
    ["@import url(javascript:x);p{a:b}", "p{a:b}"],
    ["@import /*c*/ url(javascript:x);p{a:b}", "p{a:b}"],
    ["@import url(javascript:x)", ""],
    ["@import url( javascript:x );p{a:b}", "p{a:b}"],
    ["@import 'javascript:x';p{a:b}", "p{a:b}"],
    ['@import "javascript:x";p{a:b}', "p{a:b}"],
    ['@import url("javascript:x");p{a:b}', "p{a:b}"],
    ["@import url('javascript:x'  );p{a:b}", "p{a:b}"],
    ["@import url(javascript:x) screen;p{a:b}", "p{a:b}"],
    ["@import url(javascript:x){x:y}p{a:b}", "p{a:b}"],
    ["@import url(javascript:x)}p{a:b}", "}p{a:b}"],
    ["q{a:b}@import url(javascript:x) p{", "q{a:b}"],
    ["@import url(javascript:x) @media{a:b}", ""],
    ["@import url(https://x);p{a:b}", "@import url(https://x);p{a:b}"],
    ["@import url(data:image/x);p{a:b}", "@import url(data:image/x);p{a:b}"],
    ["@import foo;p{a:b}", "@import foo;p{a:b}"],
    ["@import;p{a:b}", "@import;p{a:b}"],
    ['@import "javascript:x', ""],
    ["@media a{@import url(javascript:x);p{b:c}}q{d:e}", "@media a{p{b:c}}q{d:e}"],
    ["@media a{q{@import url(javascript:x)b:c}}", "@media a{q{}}"],
    // Escape-swallow boundaries inside a decided keyword.
    ["p{\\62\tehavior:url(x)}", "p{}"],
    ["p{x:e\\78 pression(y)}", "p{}"],
    ["p{b\\65 havior:url(x)}", "p{}"],
    ["p{x:expr\\65 ssion(y)}", "p{}"],
    ["p{**behavior:url(x)}", "p{}"],
    ["p{x:expression((a);b)}", "p{}"],
    ["p{x:expression({a;b})}", "p{}"],
    ["p{x:expression(y){z}}", "p{}"],
    ["p{x:expression(y);x:z}", "p{x:z}"],
    ['p{a:calc("javascript:x")}', 'p{a:calc("#")}'],
    ["p{a:x/b:c}", "p{a:x/b:c}"],
    ["p{a:url(\fjavascript:x)}", 'p{a:url("#")}'],
    ["@import url(;p{a:b}", "@import url(;p{a:b}"],
    ["@import url(", "@import url("],
    ["@import url(javascript:x){p{a{b:c}}q}", ""],
    ["@import url(javascript:x)a;p{b:c}", "p{b:c}"],
    ["p{behavior", "p{behavior"],
    ["p{a:url(x;b)}", "p{a:url(x;b)}"],
    // A C0 control inside the payload makes a bad url — declaration drops.
    ["p{a:url(java\x0bscript:x)}", "p{}"],
    // An @import whose prelude is only comments has no URL target — kept.
    ["@import /*c*/", "@import /*c*/"],
    // A `}` inside the expression's parens just decrements paren depth.
    ["p{x:expression(f(}));g:h}", "p{g:h}"],
    // An unbalanced `{` inside the expression paren is consumed by the drop.
    ["p{x:expression(z{;}", "p{"],
    ["p{a:b}x{behavior:url(x)}q{c:d}", "p{a:b}x{}q{c:d}"],
    ["@import url(javascript:x){a{x:y}}p{z:1}", "p{z:1}"],
    // A `\`-continuation inside a quoted url() argument stays a string token.
    ['p{a:url("javascript:x\\\n")}', 'p{a:url("#")}'],
    ['@import calc("data:text/html,x");p{a:b}', '@import calc("#");p{a:b}'],
    // Escaped `url(` function names: the payload offset comes from the real
    // `(`, never from a hard-coded `url(` prefix length.
    ["p{a:u\\72 l(javascript:x);b:c}", 'p{a:url("#");b:c}'],
    ["p{a:\\75 rl(javascript:x)}", 'p{a:url("#")}'],
    ["p{a:\\75\\72\\6c(javascript:x)}", 'p{a:url("#")}'],
    ["p{a:u\\000072l(javascript:x)}", 'p{a:url("#")}'],
    ["p{a:U\\52 L(javascript:x)}", 'p{a:url("#")}'],
    ["p{a:u\\72 l(data:text/html,x)}", 'p{a:url("#")}'],
    ["@import u\\72 l(data:text/css,a{b:c});p{x:y}", "p{x:y}"],
    ["@import u\\72 l(javascript:x) screen;p{x:y}", "p{x:y}"],
    ["@import U\\52 L(javascript:x);p{x:y}", "p{x:y}"],
    // An at-keyword whose name starts with an escape or uses uppercase decodes
    // to `import` — the dangerous rule drops exactly like the plain spelling.
    ["@\\69mport url(javascript:x);p{a:b}", "p{a:b}"],
    ["@\\69 mport url(javascript:x);p{a:b}", "p{a:b}"],
    ["@\\000069mport url(javascript:x);p{a:b}", "p{a:b}"],
    ["@IMPORT url(javascript:x);p{a:b}", "p{a:b}"],
    ["@im\\70ort url(javascript:x);p{a:b}", "p{a:b}"],
    ['@\\69mport "javascript:x";p{a:b}', "p{a:b}"],
    ["@\\69mport url(data:text/css,a{b:c});p{x:y}", "p{x:y}"],
    // A non-import at-keyword never takes the @import path: the dangerous
    // string in its prelude rewrites in place and the rule itself stays.
    ['@namespace "javascript:x";p{a:b}', '@namespace "#";p{a:b}'],
    ['@charset "javascript:x";p{a:b}', '@charset "#";p{a:b}'],
    [
      '@font-feature-values "javascript:x" {@annotation{f:1}}p{x:y}',
      '@font-feature-values "#" {@annotation{f:1}}p{x:y}',
    ],
    // An @import prelude that is not url()/string is not an import target —
    // the dangerous string inside still rewrites but the rule stays.
    ['@import image-set("javascript:x");p{a:b}', '@import image-set("#");p{a:b}'],
    ['@import src("javascript:x");p{a:b}', '@import src("#");p{a:b}'],
    // The prelude check compares decoded values only: an ident that happens to
    // spell `url` or `import` is never a target.
    ['@import url "javascript:x";p{a:b}', '@import url "#";p{a:b}'],
    ['a{x:import "javascript:x";b:c}', 'a{x:import "#";b:c}'],
    // Every string token is a potential URL: dangerous content rewrites to "#"
    // wherever it sits — url() arguments, image-set() bare strings, content.
    ['p{a:url("javascript:x")}', 'p{a:url("#")}'],
    ['p{a:image-set("javascript:x" 1x)}', 'p{a:image-set("#" 1x)}'],
    ["p{a:image-set('javascript:x' 1x)}", 'p{a:image-set("#" 1x)}'],
    ['p{a:-webkit-image-set("javascript:x" 1x)}', 'p{a:-webkit-image-set("#" 1x)}'],
    ['p{a:im\\61ge-set("javascript:x" 1x)}', 'p{a:im\\61ge-set("#" 1x)}'],
    ['p{a:image("javascript:x")}', 'p{a:image("#")}'],
    ['p{list-style:image("javascript:x")}', 'p{list-style:image("#")}'],
    ["p{a:cross-fade(url(javascript:x),red)}", 'p{a:cross-fade(url("#"),red)}'],
    ['p{a:cross-fade("javascript:x",red)}', 'p{a:cross-fade("#",red)}'],
    ["a{--x:url(javascript:x)}", 'a{--x:url("#")}'],
    ["p{a:var(--x,url(javascript:x))}", 'p{a:var(--x,url("#"))}'],
    ["@font-face{src:url(javascript:x)}", '@font-face{src:url("#")}'],
    ['@font-face{src:"javascript:x"}', '@font-face{src:"#"}'],
    ['p{content:"javascript:x";b:c}', 'p{content:"#";b:c}'],
    ["p{content:'javascript:x'}", 'p{content:"#"}'],
    ['p{a:"javascript:x"}', 'p{a:"#"}'],
    ['p{a:"data:text/html,x"}', 'p{a:"#"}'],
    ['p{a:"data:image/png,x"}', 'p{a:"data:image/png,x"}'],
    ['p{a:image-set("data:image/png,x" 1x)}', 'p{a:image-set("data:image/png,x" 1x)}'],
    ['p{a:"safe.css"}', 'p{a:"safe.css"}'],
    ['p{a:u\\72 l("javascript:x")}', 'p{a:u\\72 l("#")}'],
    // A bad token's payload cannot be trusted: the whole containing
    // declaration drops inside braces; at top level the whole rule goes.
    ['p{a:url("javascript:x', "p{"],
    ['a{color:red;background:url("javascript:alert}', "a{color:red;"],
    ["p{a:url(x y);b:c}", "p{b:c}"],
    ["p{a:url(a b)}", "p{}"],
    ["p{a:url(a b", "p{"],
    ['p{a:url(x"y\\z)}', "p{}"],
    ["p{a:url(a\\\nb)}", "p{}"],
    ['p{a:url("x', "p{"],
    ['p{content:"unterminated', "p{"],
    ['p{content:"newline\nb"}', "p{"],
    ['p{content:"x\\', "p{"],
    ["x url(bad y){c:d}", ""],
    ["x url(bad y){c:d}p{a:b}", "p{a:b}"],
    ["@media s{x url(bad y){c:d}}", "@media s{}"],
    ['x "y{p:a}q{b:c}', ""],
    ['@import "x', ""],
    ['@import url("x', ""],
    ["@import url(bad y);p{a:b}", "p{a:b}"],
    ["@import url(bad y){p{a:b}}q{c:d}", "q{c:d}"],
  ])("should rewrite the css decision edge %s exactly", (css, expected) => {
    const out = scrubbed(`<style>${css}</style>`);
    expect(styleTextOf(out)).toBe(expected);
    assertClean(out);
  });

  it("should keep a url-shaped ident that never forms a function token", () => {
    // `url\28` decodes to the identifier `url(` — browsers see an ident, not a
    // url() call, so the declaration is inert and stays verbatim. No assertClean:
    // the regex oracle reads `url(` after decoding and cannot see the difference.
    const out = scrubbed(`<style>p{a:url\\28 javascript:x)}</style>`);
    expect(styleTextOf(out)).toBe("p{a:url\\28 javascript:x)}");
  });

  it.each([
    ["a.png,javascript:alert(1)", "a.png,#"],
    ["a.png, javascript:alert(1)", "a.png, #"],
    ["a.png,javascript:alert(1),b.png", "a.png,#,b.png"],
    ["javascript:x,a.png", "#,a.png"],
    ["a.png 1x,javascript:alert(1) 2x", "a.png 1x,# 2x"],
    ["data:image/png;base64,AAAA 1x, b.png", "data:image/png;base64,AAAA 1x, b.png"],
    ["data:text/html,x 1x, b.png", "#,x 1x, b.png"],
    ["a.png 1x,", "a.png 1x,"],
    ["a.png 1x,  ", "a.png 1x,  "],
  ])("should neutralize the comma-attached srcset url %s", (value, expected) => {
    const out = scrubbed(`<img srcset="${value}">`);
    const img = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
      (el) => el.tagName === "img",
    );
    expect(img).toBeDefined();
    if (img === undefined) return;
    expect(attrValueOf(img, "srcset")).toBe(expected);
    assertClean(out);
  });

  it("should keep a url-shaped function whose name decodes to url inside a string", () => {
    const out = scrubbed(
      '<p style="background:u\\72 l(javascript:x)">a</p>' +
        '<p style="background:image-set(&quot;javascript:x&quot; 1x)">b</p>',
    );
    const ps = parsedElements(out).filter((el) => el.tag === "p");
    expect(ps[0]?.attrs.find(([name]) => name === "style")?.[1]).toContain('url("#")');
    const s1 = ps[1]?.attrs.find(([name]) => name === "style")?.[1] ?? "";
    expect(cssDangerOf(s1)).toEqual([]);
    assertClean(out);
  });

  it("should never flag external resources under the capture preset", () => {
    for (const src of ["x.png", "https://cdn.example/x.png", "javascript:x"]) {
      const img = elementsOf(parseHtml(`<img src="${src}">`).root).find((el) => el.tag === "img");
      expect(img).toBeDefined();
      if (img === undefined) return;
      expect(hasExternalResource(img, "capture")).toBe(false);
    }
  });

  it("should drop a stylesheet exactly at the token cap and a byte over the size cap", () => {
    // Mirrors CSS_SCRUB_LIMITS in src/css/scrub.ts.
    const tokenCap = 50_000;
    const byteCap = 5_000_000;
    const atCap = scrubbed(`<style>${";".repeat(tokenCap)}</style>`);
    expect(styleTextOf(atCap)).toBe(";".repeat(tokenCap));
    assertClean(atCap);
    const overCap = scrubbed(`<style>${";".repeat(tokenCap + 1)}</style>`);
    expect(overCap).not.toContain("<style");
    assertClean(overCap);
    const atBytes = scrubbed(`<style>${"a".repeat(byteCap)}</style>`);
    expect(styleTextOf(atBytes)).toBe("a".repeat(byteCap));
    const overBytes = scrubbed(`<style>${"a".repeat(byteCap + 1)}</style>`);
    expect(overBytes).not.toContain("<style");
  });

  it.each([
    ['<a href="jav&#9;ascript:x">x</a>', 'href="#"'],
    ['<svg><a xlink:href="javascript:x"><text>t</text></a></svg>', 'href="#"'],
    ['<svg><use xlink:href="javascript:x"/></svg>', 'href="#"'],
    ['<form action="vbscript:x"><input></form>', 'action="#"'],
    ['<form action="data:image/png;base64,x"><input></form>', 'action="#"'],
    ['<a href="data:text/html,x">x</a>', 'href="#"'],
    ['<a src="data:image/png;base64,x">x</a>', 'src="data:image/png;base64,x"'],
    ['<svg><a xlink:href="data:image/png;base64,x"><text>t</text></a></svg>', 'href="#"'],
    ['<area href="javascript:x">', 'href="#"'],
  ])("should neutralize the navigable payload in %s", (html, rewritten) => {
    const out = scrubbed(html);
    expect(out).toContain(rewritten);
    expect(out).not.toContain("javascript:");
    assertClean(out);
  });

  it("should neutralize a data: document payload on a navigable href but keep an image data: elsewhere", () => {
    const out = scrubbed(
      '<a href="data:image/png;base64,x">a</a><img src="data:image/png;base64,x">',
    );
    const els = browserElementsOf(parse5(out, { scriptingEnabled: true }));
    const a = els.find((el) => el.tagName === "a");
    const img = els.find((el) => el.tagName === "img");
    expect(a).toBeDefined();
    expect(img).toBeDefined();
    if (a === undefined || img === undefined) return;
    expect(attrValueOf(a, "href")).toBe("#");
    expect(attrValueOf(img, "src")).toBe("data:image/png;base64,x");
    assertClean(out);
  });

  it("should pin the exact srcset rewrite bytes", () => {
    const out = scrubbed(
      '<img srcset="javascript:x 1x, data:image/png;base64,AAAA 2x, https://cdn/b.png 3x">',
    );
    const img = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
      (el) => el.tagName === "img",
    );
    expect(img).toBeDefined();
    if (img === undefined) return;
    expect(attrValueOf(img, "srcset")).toBe(
      "# 1x, data:image/png;base64,AAAA 2x, https://cdn/b.png 3x",
    );
    assertClean(out);
  });

  it.each(["javascript:x1x", "java\tscript:x 1x", " vbscript:x  , a.png 2x"])(
    "should neutralize the comma-attached srcset payload %s",
    (value) => {
      const out = scrubbed(`<img srcset="${value}">`);
      const img = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
        (el) => el.tagName === "img",
      );
      expect(img).toBeDefined();
      if (img === undefined) return;
      expect(attrValueOf(img, "srcset") ?? "").not.toMatch(/javascript|vbscript/iu);
      assertClean(out);
    },
  );

  it("should pin the exact ping rewrite bytes", () => {
    const out = scrubbed('<a ping="javascript:x https://ok.example/p">x</a>');
    const a = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
      (el) => el.tagName === "a",
    );
    expect(a).toBeDefined();
    if (a === undefined) return;
    expect(attrValueOf(a, "ping")).toBe("# https://ok.example/p");
    assertClean(out);
  });

  it("should keep a meta element whose http-equiv attribute carries no value", () => {
    const out = scrubbed("<head><meta http-equiv></head>");
    const meta = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
      (el) => el.tagName === "meta",
    );
    expect(meta).toBeDefined();
    assertClean(out);
  });

  it("should drop a meta refresh written in any casing", () => {
    const out = scrubbed('<head><meta http-equiv="ReFresh" content="0;url=x"></head>');
    expect(out).not.toContain("meta");
    assertClean(out);
  });

  it("should keep an http-equiv attribute on a non-meta element", () => {
    const out = scrubbed('<div http-equiv="refresh">x</div>');
    const div = parsedElements(out).find((el) => el.tag === "div");
    expect(div?.attrs).toContainEqual(["http-equiv", "refresh"]);
    assertClean(out);
  });

  it("should drop a stylesheet link mixed with a non-allowlisted rel", () => {
    const out = scrubbed(
      '<head><link rel="stylesheet prefetch" href="x.css"><link rel="stylesheet icon" href="y.css"></head>',
    );
    const links = browserElementsOf(parse5(out, { scriptingEnabled: true })).filter(
      (el) => el.tagName === "link",
    );
    expect(links).toHaveLength(1);
    expect(links[0]).toBeDefined();
    if (links[0] === undefined) return;
    expect(attrValueOf(links[0], "href")).toBe("y.css");
    assertClean(out);
  });

  it("should match rel tokens case-insensitively", () => {
    const out = scrubbed('<head><link rel="STYLESHEET" href="x.css"></head>');
    const link = browserElementsOf(parse5(out, { scriptingEnabled: true })).find(
      (el) => el.tagName === "link",
    );
    expect(link).toBeDefined();
    assertClean(out);
  });

  it("should rewrite a plaintext element as pre", () => {
    const out = scrubbed("<body><plaintext>x");
    expect(out).toContain("<pre>x</pre>");
    assertClean(out);
  });
});

/* ----------------------------- raw-text safety ---------------------------- */

describe("capture preset · raw text safety", () => {
  it("should keep svg style text as inert text even when it holds a fake close", () => {
    const out = scrubbed(
      "<svg><style><![CDATA[</style><script>alert(1)</script>]]></style><use href='#i'/></svg>",
    );
    const doc = parse5(out, { scriptingEnabled: true });
    for (const el of browserElementsOf(doc)) {
      expect(el.tagName).not.toBe("script");
    }
    const style = browserElementsOf(doc).find((el) => el.tagName === "style");
    expect(style).toBeDefined();
    assertClean(out);
  });

  it("should keep mathml style text safe inside integration points", () => {
    const out = scrubbed(
      '<math><mtext><style>.a{fill:red}</style><img src=x onerror="alert(1)"></mtext></math>',
    );
    const doc = parse5(out, { scriptingEnabled: true });
    const img = browserElementsOf(doc).find((el) => el.tagName === "img");
    expect(img).toBeDefined();
    expect(img?.attrs.some((attr) => attrNameOf(attr).startsWith("on"))).toBe(false);
    assertClean(out);
  });

  it("should collapse foreign style element children to their text before scrubbing", () => {
    const out = scrubbed("<svg><style><desc>p{fill:red}</desc></style></svg>");
    expect(out).toContain("p{fill:red}");
    assertClean(out);
  });

  it("should read annotation-xml without an encoding attribute as mathml context", () => {
    const out = scrubbed("<math><annotation-xml><mi>a</mi></annotation-xml></math>");
    expect(out).toContain("<annotation-xml>");
    assertClean(out);
  });

  it("should read annotation-xml with an html encoding as html context", () => {
    const out = scrubbed(
      '<math><annotation-xml encoding="text/html"><b>i</b></annotation-xml></math>',
    );
    expect(out).toContain("<b>i</b>");
    assertClean(out);
  });

  it("should not let foreign-content text under a raw-text tag reopen markup", () => {
    const out = scrubbed(
      "<svg><xmp><![CDATA[<script>alert(1)</script>]]></xmp><noembed><b>x</b></noembed></svg>",
    );
    const doc = parse5(out, { scriptingEnabled: true });
    for (const el of browserElementsOf(doc)) {
      expect(el.tagName).not.toBe("script");
    }
    assertClean(out);
  });

  it("should handle the classic mathml mXSS shape without executable leftovers", () => {
    const out = scrubbed(
      '<math><mtext><table><mglyph><style><!--</style><img src=x onerror="alert(1)"></mglyph></table></mtext></math>',
    );
    const doc = parse5(out, { scriptingEnabled: true });
    for (const el of browserElementsOf(doc)) {
      expect(FORBIDDEN_TAGS.has(el.tagName.toLowerCase())).toBe(false);
      for (const attr of el.attrs) {
        expect(attrNameOf(attr).startsWith("on")).toBe(false);
      }
    }
    assertClean(out);
  });

  /* A `<` in style text collapses to `<\/` only inside html-namespace style —
     foreign-context raw text gets markup escaping instead. Asserted on the raw
     output because `&lt;` decodes back to `<` on re-parse. */
  it.each([
    // Foreign-context style children parse as markup — a literal `</` never
    // reaches text there, so the `<` enters via an entity.
    ["<svg><style>.a{content:'&lt;/1'}</style></svg>", "&lt;/1"],
    ["<math><style>.a{content:'&lt;/1'}</style></math>", "&lt;/1"],
    [
      "<math><annotation-xml encoding=\"text/xml\"><style>.a{content:'&lt;/1'}</style></annotation-xml></math>",
      "&lt;/1",
    ],
    ['<math><annotation-xml><style>.a{content:"&lt;/1"}</style></annotation-xml></math>', "&lt;/1"],
    ["<math><mtext><mglyph><style>.a{content:'&lt;/1'}</style></mglyph></mtext></math>", "&lt;/1"],
    [
      "<math><mtext><malignmark><style>.a{content:'&lt;/1'}</style></malignmark></mtext></math>",
      "&lt;/1",
    ],
    // Inside the html integration points `<style>` is raw text — a literal
    // `</` + non-letter stays text and collapses to `<\/`.
    ["<svg><title><style>.a{content:'</1'}</style></title></svg>", "<\\/1"],
    ["<svg><desc><style>.a{content:'</1'}</style></desc></svg>", "<\\/1"],
    ["<svg><foreignObject><style>.a{content:'</1'}</style></foreignObject></svg>", "<\\/1"],
    ["<math><mi><style>.a{content:'</1'}</style></mi></math>", "<\\/1"],
    ["<math><mtext><style>.a{content:'</1'}</style></mtext></math>", "<\\/1"],
    [
      "<math><annotation-xml encoding=\"text/html\"><style>.a{content:'</1'}</style></annotation-xml></math>",
      "<\\/1",
    ],
    [
      "<math><annotation-xml encoding=\"APPLICATION/XHTML+XML\"><style>.a{content:'</1'}</style></annotation-xml></math>",
      "<\\/1",
    ],
    ["<style>.a{content:'</1'}</style>", "<\\/1"],
  ])("should escape style text for the namespace it re-parses in: %s", (html, marker) => {
    const out = scrubbed(html);
    expect(out).toContain(marker);
    assertClean(out);
  });

  it("should keep svg a xlink:href neutralized but leave the svg link itself", () => {
    const out = scrubbed('<svg><a xlink:href="vbscript:x"><text>t</text></a></svg>');
    expect(out).toContain('href="#"');
    expect(out).toContain("<text>t</text>");
    assertClean(out);
  });

  it("should escape entity-decoded text inside foreign raw-text elements", () => {
    const out = scrubbed(
      "<svg><xmp>&lt;script&gt;x&lt;/script&gt;</xmp><noframes>&lt;b&gt;</noframes></svg>",
    );
    const doc = parse5(out, { scriptingEnabled: true });
    for (const el of browserElementsOf(doc)) {
      expect(FORBIDDEN_TAGS.has(el.tagName.toLowerCase())).toBe(false);
      expect(el.tagName).not.toBe("b");
    }
    expect(out).toContain("&lt;script&gt;");
    expect(out).toContain("&lt;b&gt;");
    assertClean(out);
  });

  it("should join foreign style children in document order", () => {
    const out = scrubbed("<svg><style><desc>a</desc><desc>b</desc></style></svg>");
    expect(out).toContain("<style>ab</style>");
    assertClean(out);
  });

  it("should not mistake an arbitrary encoding attribute on another math element for annotation-xml", () => {
    const out = scrubbed(
      "<math><foo encoding=\"text/html\"><style>.a{content:'&lt;/1'}</style></foo></math>",
    );
    expect(out).toContain("&lt;/1");
    assertClean(out);
  });

  it("should read the encoding attribute past earlier attributes on annotation-xml", () => {
    const out = scrubbed(
      '<math><annotation-xml class="x" encoding="text/html"><style>.a{content:\'</1\'}</style></annotation-xml></math>',
    );
    expect(out).toContain("<\\/1");
    assertClean(out);
  });
});

/* --------------------------- adversarial corpus --------------------------- */

const CONTEXTS: readonly (readonly [string, (payload: string) => string])[] = [
  ["markup", (p) => `<div>${p}</div>`],
  ["attribute value", (p) => `<div title="${p}">x</div>`],
  ["style text", (p) => `<style>${p}</style>`],
  ["style attribute", (p) => `<div style="${p}">x</div>`],
  ["href", (p) => `<a href="${p}">x</a>`],
  ["src", (p) => `<img src="${p}">`],
  ["srcset", (p) => `<img srcset="${p} 1x">`],
  ["action", (p) => `<form action="${p}"><button>g</button></form>`],
  ["poster", (p) => `<video poster="${p}"></video>`],
  ["xlink:href", (p) => `<svg><image xlink:href="${p}"/></svg>`],
  ["template content", (p) => `<template><div>${p}</div></template>`],
  ["svg context", (p) => `<svg>${p}</svg>`],
  ["mathml context", (p) => `<math>${p}</math>`],
];

describe("capture preset · XSS_PAYLOADS in every context", () => {
  for (const [contextName, wrap] of CONTEXTS) {
    it.each(XSS_PAYLOADS.map((entry) => [entry.id, entry.payload] as const))(
      `should scrub payload %s inside ${contextName}`,
      (_id, payload) => {
        const out = scrubbed(wrap(payload));
        assertClean(out);
      },
    );
  }

  it("should leave payload data as inert text inside attribute values", () => {
    for (const entry of XSS_PAYLOADS) {
      // &quot; keeps the payload inside the quoted value so the attribute itself is
      // what the checker scans — raw `"` payloads belong to the breakout contexts
      // swept by the it.each above.
      const payload = entry.payload.replaceAll('"', "&quot;");
      const out = scrubbed(`<div title="${payload}" id="t">x</div>`);
      const root = parseHtml(out).root;
      const host = elementsOf(root).find((el) => el.tag === "div" && el.attrs.length > 0);
      expect(host, `div missing for ${entry.id}`).toBeDefined();
      if (host === undefined) return;
      assertNoElementsFromData({ childNodes: host.children.map(domLikeOf) }, ["x"]);
    }
  });

  it.each(MALFORMED_HTML.map((entry) => [entry.id, entry] as const))(
    "should scrub malformed corpus entry %s without throwing",
    (_id, entry) => {
      const text = malformedHtmlText(entry);
      const out = scrubbed(text);
      expect(parse5(out, { scriptingEnabled: true })).toBeDefined();
      assertClean(out);
    },
  );

  it("should scrub 200 generated malformed documents without throwing", () => {
    for (const html of malformedHtmlSample(20260708, 200)) {
      assertClean(scrubbed(html));
    }
  });
});

/* ------------------------- structure and idempotence ---------------------- */

describe("capture preset · structure and idempotence", () => {
  it("should survive a 5000-deep page without recursion", () => {
    const out = scrubbed(`<body>${nestedTagHtml("div", 5000, "d")}</body>`);
    expect(out).toContain("d");
    assertClean(out);
  });

  it("should be idempotent on hostile input", () => {
    const hostiles = [
      "<svg><style><![CDATA[</style><script>alert(1)</script>]]></style></svg>",
      '<p style="background:url(javascript:x)" onclick="x">t</p><isindex action="x">',
      '<template shadowrootmode="open"><style>a{color:red}</style><script>x</script></template>',
      '<a href="javascript:x">x</a><img srcset="a.png 1x, javascript:y 2x">',
      "<style>@import 'javascript:x';p{behavior:u\\72l(x)}</style>",
      '<math><mtext><table><mglyph><style><!--</style><img src=x onerror="x"></mglyph></table></mtext></math>',
    ];
    for (const hostile of [...hostiles, ...MALFORMED_HTML.map((e) => malformedHtmlText(e))]) {
      const once = scrubbed(hostile);
      const twice = scrubbed(once);
      expect(twice, `not idempotent on ${hostile.slice(0, 60)}`).toBe(once);
    }
  });

  it("should be idempotent over the generated corpus", () => {
    for (const html of malformedHtmlSample(11, 100)) {
      const once = scrubbed(html);
      expect(scrubbed(once)).toBe(once);
    }
  });
});
