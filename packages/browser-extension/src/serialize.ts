// This layer: the page-side serializer. It runs inside chrome.scripting (isolated
// world, real DOM, no Node) and must be fully synchronous — executeScript reports
// the last statement's completion value, so serializePage is a pure
// Document -> result function, equally testable under happy-dom.
//
// The DOM -> html rewrite happens here because the MV3 service worker has no DOM
// APIs. There are no markers: every attribute value emitted is already the final
// absolute URL (or the inert `#`), every <style> body already carries its full
// css text, and canvases travel as PNG data urls keyed by a generated
// `data-hr-canvas` id the worker resolves on the parsed tree — never by string
// search. The id -> data url table is a Map everywhere in-process; on the wire
// (the executeScript completion value) it becomes [id, dataUrl] pairs so the
// shape stays JSON-compatible and no key can ever reach a prototype slot. A
// hostile page therefore cannot corrupt another slot's value: the worker
// rewrites attribute objects, not byte offsets in a string.

import { rewriteCssUrls, tokenizeCssUrls } from "./css";
import {
  CDATA_NODE,
  ELEMENT_NODE,
  TEXT_NODE,
  isDomElement,
  propOf,
  type CssSheetLike,
  type DomDocument,
  type DomElement,
  type DomNode,
  type DomParent,
} from "./dom";
import { LIMITS } from "./limits";

export interface SerializeResult {
  /** doctype + serialized `<html>`; every url already absolute or `#`. */
  readonly html: string;
  readonly title: string;
  /** The page URL — absolute, travels as the capture's sourceUrl. */
  readonly url: string;
  /**
   * `data-hr-canvas` id -> PNG data url, for each converted `<canvas>` — a Map
   * so no id can collide with an inherited object key. serialize-entry emits
   * it as `[id, dataUrl]` pairs, the JSON-compatible wire shape.
   */
  readonly canvases: ReadonlyMap<string, string>;
  /** Items counted but unrecoverable at serialize time (tainted canvases). */
  readonly skipped: number;
}

/**
 * Elements removed entirely — scripts, noscript, base, and the SMIL animation
 * family: `to`/`from`/`by`/`values` on those carry urls that animate into live
 * values, which the audit's attribute list cannot see, so the elements go.
 */
const DROP_TAGS: ReadonlySet<string> = new Set([
  "script",
  "noscript",
  "base",
  "animate",
  "set",
  "animatemotion",
  "animatetransform",
  "discard",
]);

/**
 * URL-bearing attributes resolved against baseURI. `srcset` is handled by its
 * own candidate parser; `style` by the css pipeline. Which of these also get
 * FETCHED is a separate, tag-aware decision the service worker makes on the
 * parsed tree.
 */
export const URL_ATTRS: ReadonlySet<string> = new Set([
  "href",
  "src",
  "poster",
  "action",
  "formaction",
  "data",
  "background",
  "cite",
  "longdesc",
  "ping",
  "profile",
  "manifest",
  "xlink:href",
]);

/** Matches the host scrub's normalization: browsers drop all whitespace/control before reading a scheme. */
export const normalizedScheme = (value: string): string => {
  const flat = value.replaceAll(/[\s\p{Cc}]/gu, "");
  const colon = flat.indexOf(":");
  return colon === -1 ? "" : flat.slice(0, colon + 1).toLowerCase();
};

/**
 * The lowercased media type of a `data:` url on the same whitespace/control-free
 * view the scheme check uses — `data:` defaults to `text/plain` when the type
 * is absent, so the caller decides what "absent" means.
 */
export const dataUrlMime = (value: string): string => {
  const flat = value.replaceAll(/[\s\p{Cc}]/gu, "");
  const comma = flat.indexOf(",");
  const meta = comma === -1 ? flat.slice("data:".length) : flat.slice("data:".length, comma);
  const semi = meta.indexOf(";");
  return (semi === -1 ? meta : meta.slice(0, semi)).toLowerCase();
};

/**
 * Whether a `data:` url names image content — `data:image/svg+xml` counts, an
 * absent media type does not. Non-image data urls are documents, not assets:
 * in a navigable or embedding attribute they must never survive to the output.
 */
export const dataUrlIsImage = (value: string): boolean => dataUrlMime(value).startsWith("image/");

const isWs = (ch: string | undefined): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";

interface SrcsetCandidate {
  readonly start: number;
  readonly end: number;
  readonly url: string;
}

