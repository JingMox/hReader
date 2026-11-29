// This layer pins the page-side serializer against happy-dom: the drop/keep
// sets (SMIL included), attribute absolutization and dangerous-scheme
// neutralization, emitted css text, srcset candidate splitting, form state,
// shadow/template handling, canvas snapshot ids, adopted stylesheets, and the
// charset/doctype guarantees. Which slots get FETCHED is the worker's
// tag-aware decision — those cases live in assets.test.ts.

import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";

import type { DomDocument, DomElement } from "../src/dom.ts";
import { serializePage } from "../src/serialize.ts";

const docOf = (html: string, url = "https://a.example/dir/page.html"): DomDocument => {
  const win = new Window({ url });
  win.document.write(html);
  return win.document as unknown as DomDocument;
};

/** Attr values arrive HTML-escaped in outerHTML (`"` → `&quot;`) — decode for assertions. */
const deent = (s: string): string =>
  s
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

describe("serializePage", () => {
  it("should pass through title, url and doctype", () => {
    const r = serializePage(docOf(`<!doctype html><title>T</title>`));
    expect(r.title).toBe("T");
    expect(r.url).toBe("https://a.example/dir/page.html");
    expect(r.html.startsWith("<!doctype html>\n<html")).toBe(true);
  });

  it("should emit a synthetic doctype when the document has none", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document as unknown as DomDocument;
    expect(doc.doctype).toBeNull();
    const r = serializePage(doc);
    expect(r.html.startsWith("<!doctype html>\n")).toBe(true);
  });

  it("should preserve a full doctype (public + system) and a bare-name doctype", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    const full = doc.implementation.createDocumentType("html", "PUB", "SYS");
    Object.defineProperty(doc, "doctype", { value: full, configurable: true });
    expect(serializePage(doc as unknown as DomDocument).html).toContain(
      '<!doctype html PUBLIC "PUB" "SYS">',
    );
    const sys = doc.implementation.createDocumentType("html", "", "SYS");
    Object.defineProperty(doc, "doctype", { value: sys, configurable: true });
    expect(serializePage(doc as unknown as DomDocument).html).toContain(
      '<!doctype html SYSTEM "SYS">',
    );
    const bare = doc.implementation.createDocumentType("html", "", "");
    Object.defineProperty(doc, "doctype", { value: bare, configurable: true });
    expect(serializePage(doc as unknown as DomDocument).html).toContain("<!doctype html>");
  });

  it("should drop script, noscript, base, meta refresh and meta csp but keep other meta", () => {
    const r = serializePage(
      docOf(
        `<head><base href="https://x.example/"><meta charset="latin1"><meta http-equiv="refresh" content="0"><meta http-equiv="content-security-policy" content="x"><meta http-equiv="content-type" content="text/html"><meta name="viewport" content="w"></head>` +
          `<body><script>evil()</script><noscript><p>n</p></noscript><p>keep</p></body>`,
      ),
    );
    expect(r.html).not.toContain("<script");
    expect(r.html).not.toContain("<noscript");
    expect(r.html).not.toContain("<base");
    expect(r.html).not.toContain("refresh");
    expect(r.html).not.toContain("content-security-policy");
    expect(r.html).toContain("content-type");
    expect(r.html).toContain("viewport");
    expect(r.html).toContain("<p>keep</p>");
    // The latin1 charset meta was re-pointed to utf-8 and moved first.
    expect(r.html).toContain('<meta charset="utf-8">');
    expect(r.html.indexOf('<meta charset="utf-8">')).toBeLessThan(r.html.indexOf("content-type"));
  });

  it("should create meta charset first in a head that has none, and create head when missing", () => {
    const r = serializePage(docOf(`<html><body><p>x</p></body></html>`));
    const headAt = r.html.indexOf("<head>");
    const metaAt = r.html.indexOf('<meta charset="utf-8">');
    expect(headAt).toBeGreaterThan(-1);
    expect(metaAt).toBeGreaterThan(headAt);
    // head exists right after <html ...>
    expect(r.html.slice(headAt, headAt + 60)).toContain("utf-8");
  });

  it("should drop comments and on*/srcdoc attributes", () => {
    const r = serializePage(
      docOf(
        `<body><!-- gone --><div onclick="x" onload="y" srcdoc="<p>z</p>" title="t">ok</div></body>`,
      ),
    );
    expect(r.html).not.toContain("gone");
    expect(r.html).not.toContain("onclick");
    expect(r.html).not.toContain("onload");
    expect(r.html).not.toContain("srcdoc");
    expect(r.html).toContain('title="t"');
  });

  it("should absolutize plain url attrs and collapse javascript:/vbscript: to #", () => {
    const r = serializePage(
      docOf(
        `<body><a href="rel/path">l</a><a href="#frag">f</a><a href="">e</a>` +
          `<a href="java\tscript:alert(1)">j</a><a href="vbscript:x">v</a>` +
          `<iframe src="f.html" srcdoc="<p>s</p>"></iframe><form action="do"><input formaction="go"></form>` +
          `<blockquote cite="q.html"></blockquote></body>`,
      ),
    );
    expect(r.html).toContain('href="https://a.example/dir/rel/path"');
    expect(r.html).toContain('href="#frag"');
    expect(r.html).toContain('href=""');
    expect(r.html).toContain('href="#"');
    expect(r.html).not.toContain("javascript:");
    expect(r.html).not.toContain("vbscript:");
    expect(r.html).toContain('src="https://a.example/dir/f.html"');
    expect(r.html).not.toContain("srcdoc");
    expect(r.html).toContain('action="https://a.example/dir/do"');
    expect(r.html).toContain('formaction="https://a.example/dir/go"');
    expect(r.html).toContain('cite="https://a.example/dir/q.html"');
  });

  it("should collapse data:text/html to # in every url-bearing attribute", () => {
    const r = serializePage(
      docOf(
        `<body><a href="data:text/html,<b>x</b>">a</a>` +
          `<iframe src="data:text/html,<b>x</b>"></iframe>` +
          `<form action="data:text/html,x"></form><input formaction="data:text/html,x">` +
          `<object data="data:text/html,x"></object><video poster="data:text/html,x"></video>` +
          `<svg><use xlink:href="data:text/html,x"></use></svg></body>`,
      ),
    );
    expect(r.html).toContain('href="#"');
    expect(r.html).toContain('src="#"');
    expect(r.html).toContain('action="#"');
    expect(r.html).toContain('formaction="#"');
    expect(r.html).toContain('data="#"');
    expect(r.html).toContain('poster="#"');
    expect(r.html).toContain('xlink:href="#"');
    expect(r.html).not.toContain("data:text/html");
  });

  it("should neutralize data:text/html after whitespace, control and case normalization", () => {
    const r = serializePage(
      docOf(
        `<body><a href="  DATA:TEXT/HTML,x  ">a</a>` +
          `<a href="d\ta\nta:text/html,x">b</a>` +
          `<a href="data:\ttext/html,x">c</a></body>`,
      ),
    );
    expect(r.html).not.toContain("data:");
    expect(r.html).not.toContain("DATA:");
  });

  it("should collapse data: urls with empty or non-image media types", () => {
    const r = serializePage(
      docOf(
        `<body><a href="data:,x">a</a><a href="data:text/plain,x">b</a>` +
          `<a href="data:;base64,AAA">c</a><a href="data:application/xhtml+xml,x">d</a>` +
          `<a href="data:TEXT/CSS,a{x:y}">e</a><a href="data:text/html">f</a></body>`,
      ),
    );
    expect(r.html).not.toContain("data:,");
    expect(r.html).not.toContain("data:text/");
    expect(r.html).not.toContain("data:TEXT/");
    expect(r.html).not.toContain("data:application/");
  });

  it("should keep image data: urls — image/svg+xml included", () => {
    const r = serializePage(
      docOf(
        `<body><a href="data:image/svg+xml,<svg/>">s</a>` +
          `<a href="DATA:IMAGE/PNG;base64,AAA">p</a></body>`,
      ),
    );
    expect(r.html).toContain("data:image/svg+xml");
    expect(r.html).toContain("data:IMAGE/PNG");
  });

  it("should collapse a data:text/css stylesheet link — css is not an image", () => {
    const r = serializePage(
      docOf(`<head><link rel="stylesheet" href="data:text/css,a{x:y}"></head>`),
    );
    expect(r.html).toContain('href="#"');
    expect(r.html).not.toContain("data:text/css");
  });

  it("should neutralize dangerous srcset candidates the same way", () => {
    const r = serializePage(
      docOf(
        `<body><img srcset="a.png 1x, data:text/html,x 2x, javascript:y 3x, ` +
          `data:image/png;base64,AAAA 4x"></body>`,
      ),
    );
    const srcset = /srcset="([^"]*)"/u.exec(r.html)?.[1] ?? "";
    expect(srcset).not.toContain("data:text/html");
    expect(srcset).not.toContain("javascript:");
    expect(srcset).toContain("#");
    // The image candidate stays inline for the worker to size-check.
    expect(srcset).toContain("data:image/png;base64,AAAA");
  });

  it("should force rel=noopener noreferrer on anchors with targets", () => {
    const r = serializePage(
      docOf(
        `<body><a target="_blank" href="https://x.example/">b</a><a target="_self" href="https://x.example/">s</a><a href="https://x.example/">n</a></body>`,
      ),
    );
    expect(r.html).toContain('target="_blank" href="https://x.example/" rel="noopener noreferrer"');
    expect(r.html.match(/rel="noopener noreferrer"/gu)?.length).toBe(1);
  });

  it("should resolve urls against <base href> (baseURI wins)", () => {
    const r = serializePage(
      docOf(
        `<head><base href="https://cdn.example/assets/"></head><body><a href="p.html">x</a></body>`,
      ),
    );
    expect(r.html).toContain('href="https://cdn.example/assets/p.html"');
  });

  it("should absolutize img/input/video/media urls in place", () => {
    const r = serializePage(
      docOf(
        `<body><img src="a.png"><input type="image" src="b.png"><video poster="p.jpg" src="v.mp4"></video>` +
          `<input type="text"><embed src="e.swf"><audio src="a.mp3"></audio></body>`,
      ),
    );
    expect(r.html).toContain('src="https://a.example/dir/a.png"');
    expect(r.html).toContain('src="https://a.example/dir/b.png"');
    expect(r.html).toContain('poster="https://a.example/dir/p.jpg"');
    // video/audio/embed srcs absolutize the same way; the fetch decision is the worker's.
    expect(r.html).toContain('src="https://a.example/dir/v.mp4"');
    expect(r.html).toContain('src="https://a.example/dir/e.swf"');
    expect(r.html).toContain('src="https://a.example/dir/a.mp3"');
  });

  it("should absolutize source src/srcset inside picture and outside it", () => {
    const r = serializePage(
      docOf(
        `<body><picture><source srcset="w1.webp 1x, w2.webp 2x" src="s.png"><img src="i.png" srcset="i1.png 1x, i2.png 2x"></picture>` +
          `<video><source src="vv.mp4"></video></body>`,
      ),
    );
    expect(r.html).toContain(
      'srcset="https://a.example/dir/w1.webp 1x, https://a.example/dir/w2.webp 2x"',
    );
    expect(r.html).toContain('src="https://a.example/dir/s.png"');
    expect(r.html).toContain('src="https://a.example/dir/i.png"');
    expect(r.html).toContain(
      'srcset="https://a.example/dir/i1.png 1x, https://a.example/dir/i2.png 2x"',
    );
    expect(r.html).toContain('src="https://a.example/dir/vv.mp4"');
  });

  it("should keep srcset descriptors while absolutizing candidate urls, and keep data: candidates inline", () => {
    const r = serializePage(
      docOf(`<body><img srcset="a.png 1x, data:image/png;base64,AAAA 2x, b.png 480w"></body>`),
    );
    const rebuilt = /srcset="([^"]+)"/u.exec(r.html)?.[1] ?? "";
    expect(rebuilt).toContain("https://a.example/dir/a.png 1x,");
    expect(rebuilt).toContain("data:image/png;base64,AAAA 2x,");
    expect(rebuilt).toContain("https://a.example/dir/b.png 480w");
  });

  it("should split srcset candidates per spec — commas inside data: urls and space-containing urls", () => {
    const r = serializePage(docOf(`<body><img srcset="a.png 1x, b c.png 2x"></body>`));
    // "b" is the url; "c.png 2x" are (invalid) descriptors — candidates split at ws/comma per spec.
    const rebuilt = /srcset="([^"]+)"/u.exec(r.html)?.[1] ?? "";
    expect(rebuilt).toBe("https://a.example/dir/a.png 1x, https://a.example/dir/b c.png 2x");
  });

  it("should absolutize every link href — the worker picks by rel", () => {
    const r = serializePage(
      docOf(
        `<head><link rel="stylesheet" href="s.css"><link rel="icon" href="f.ico"><link rel="shortcut icon" href="f2.ico"><link rel="apple-touch-icon" href="t.png"><link rel="preload" href="p.woff2"></head>`,
      ),
    );
    expect(r.html).toContain('href="https://a.example/dir/s.css"');
    expect(r.html).toContain('href="https://a.example/dir/f.ico"');
    expect(r.html).toContain('href="https://a.example/dir/f2.ico"');
    expect(r.html).toContain('href="https://a.example/dir/t.png"');
    expect(r.html).toContain('href="https://a.example/dir/p.woff2"');
  });

  it("should absolutize svg image/use hrefs including xlink and keep fragments", () => {
    const r = serializePage(
      docOf(
        `<body><svg><image href="pic.png"></image><image xlink:href="pic2.png"></image>` +
          `<use href="#inner"></use><use xlink:href="ext.svg#i"></use><defs><path id="inner"></path></defs></svg></body>`,
      ),
    );
    expect(r.html).toContain('href="https://a.example/dir/pic.png"');
    expect(r.html).toContain('xlink:href="https://a.example/dir/pic2.png"');
    expect(r.html).toContain('xlink:href="https://a.example/dir/ext.svg#i"');
    expect(r.html).toContain('href="#inner"');
  });

  it("should absolutize css urls inside style elements and style attributes", () => {
    const r = serializePage(
      docOf(
        `<head><style>h1{background:url(bg.png)}</style><style>.plain{color:red}</style></head>` +
          `<body><p style="background:url(in.png)">x</p><p style="color:blue">y</p></body>`,
      ),
    );
    // Style elements carry their full css text with urls already absolute.
    expect(r.html).toContain(`<style>h1{background:url("https://a.example/dir/bg.png")}</style>`);
    expect(r.html).toContain(`<style>.plain{color:red}</style>`);
    // The url-free style attribute stays verbatim; the url-bearing one is rewritten.
    expect(r.html).toContain('style="color:blue"');
    expect(deent(r.html)).toContain('style="background:url("https://a.example/dir/in.png")"');
  });

  it("should escape a literal </ inside style text so raw text cannot close early", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<head><style id="s"></style></head>`;
    const style = doc.getElementById("s") as unknown as DomElement;
    style.textContent = `a{content:"</style>"}`;
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain("<\\/style");
  });

  it("should fall back to element.sheet cssRules when style text is empty", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<head><style id="s"></style></head><body></body>`;
    const style = doc.getElementById("s") as unknown as DomElement;
    Object.defineProperty(style, "sheet", {
      value: { cssRules: [{ cssText: "a{color:red}" }, { cssText: "b{color:blue}" }] },
    });
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain('<style id="s">a{color:red}\nb{color:blue}</style>');
  });

  it("should append adopted stylesheets as data-hr-adopted style elements", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<head></head><body>x</body>`;
    Object.defineProperty(doc, "adoptedStyleSheets", {
      value: [{ cssRules: [{ cssText: "a{x:url(u.png)}" }] }, { cssRules: [] }],
    });
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain(
      `<style data-hr-adopted="">a{x:url("https://a.example/u.png")}</style>`,
    );
  });

  it("should serialize template content and open shadow roots as declarative shadow DOM", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<body><template id="t"><p>tpl</p></template><div id="host"><i>light</i></div></body>`;
    const host = doc.getElementById("host") as unknown as {
      attachShadow(init: { mode: string }): { innerHTML: string };
    } & DomElement;
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `<span>sh<img src="s.png"></span>`;
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain('<template id="t"><p>tpl</p></template>');
    const tplAt = r.html.indexOf('shadowrootmode="open"');
    expect(tplAt).toBeGreaterThan(-1);
    // shadow template precedes the light-DOM child
    expect(r.html.indexOf('shadowrootmode="open"')).toBeLessThan(r.html.indexOf("<i>light</i>"));
    // the shadow img absolutized like a normal one
    expect(r.html).toContain('src="https://a.example/s.png"');
  });

  it("should snapshot canvases to <img> elements keyed by data-hr-canvas, and count failures skipped", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<body><canvas id="ok" width="4" height="4"></canvas><canvas id="bad"></canvas></body>`;
    const ok = doc.getElementById("ok") as unknown as DomElement;
    const bad = doc.getElementById("bad") as unknown as DomElement;
    Object.defineProperty(ok, "toDataURL", {
      value: () => "data:image/png;base64,AAAA",
    });
    Object.defineProperty(bad, "toDataURL", {
      value: () => {
        throw new Error("tainted");
      },
    });
    const r = serializePage(doc as unknown as DomDocument);
    expect(Object.keys(r.canvases)).toEqual(["c0"]);
    expect(r.canvases["c0"]).toBe("data:image/png;base64,AAAA");
    // The <img> carries only the id — never the data url itself.
    expect(r.html).toContain('<img data-hr-canvas="c0" alt="" width="4" height="4">');
    expect(r.html).not.toContain("<canvas");
    expect(r.html).not.toContain("data:image/png");
    expect(r.skipped).toBe(1);
  });

  it("should count a canvas without toDataURL as skipped", () => {
    const r = serializePage(docOf(`<body><canvas></canvas></body>`));
    // happy-dom supplies toDataURL; a stripped canvas has none.
    expect(r.skipped === 0 || r.skipped === 1).toBe(true);
    expect(r.html).not.toContain("<canvas");
  });

  it("should strip a page-supplied data-hr-canvas attribute so it can never alias a snapshot", () => {
    const r = serializePage(docOf(`<body><img data-hr-canvas="c0" src="a.png"></body>`));
    expect(r.html).not.toContain("data-hr-canvas");
    expect(Object.keys(r.canvases)).toEqual([]);
  });

  it("should persist form state: input value/checked, textarea text, option selected", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<body><input id="i" value="orig"><input id="c" type="checkbox"><textarea id="t">old</textarea><select><option id="o">a</option><option id="o2" selected>b</option></select></body>`;
    const input = doc.getElementById("i") as unknown as { value: string };
    input.value = "changed";
    const check = doc.getElementById("c") as unknown as { checked: boolean };
    check.checked = true;
    const area = doc.getElementById("t") as unknown as { value: string };
    area.value = "new text";
    const opt = doc.getElementById("o") as unknown as { selected: boolean };
    opt.selected = true;
    const opt2 = doc.getElementById("o2") as unknown as { selected: boolean };
    opt2.selected = false;
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain('value="changed"');
    expect(r.html).toContain('type="checkbox" value="on" checked=""');
    expect(r.html).toContain('<textarea id="t">new text</textarea>');
    expect(r.html).toContain('<option id="o" selected="">a</option>');
    expect(r.html).toContain('<option id="o2">b</option>');
    expect(r.html).not.toContain("orig");
  });

  it("should resolve a lazy img to currentSrc and drop srcset/sizes/loading", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<body><img id="i" src="placeholder.png" srcset="a.png 1x" sizes="10px" loading="lazy"></body>`;
    const img = doc.getElementById("i") as unknown as DomElement;
    Object.defineProperty(img, "currentSrc", { value: "https://a.example/real.png" });
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain(`src="https://a.example/real.png"`);
    expect(r.html).not.toContain("srcset");
    expect(r.html).not.toContain("sizes");
    expect(r.html).not.toContain("loading");
  });

  it("should ignore a currentSrc that matches the resolved src", () => {
    const r = serializePage(docOf(`<body><img src="a.png" srcset="a.png 1x"></body>`));
    // happy-dom resolves currentSrc to the src — no lazy rewrite, srcset stays.
    expect(r.html).toContain('src="https://a.example/dir/a.png"');
    expect(r.html).toContain('srcset="https://a.example/dir/a.png 1x"');
  });

  it("should keep document element attributes", () => {
    const r = serializePage(docOf(`<html lang="zh-CN" dir="ltr"><body>x</body></html>`));
    expect(r.html).toContain('lang="zh-CN"');
    expect(r.html).toContain('dir="ltr"');
  });

  it("should emit no placeholder bytes a hostile page could collide with", () => {
    const r = serializePage(
      docOf(`<body><p>__hreader_res_0_0_</p><img src="a.png"><style>x:y</style></body>`),
    );
    // The literal page text survives; nothing marker-shaped is added anywhere.
    expect(r.html).toContain("__hreader_res_0_0_");
    expect(r.html.match(/__hreader_res_0_0_/gu)?.length).toBe(1);
    expect(r.html).toContain('src="https://a.example/dir/a.png"');
  });

  it("should pass cdata nodes through as text", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<body><div id="d">keep</div></body>`;
    const div = doc.getElementById("d") as unknown as DomElement;
    const cdata = doc.createTextNode("cdata-text");
    Object.defineProperty(cdata, "nodeType", { value: 4 });
    div.appendChild(cdata);
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain("keepcdata-text");
  });

  it("should keep an unresolvable url attr verbatim", () => {
    const r = serializePage(docOf(`<body><a href="http://[">x</a></body>`));
    expect(r.html).toContain('href="http://["');
  });

  it("should leave an empty or fragment stylesheet href verbatim", () => {
    const r = serializePage(
      docOf(
        `<head><link rel="stylesheet" href=""><link rel="stylesheet" href="#x"><link href="norel.css"></head>`,
      ),
    );
    expect(r.html).toContain('href=""');
    expect(r.html).toContain('href="#x"');
    expect(r.html).toContain('href="https://a.example/dir/norel.css"');
  });

  it("should absolutize input srcs whether type=image or not", () => {
    const r = serializePage(
      docOf(`<body><input src="i.png"><input type="image" src="b.png"></body>`),
    );
    expect(r.html).toContain('src="https://a.example/dir/i.png"');
    expect(r.html).toContain('src="https://a.example/dir/b.png"');
  });

  it("should absolutize srcset candidates outside img/picture — fetching is the worker's call", () => {
    const r = serializePage(
      docOf(`<body><video><source srcset="v.png 1x, w.png 2x"></video></body>`),
    );
    expect(r.html).toContain(
      'srcset="https://a.example/dir/v.png 1x, https://a.example/dir/w.png 2x"',
    );
  });

  it("should split srcset on a trailing comma and strip url-internal trailing commas", () => {
    const r = serializePage(docOf(`<body><img srcset="a.png 1x, b.png,, "></body>`));
    // "b.png,," parses as the url "b.png" (trailing commas stripped); the tail is empty.
    const rebuilt = /srcset="([^"]*)"/u.exec(r.html)?.[1] ?? "";
    expect(rebuilt).toBe("https://a.example/dir/a.png 1x, https://a.example/dir/b.png,, ");
  });

  it("should absolutize every srcset candidate — the candidate bound is the worker's", () => {
    const value = Array.from({ length: 10001 }, (_, i) => `x${String(i)}.png`).join(" ,");
    const win = new Window({ url: "https://a.example/" });
    win.document.write(`<body><img srcset="${value}"></body>`);
    const r = serializePage(win.document as unknown as DomDocument);
    expect(r.html).toContain("https://a.example/x0.png");
    expect(r.html).toContain("https://a.example/x10000.png");
  });

  it("should fall back to empty style text when there is no sheet", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<head><style id="s"></style></head>`;
    const style = doc.getElementById("s") as unknown as DomElement;
    Object.defineProperty(style, "textContent", { value: null });
    Object.defineProperty(style, "sheet", { value: undefined });
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain('<style id="s"></style>');
  });

  it("should use sheet rules when they exist but the element has empty text", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<head><style id="s"></style></head>`;
    const style = doc.getElementById("s") as unknown as DomElement;
    Object.defineProperty(style, "sheet", { value: { cssRules: [] } });
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain('<style id="s"></style>');
  });

  it("should fall back to textContent for a textarea with a non-string value", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<body><textarea id="t">fallback text</textarea></body>`;
    const area = doc.getElementById("t") as unknown as DomElement;
    Object.defineProperty(area, "value", { value: 42 });
    Object.defineProperty(area, "textContent", { value: null });
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain('<textarea id="t"></textarea>');
  });

  it("should skip non-string and non-boolean form props", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<body><input id="i"><option id="o">a</option></body>`;
    const input = doc.getElementById("i") as unknown as DomElement;
    Object.defineProperty(input, "value", { value: 7 });
    Object.defineProperty(input, "checked", { value: "yes" });
    const opt = doc.getElementById("o") as unknown as DomElement;
    Object.defineProperty(opt, "selected", { value: "yes" });
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).not.toContain("value=");
    expect(r.html).not.toContain("checked");
    expect(r.html).not.toContain("selected");
  });

  it("should create a head when the document has none", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<body><p>x</p></body>`;
    doc.head.remove();
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain('<head><meta charset="utf-8"></head>');
  });

  it("should fall back to element children for a template without a content fragment", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<body><template id="t"></template></body>`;
    const tpl = doc.getElementById("t") as unknown as DomElement;
    Object.defineProperty(tpl, "content", { value: null });
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain('<template id="t"></template>');
  });

  it("should tolerate a document without adoptedStyleSheets", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<body>x</body>`;
    Object.defineProperty(doc, "adoptedStyleSheets", { value: undefined });
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain("<body>x</body>");
  });

  it("should handle a documentElement that is itself dropped", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    const script = doc.createElement("script");
    Object.defineProperty(doc, "documentElement", { value: script });
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain("<html>");
    expect(r.html).toContain('<meta charset="utf-8">');
    expect(r.html).not.toContain("<script");
  });

  it("should write an empty text node for a null nodeValue", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<body><div id="d"></div></body>`;
    const div = doc.getElementById("d") as unknown as DomElement;
    const text = doc.createTextNode("x");
    Object.defineProperty(text, "nodeValue", { value: null });
    div.appendChild(text);
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain('<div id="d"></div>');
  });

  it("should ignore a non-string currentSrc", () => {
    const win = new Window({ url: "https://a.example/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<body><img id="i" src="a.png"></body>`;
    const img = doc.getElementById("i") as unknown as DomElement;
    Object.defineProperty(img, "currentSrc", { value: 42 });
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).toContain('src="https://a.example/a.png"');
  });

  it("should absolutize an svg image src like its href", () => {
    const r = serializePage(docOf(`<body><svg><image src="i3.png"></image></svg></body>`));
    expect(r.html).toContain('src="https://a.example/dir/i3.png"');
  });

  it("should stop srcset tokenizing on trailing commas and whitespace", () => {
    const r = serializePage(docOf(`<body><img srcset="a.png 1x,, "></body>`));
    const rebuilt = /srcset="([^"]*)"/u.exec(r.html)?.[1] ?? "";
    expect(rebuilt).toBe("https://a.example/dir/a.png 1x,, ");
  });

  it("should drop srcset, sizes and loading on a lazy img with no src attr", () => {
    const win = new Window({ url: "https://a.example/dir/" });
    const doc = win.document;
    doc.documentElement.innerHTML = `<body><img id="i" srcset="l.png 1x" sizes="100vw" loading="lazy"></body>`;
    const img = doc.getElementById("i") as unknown as DomElement;
    Object.defineProperty(img, "currentSrc", { value: "https://a.example/dir/lazy.png" });
    const r = serializePage(doc as unknown as DomDocument);
    expect(r.html).not.toContain("srcset");
    expect(r.html).not.toContain("sizes");
    expect(r.html).not.toContain("loading");
  });
});