/**
 * Srcset candidate spans per the spec split: a url runs until whitespace
 * (commas inside it — like a data: payload — belong to the url), trailing
 * commas are stripped, and descriptors run until the next comma. `a.png 1x,
 * b c.png 2x` therefore yields urls `a.png` and `b` (`c.png` is a descriptor).
 * Shared with the worker's srcset rewrite so both split identically.
 */
export const tokenizeSrcset = (value: string): SrcsetCandidate[] => {
  const out: SrcsetCandidate[] = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && (isWs(value[i]) || value[i] === ",")) i += 1;
    if (i >= value.length) break;
    const start = i;
    while (i < value.length && !isWs(value[i])) i += 1;
    let end = i;
    while (end > start && value[end - 1] === ",") end -= 1;
    const url = value.slice(start, end);
    while (i < value.length && value[i] !== ",") i += 1;
    if (url !== "") out.push({ start, end, url });
  }
  return out;
};

interface BuildCtx {
  readonly doc: DomDocument;
  readonly baseUrl: string;
  readonly canvases: Map<string, string>;
  canvasSeq: number;
  skipped: number;
}

const absolutize = (value: string, base: string): string => {
  if (value === "" || value.startsWith("#")) return value;
  try {
    return new URL(value, base).href;
  } catch {
    return value;
  }
};

/**
 * Dangerous urls collapse to the inert fragment — `javascript:`/`vbscript:`
 * always, and `data:` unless it names an image (everything else is a document
 * a browser could navigate to or embed). All other urls absolutize.
 */
const urlAttr = (value: string, base: string): string => {
  const scheme = normalizedScheme(value);
  if (scheme === "javascript:" || scheme === "vbscript:") return "#";
  if (scheme === "data:" && !dataUrlIsImage(value)) return "#";
  return absolutize(value, base);
};

/**
 * Css url tokens absolutize against baseURI too — the worker then re-emits the
 * same tokenized form. `""` and `#`-urls stay verbatim (a fragment reference
 * inside the document is not a fetchable resource).
 */
const absolutizeCss = (ctx: BuildCtx, text: string): string =>
  rewriteCssUrls(
    text,
    (url) => (url === "" || url.startsWith("#") ? url : absolutize(url, ctx.baseUrl)),
    LIMITS.cssUrlsPerSheet,
  ).text;

const metaBad = (el: DomElement): boolean => {
  const equiv = el.getAttribute("http-equiv");
  if (equiv === null) return false;
  const flat = equiv.trim().toLowerCase();
  return flat === "refresh" || flat === "content-security-policy";
};

const stringProp = (el: DomElement, key: string): string | undefined => {
  const value = propOf(el, key);
  return typeof value === "string" ? value : undefined;
};

/**
 * `</` anywhere in css text would close the enclosing raw-text element the
 * moment the serialized html is parsed. `<\/` is the CSS-equivalent escape — a
 * `\/` literal escape decodes straight back to `/` — and its bytes can never
 * form a raw-text terminator.
 */
const escapeCssRawText = (text: string): string => text.replace(/<\//gi, "<\\/");

/** srcset: every candidate is neutralized/absolutized; fetching is the worker's bounded decision. */
const rewriteSrcset = (ctx: BuildCtx, value: string): string => {
  const candidates = tokenizeSrcset(value);
  let out = "";
  let cursor = 0;
  for (const cand of candidates) {
    out += value.slice(cursor, cand.start);
    out += urlAttr(cand.url, ctx.baseUrl);
    cursor = cand.end;
  }
  return out + value.slice(cursor);
};

const writeFormState = (src: DomElement, out: DomElement, tag: string): void => {
  if (tag === "input") {
    const value = propOf(src, "value");
    if (typeof value === "string") out.setAttribute("value", value);
    const checked = propOf(src, "checked");
    if (typeof checked === "boolean") {
      if (checked) out.setAttribute("checked", "");
      else out.removeAttribute("checked");
    }
    return;
  }
  if (tag === "option") {
    const selected = propOf(src, "selected");
    if (typeof selected === "boolean") {
      if (selected) out.setAttribute("selected", "");
      else out.removeAttribute("selected");
    }
  }
};

/**
 * A canvas becomes an `<img>` carrying only the generated `data-hr-canvas` id
 * — deliberately no `src`, so the detached clone triggers no request. The id
 * keys into the `canvases` Map; the worker resolves it on the parsed tree.
 */
const buildCanvas = (ctx: BuildCtx, src: DomElement): DomElement => {
  const out = ctx.doc.createElement("img");
  const toDataURL = propOf(src, "toDataURL");
  let dataUrl: string | undefined;
  if (typeof toDataURL === "function") {
    try {
      const produced = (toDataURL as (type: string) => string).call(src, "image/png");
      if (typeof produced === "string" && produced.startsWith("data:")) dataUrl = produced;
    } catch {
      dataUrl = undefined;
    }
  }
  if (dataUrl === undefined) {
    ctx.skipped += 1;
  } else {
    const id = `c${String(ctx.canvasSeq)}`;
    ctx.canvasSeq += 1;
    ctx.canvases.set(id, dataUrl);
    out.setAttribute("data-hr-canvas", id);
  }
  out.setAttribute("alt", src.getAttribute("alt") ?? "");
  for (const name of ["width", "height"]) {
    const value = src.getAttribute(name);
    if (value !== null) out.setAttribute(name, value);
  }
  return out;
};

const styleText = (ctx: BuildCtx, src: DomElement): string => {
  let text = src.textContent ?? "";
  if (text.trim() === "") {
    const sheet = propOf(src, "sheet") as CssSheetLike | null | undefined;
    if (sheet !== null && sheet !== undefined && sheet.cssRules.length > 0) {
      const parts: string[] = [];
      for (const rule of sheet.cssRules) parts.push(rule.cssText);
      text = parts.join("\n");
    }
  }
  return escapeCssRawText(absolutizeCss(ctx, text));
};

interface Built {
  readonly node: DomElement;
  /** Where the built node's children come from/go to; undefined = leaf (style, textarea, canvas). */
  readonly fill?: { readonly from: DomNode; readonly into: DomParent };
}

const buildElement = (ctx: BuildCtx, src: DomElement): Built | undefined => {
  const tag = src.tagName.toLowerCase();
  if (DROP_TAGS.has(tag)) return undefined;
  if (tag === "meta" && metaBad(src)) return undefined;
  if (tag === "canvas") return { node: buildCanvas(ctx, src) };

  const out = src.cloneNode(false);
  // Attribute pass over the SOURCE list; the clone starts as a shallow copy, so
  // untouched attrs are already right — only dropped/rewritten ones are edited.
  // Rewritten attrs always get the FINAL absolute url (or `#`) — never an
  // intermediate placeholder that could still trigger a request on the
  // detached clone.
  const lazySrc = tag === "img" ? stringProp(src, "currentSrc") : undefined;
  const lazyImg =
    lazySrc !== undefined &&
    lazySrc !== "" &&
    lazySrc !== absolutize(src.getAttribute("src") ?? "", ctx.baseUrl);
  for (const attr of src.attributes) {
    const key = attr.name.toLowerCase();
    if (key.startsWith("on")) {
      out.removeAttribute(attr.name);
      continue;
    }
    if (key === "srcdoc") {
      out.removeAttribute(attr.name);
      continue;
    }
    if (key === "data-hr-canvas") {
      // Page-supplied ids must never alias a real canvas snapshot.
      out.removeAttribute(attr.name);
      continue;
    }
    if (lazyImg && (key === "srcset" || key === "sizes" || key === "loading")) {
      out.removeAttribute(attr.name);
      continue;
    }
    if (key === "style") {
      if (tokenizeCssUrls(attr.value, 1).length > 0) {
        out.setAttribute(attr.name, absolutizeCss(ctx, attr.value));
      }
      continue;
    }
    if (key === "srcset") {
      out.setAttribute(attr.name, rewriteSrcset(ctx, attr.value));
      continue;
    }
    if (URL_ATTRS.has(key)) {
      // lazyImg guarantees lazySrc is a non-empty string here.
      const raw = lazyImg && key === "src" ? lazySrc : attr.value;
      out.setAttribute(attr.name, urlAttr(raw, ctx.baseUrl));
      continue;
    }
    // Plain attribute: the clone already carries it verbatim.
  }
  writeFormState(src, out, tag);
  const target = tag === "a" ? (src.getAttribute("target") ?? "") : "";
  if (target !== "" && target !== "_self") {
    out.setAttribute("rel", "noopener noreferrer");
  }
  if (tag === "style") {
    out.textContent = styleText(ctx, src);
    return { node: out };
  }
  if (tag === "textarea") {
    const value = propOf(src, "value");
    out.textContent = typeof value === "string" ? value : (src.textContent ?? "");
    return { node: out };
  }
  if (tag === "template") {
    const from = propOf(src, "content") as DomNode | null;
    const into = propOf(out, "content") as DomParent | null;
    if (from !== null && into !== null) return { node: out, fill: { from, into } };
  }
  return { node: out, fill: { from: src, into: out } };
};

interface Fill {
  readonly from: DomNode;
  readonly into: DomParent;
}

const childList = (node: DomNode): DomNode[] => {
  const out: DomNode[] = [];
  for (const child of node.childNodes) out.push(child);
  return out;
};

const doctypeText = (doc: DomDocument): string => {
  const dt = doc.doctype;
  if (dt === null) return "<!doctype html>";
  if (dt.publicId !== "") return `<!doctype ${dt.name} PUBLIC "${dt.publicId}" "${dt.systemId}">`;
  if (dt.systemId !== "") return `<!doctype ${dt.name} SYSTEM "${dt.systemId}">`;
  return `<!doctype ${dt.name}>`;
};

const isTag = (node: DomNode, tag: string): boolean =>
  isDomElement(node) && node.tagName.toLowerCase() === tag;

const ensureHead = (ctx: BuildCtx, html: DomElement): DomElement => {
  for (const child of html.childNodes) {
    if (isTag(child, "head")) return child as DomElement;
  }
  const head = ctx.doc.createElement("head");
  html.insertBefore(head, html.childNodes[0] ?? null);
  return head;
};

const ensureCharset = (ctx: BuildCtx, head: DomElement): void => {
  for (const child of head.childNodes) {
    if (isTag(child, "meta") && (child as DomElement).getAttribute("charset") !== null) {
      (child as DomElement).setAttribute("charset", "utf-8");
      /* v8 ignore next -- a found charset meta proves head has at least one child */
      head.insertBefore(child, head.childNodes[0] ?? null);
      return;
    }
  }
  const meta = ctx.doc.createElement("meta");
  meta.setAttribute("charset", "utf-8");
  head.insertBefore(meta, head.childNodes[0] ?? null);
};

const appendAdoptedSheets = (ctx: BuildCtx, head: DomElement): void => {
  for (const sheet of ctx.doc.adoptedStyleSheets ?? []) {
    if (sheet.cssRules.length === 0) continue;
    const style = ctx.doc.createElement("style");
    style.setAttribute("data-hr-adopted", "");
    const parts: string[] = [];
    for (const rule of sheet.cssRules) parts.push(rule.cssText);
    style.textContent = escapeCssRawText(absolutizeCss(ctx, parts.join("\n")));
    head.appendChild(style);
  }
};

/**
 * Serialize the live document: the rewritten html (every url absolute or `#`,
 * every dangerous construct removed) plus the canvas snapshots keyed by their
 * `data-hr-canvas` ids. One pass, no retries — there is nothing left for
 * hostile content to collide with.
 */
export const serializePage = (doc: DomDocument): SerializeResult => {
  const ctx: BuildCtx = {
    doc,
    baseUrl: doc.baseURI,
    canvases: new Map(),
    canvasSeq: 0,
    skipped: 0,
  };
  const srcHtml = doc.documentElement;
  const built = buildElement(ctx, srcHtml);
  const htmlOut = built === undefined ? doc.createElement("html") : built.node;
  const queue: Fill[] = [
    { from: built?.fill?.from ?? srcHtml, into: built?.fill?.into ?? htmlOut },
  ];
  // The array iterator re-reads length each step, so shadow/template fills
  // pushed mid-traversal are visited in order — no shift needed.
  for (const fill of queue) {
    const shadow = isDomElement(fill.from) ? fill.from.shadowRoot : null;
    if (shadow !== null && isDomElement(fill.into)) {
      const template = doc.createElement("template");
      template.setAttribute("shadowrootmode", "open");
      const intoContent = propOf(template, "content") as DomParent | null;
      fill.into.insertBefore(template, fill.into.childNodes[0] ?? null);
      /* v8 ignore next -- a real <template> always has a content fragment; the element itself is the defensive fallback */
      queue.push({ from: shadow, into: intoContent ?? template });
    }
    for (const child of childList(fill.from)) {
      if (child.nodeType === TEXT_NODE || child.nodeType === CDATA_NODE) {
        fill.into.appendChild(doc.createTextNode(child.nodeValue ?? ""));
        continue;
      }
      if (child.nodeType !== ELEMENT_NODE) continue;
      const builtChild = buildElement(ctx, child as DomElement);
      if (builtChild === undefined) continue;
      fill.into.appendChild(builtChild.node);
      if (builtChild.fill !== undefined) {
        queue.push({ from: builtChild.fill.from, into: builtChild.fill.into });
      }
    }
  }
  const head = ensureHead(ctx, htmlOut);
  ensureCharset(ctx, head);
  appendAdoptedSheets(ctx, head);
  const html = `${doctypeText(doc)}\n${htmlOut.outerHTML}`;
  return { html, title: doc.title, url: doc.URL, canvases: ctx.canvases, skipped: ctx.skipped };
};
