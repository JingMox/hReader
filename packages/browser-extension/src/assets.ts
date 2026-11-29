// This layer: the worker-side resource pipeline. It parses the serializer's
// html with parse5, collects every fetchable slot ON THE TREE — url-bearing
// attributes, srcset candidates, stylesheet links, `<style>` bodies, `style`
// attributes and `data-hr-canvas` snapshots — then fetches through the same
// pipeline as before (the credential decision is made HERE: same-origin
// fetches always carry credentials, cross-origin fetches carry them only
// after the user granted `<all_urls>` on save). Rewrites assign to parse5
// attribute/text objects — the parse5 serializer escapes — so a hostile value
// can never become markup and can never corrupt another slot: there is no
// string splicing anywhere. Failure policy is uniform: the slot keeps the
// last-resolvable url and the url is counted skipped.

import { parse as parse5, serialize as serialize5 } from "parse5";
import type { DefaultTreeAdapterTypes, Token } from "parse5";

import { rewriteCssUrls, tokenizeCssUrls } from "./css";
import { LIMITS } from "./limits";
import { dataUrlIsImage, dataUrlMime, normalizedScheme, tokenizeSrcset } from "./serialize";

export interface ResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { readonly get: (name: string) => string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type FetchLike = (
  url: string,
  init: {
    readonly credentials: "include" | "omit";
    readonly redirect: "follow";
    readonly signal: AbortSignal;
  },
) => Promise<ResponseLike>;

export interface TimerLike {
  readonly set: (fn: () => void, ms: number) => unknown;
  readonly clear: (handle: unknown) => void;
}

export interface CryptoLike {
  digest(algo: string, bytes: Uint8Array): Promise<ArrayBuffer>;
}

export interface PipelineDeps {
  readonly fetch: FetchLike;
  readonly timer?: TimerLike;
  readonly crypto?: CryptoLike;
  readonly limits?: {
    readonly totalBytes?: number;
    readonly assets?: number;
    readonly perAssetBytes?: number;
    readonly inlineDataMaxBytes?: number;
    readonly cssUrlsPerSheet?: number;
    readonly importDepth?: number;
    readonly assetTimeoutMs?: number;
  };
  /** Can the worker fetch cross-origin urls with credentials? (chrome.permissions <all_urls>) */
  readonly canFetchAll?: boolean;
}

export interface LandedAsset {
  /** POSIX-relative path under `assets/` — `<sha256[0:16]>.<ext>`. */
  readonly path: string;
  readonly mime: string;
  readonly bytes: Uint8Array;
}

export type SkipReason = "denied" | "fetch_failed" | "too_large" | "limit" | "sniffed" | "invalid";

export interface SkippedAsset {
  readonly url: string;
  readonly reason: SkipReason;
}

export interface PipelineResult {
  /** The rewritten html: `assets/<name>` where fetched, the original url where not. */
  readonly html: string;
  readonly assets: readonly LandedAsset[];
  readonly skipped: readonly SkippedAsset[];
}

interface Limits {
  readonly totalBytes: number;
  readonly assets: number;
  readonly perAssetBytes: number;
  readonly inlineDataMaxBytes: number;
  readonly cssUrlsPerSheet: number;
  readonly importDepth: number;
  readonly assetTimeoutMs: number;
}

const limitsOf = (deps: PipelineDeps): Limits => ({
  totalBytes: deps.limits?.totalBytes ?? LIMITS.totalBytes,
  assets: deps.limits?.assets ?? LIMITS.assets,
  perAssetBytes: deps.limits?.perAssetBytes ?? LIMITS.perAssetBytes,
  inlineDataMaxBytes: deps.limits?.inlineDataMaxBytes ?? LIMITS.inlineDataMaxBytes,
  cssUrlsPerSheet: deps.limits?.cssUrlsPerSheet ?? LIMITS.cssUrlsPerSheet,
  importDepth: deps.limits?.importDepth ?? LIMITS.importDepth,
  assetTimeoutMs: deps.limits?.assetTimeoutMs ?? LIMITS.assetTimeoutMs,
});

const utf8 = new TextEncoder();
const utf8Decode = new TextDecoder();

export const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
};

const HEX = "0123456789abcdef";

const bytesToHex = (bytes: Uint8Array): string => {
  let out = "";
  for (const b of bytes) out += HEX.charAt(b >> 4) + HEX.charAt(b & 15);
  return out;
};

/** subtle.crypto in the worker; tests inject a deterministic stand-in through deps.crypto. */
const sha256Hex = async (deps: PipelineDeps, bytes: Uint8Array): Promise<string> => {
  const subtle =
    deps.crypto ??
    (Reflect.get(globalThis, "crypto") as { readonly subtle?: CryptoLike } | undefined)?.subtle;
  if (subtle === undefined) {
    return `${bytesToHex(bytes.slice(0, 8))}${bytes.length.toString(16).padStart(16, "0")}`;
  }
  const digest = await subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
};

/** data:[<mediatype>][;base64],<data> — percent bytes preserved exactly, not round-tripped through utf-8. */
export const decodeDataUrl = (
  url: string,
): { readonly mime: string; readonly bytes: Uint8Array } | undefined => {
  if (!url.startsWith("data:")) return undefined;
  const comma = url.indexOf(",");
  if (comma === -1) return undefined;
  const meta = url.slice(5, comma);
  const data = url.slice(comma + 1);
  const mime = meta.replace(/;.*$/su, "").toLowerCase();
  if (meta.toLowerCase().endsWith(";base64")) {
    try {
      const binary = atob(data.replaceAll(/\s/gu, ""));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return { mime, bytes };
    } catch {
      return undefined;
    }
  }
  const bytes: number[] = [];
  for (let i = 0; i < data.length; i += 1) {
    const ch = data.charAt(i);
    if (ch === "%" && i + 2 < data.length) {
      const hex = data.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    for (const b of utf8.encode(ch)) bytes.push(b);
  }
  return { mime, bytes: new Uint8Array(bytes) };
};

const MIME_EXT: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/bmp": "bmp",
  "text/css": "css",
  "font/woff": "woff",
  "font/woff2": "woff2",
  "font/ttf": "ttf",
  "font/otf": "otf",
  "application/font-woff": "woff",
  "application/x-font-woff": "woff",
  "application/font-woff2": "woff2",
  "application/x-font-woff2": "woff2",
  "application/x-font-ttf": "ttf",
  "application/x-font-otf": "otf",
};

const starts = (bytes: Uint8Array, sig: readonly number[]): boolean =>
  sig.every((b, i) => bytes[i] === b);

const asciiAt = (bytes: Uint8Array, offset: number, text: string): boolean => {
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
};

/**
 * Byte-sniff a response: magic numbers first, then a text probe. Returns the
 * winning extension, `"markup"` when the payload smells like an html/xml
 * document (never landed as image/css — a page-shaped blob must not sit in
 * assets/ pretending to be a resource), or undefined (lands as `.bin`).
 */
const sniffExt = (bytes: Uint8Array): string | undefined => {
  if (starts(bytes, [0x89, 0x50, 0x4e, 0x47])) return "png";
  if (starts(bytes, [0xff, 0xd8, 0xff])) return "jpg";
  if (asciiAt(bytes, 0, "GIF8")) return "gif";
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP")) return "webp";
  if (asciiAt(bytes, 4, "ftypavif") || asciiAt(bytes, 4, "ftypavis")) return "avif";
  if (starts(bytes, [0x00, 0x00, 0x01, 0x00])) return "ico";
  if (asciiAt(bytes, 0, "BM")) return "bmp";
  if (asciiAt(bytes, 0, "wOFF")) return "woff";
  if (asciiAt(bytes, 0, "wOF2")) return "woff2";
  if (starts(bytes, [0x00, 0x01, 0x00, 0x00])) return "ttf";
  if (asciiAt(bytes, 0, "OTTO")) return "otf";
  const head = utf8Decode.decode(bytes.slice(0, 512)).trimStart();
  if (/^<svg[\s>]/iu.test(head)) return "svg";
  if (head.startsWith("<?xml") && head.includes("<svg")) return "svg";
  if (head.startsWith("<") || head.startsWith("﻿<")) return "markup";
  return undefined;
};

const schemeOf = (url: string): string => {
  const colon = url.indexOf(":");
  if (colon === -1) return "";
  return url.slice(0, colon + 1).toLowerCase();
};

const DANGEROUS: ReadonlySet<string> = new Set(["javascript:", "vbscript:", "file:"]);

const isHttp = (url: string): boolean => {
  const s = schemeOf(url);
  return s === "http:" || s === "https:";
};

/**
 * Every scheme-decision runs on the flattened view the URL parser and the
 * audit share — a whitespace- or control-padded `javascript:` is the same
 * scheme, never an escape hatch.
 */
const dangerousScheme = (url: string): boolean => DANGEROUS.has(normalizedScheme(url));

/**
 * `data:` inside css `url()`: fonts and images stay (a `@font-face` would lose
 * its glyphs otherwise); everything else is a document — `url("#")`. This is
 * the css twin of the serializer's image-only attribute rule.
 */
const dataUrlIsCssAsset = (url: string): boolean => {
  const mime = dataUrlMime(url);
  return (
    mime.startsWith("image/") ||
    mime.startsWith("font/") ||
    mime.startsWith("application/font-") ||
    mime.startsWith("application/x-font-") ||
    mime === "application/vnd.ms-fontobject"
  );
};

interface Ctx {
  readonly deps: PipelineDeps;
  readonly limits: Limits;
  readonly canFetchAll: boolean;
  readonly pageOrigin: string;
  /** `data-hr-canvas` id -> PNG data url, from the serializer — a Map so an attribute value can never name a prototype key. */
  readonly canvases: ReadonlyMap<string, string>;
  readonly assets: LandedAsset[];
  readonly skipped: SkippedAsset[];
  /** url -> landed basename; in-flight dedup via the promise, content dedup via byHash. */
  readonly byUrl: Map<string, Promise<string | undefined>>;
  readonly byHash: Map<string, string>;
  fetchedBytes: number;
  readonly cssVisited: Set<string>;
  srcsetSeen: number;
}

const originOf = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
};

const fetchWithTimeout = async (
  ctx: Ctx,
  url: string,
  credentials: "include" | "omit",
): Promise<ResponseLike | undefined> => {
  const timer = ctx.deps.timer ?? {
    set: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clear: (h: unknown) => {
      clearTimeout(h as Parameters<typeof clearTimeout>[0]);
    },
  };
  const controller = new AbortController();
  const handle = timer.set(() => {
    controller.abort();
  }, ctx.limits.assetTimeoutMs);
  const res = await Promise.resolve()
    .then(() =>
      ctx.deps.fetch(url, {
        credentials,
        redirect: "follow",
        signal: controller.signal,
      }),
    )
    .catch(() => undefined);
  timer.clear(handle);
  return res;
};

interface Fetched {
  readonly bytes: Uint8Array;
  readonly mime: string;
}

/** Fetch — only ever reached when same-origin or <all_urls> was granted — with the per-asset timeout. */
const fetchBytes = async (ctx: Ctx, url: string): Promise<Fetched | SkippedAsset> => {
  const sameOrigin = originOf(url) === ctx.pageOrigin;
  if (!sameOrigin && !ctx.canFetchAll) {
    return { url, reason: "denied" };
  }
  // Cookies only ride along on the page's own origin — a granted <all_urls>
  // fetch still goes credential-less toward third parties.
  const res = await fetchWithTimeout(ctx, url, sameOrigin ? "include" : "omit");
  if (!res?.ok) return { url, reason: "fetch_failed" };
  const mime = (res.headers.get("content-type") ?? "").replace(/;.*$/su, "").trim().toLowerCase();
  return { bytes: new Uint8Array(await res.arrayBuffer()), mime };
};

const mimeFor = (ext: string): string =>
  Object.entries(MIME_EXT).find(([, e]) => e === ext)?.[0] ?? "application/octet-stream";

type StoreRefusal = "too_large" | "limit" | "sniffed";

/** A tagged result: the refusal reason can never be mistaken for a landed name. */
type StoreResult =
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly reason: StoreRefusal };

/**
 * Store bytes as an asset: size cap, markup sniff, content-hash dedup, then the
 * total caps. Returns the landed basename, or the reason it was refused.
 */
const store = async (
  ctx: Ctx,
  bytes: Uint8Array,
  mime: string,
  forceExt?: string,
): Promise<StoreResult> => {
  if (bytes.length > ctx.limits.perAssetBytes) return { ok: false, reason: "too_large" };
  const sniffed = sniffExt(bytes);
  if (sniffed === "markup") return { ok: false, reason: "sniffed" };
  const ext = forceExt ?? sniffed ?? MIME_EXT[mime] ?? "bin";
  const hash = await sha256Hex(ctx.deps, bytes);
  const existing = ctx.byHash.get(hash);
  if (existing !== undefined) return { ok: true, name: existing };
  const name = `${hash.slice(0, 16)}.${ext}`;
  if (ctx.assets.length >= ctx.limits.assets) return { ok: false, reason: "limit" };
  if (ctx.fetchedBytes + bytes.length > ctx.limits.totalBytes) {
    return { ok: false, reason: "limit" };
  }
  ctx.fetchedBytes += bytes.length;
  ctx.byHash.set(hash, name);
  ctx.assets.push({ path: name, mime: mime === "" ? mimeFor(ext) : mime, bytes });
  return { ok: true, name };
};

/**
 * url -> `assets/` basename promise; the byUrl map gives in-flight dedup for
 * repeated urls, and a settled `undefined` means "keep the original text".
 */
const assetNameFor = (ctx: Ctx, url: string): Promise<string | undefined> => {
  const inFlight = ctx.byUrl.get(url);
  if (inFlight !== undefined) return inFlight;
  const promise = (async (): Promise<string | undefined> => {
    const scheme = schemeOf(url);
    if (scheme === "data:") {
      const decoded = decodeDataUrl(url);
      if (decoded === undefined) {
        ctx.skipped.push({ url, reason: "invalid" });
        return undefined;
      }
      if (decoded.bytes.length <= ctx.limits.inlineDataMaxBytes) return undefined;
      const landed = await store(ctx, decoded.bytes, decoded.mime);
      return landed.ok ? landed.name : undefined;
    }
    if (!isHttp(url)) return undefined;
    const fetched = await fetchBytes(ctx, url);
    if ("reason" in fetched) {
      ctx.skipped.push(fetched);
      return undefined;
    }
    const landed = await store(ctx, fetched.bytes, fetched.mime);
    if (!landed.ok) {
      ctx.skipped.push({ url, reason: landed.reason });
      return undefined;
    }
    return landed.name;
  })();
  ctx.byUrl.set(url, promise);
  return promise;
};

/**
 * Rewrite a stylesheet's url()/@import tokens. urls landing inside `assets/`
 * carry bare basenames (they resolve against the sheet's own directory);
 * inline css carries `assets/` prefixes (they resolve against the document).
 * Depth counts fetched sheets; the visited set kills @import cycles.
 */
const processCssText = async (
  ctx: Ctx,
  text: string,
  baseUrl: string,
  depth: number,
  prefix: string,
): Promise<string> => {
  const tokens = tokenizeCssUrls(text, ctx.limits.cssUrlsPerSheet);
  const replacements = new Map<string, string | undefined>();
  for (const token of tokens) {
    const key = `${token.kind} ${token.url}`;
    if (replacements.has(key)) continue;
    replacements.set(
      key,
      token.kind === "url"
        ? await replaceCssUrl(ctx, token.url, baseUrl, prefix)
        : await replaceImport(ctx, token.url, baseUrl, depth, prefix),
    );
  }
  return rewriteCssUrls(
    text,
    (url, kind) => replacements.get(`${kind} ${url}`),
    ctx.limits.cssUrlsPerSheet,
  ).text;
};

const resolveUrl = (raw: string, base: string): string | undefined => {
  try {
    return new URL(raw, base).href;
  } catch {
    return undefined;
  }
};

const replaceCssUrl = async (
  ctx: Ctx,
  raw: string,
  base: string,
  prefix: string,
): Promise<string | undefined> => {
  // Fragment-only and empty references stay as written — resolved against the
  // base they name the page or the sheet itself, never a fetchable resource.
  const ref = raw.trim();
  if (ref === "" || ref.startsWith("#")) return undefined;
  const scheme = normalizedScheme(raw);
  if (DANGEROUS.has(scheme)) return "#";
  if (scheme === "data:") {
    // Fonts are css-embeddable assets like images; documents are not.
    if (!dataUrlIsCssAsset(raw)) return "#";
    const name = await assetNameFor(ctx, raw);
    return name === undefined ? undefined : `${prefix}${name}`;
  }
  if (scheme === "blob:") return undefined;
  const absolute = resolveUrl(raw, base);
  if (absolute === undefined || !isHttp(absolute)) return undefined;
  const name = await assetNameFor(ctx, absolute);
  return name === undefined ? undefined : `${prefix}${name}`;
};

const replaceImport = async (
  ctx: Ctx,
  raw: string,
  base: string,
  depth: number,
  prefix: string,
): Promise<string | undefined> => {
  // Same scheme hygiene as url(): dangerous schemes collapse, and a data:
  // stylesheet — unrewritable live css — must never survive to the output.
  // A fragment-only or empty import is not a resource at all — keep it verbatim.
  const ref = raw.trim();
  if (ref === "" || ref.startsWith("#")) return undefined;
  const scheme = normalizedScheme(raw);
  if (DANGEROUS.has(scheme) || scheme === "data:") return "#";
  const absolute = resolveUrl(raw, base);
  if (absolute === undefined || !isHttp(absolute)) return undefined;
  if (depth + 1 > ctx.limits.importDepth) return undefined;
  if (ctx.cssVisited.has(absolute)) return undefined;
  ctx.cssVisited.add(absolute);
  const sheet = await fetchStylesheet(ctx, absolute, depth + 1);
  if ("reason" in sheet) {
    ctx.skipped.push(sheet);
    return undefined;
  }
  // The emitted url resolves against the sheet's own directory — page-level
  // css (prefix `assets/`) names it `assets/<name>`, sheet-internal imports
  // (prefix "") stay bare.
  return `${prefix}${sheet.name}`;
};

/**
 * Fetch a stylesheet, rewrite its own urls recursively, then land it as a
 * `.css` asset. `@import` urls resolve against the SHEET's url, not the page's.
 */
const fetchStylesheet = async (
  ctx: Ctx,
  url: string,
  depth: number,
): Promise<{ readonly name: string } | SkippedAsset> => {
  if (!isHttp(url)) return { url, reason: "invalid" };
  const fetched = await fetchBytes(ctx, url);
  if ("reason" in fetched) return fetched;
  const sniffed = sniffExt(fetched.bytes);
  if (sniffed === "markup") return { url, reason: "sniffed" };
  const text = utf8Decode.decode(fetched.bytes);
  const rewritten = await processCssText(ctx, text, url, depth, "");
  const landed = await store(ctx, utf8.encode(rewritten), "text/css", "css");
  if (!landed.ok) return { url, reason: landed.reason };
  return { name: landed.name };
};

// ---- the tree rewrite ----

type P5Node = DefaultTreeAdapterTypes.Node;
type P5Element = DefaultTreeAdapterTypes.Element;
type P5Attr = Token.Attribute;

/**
 * SMIL animation elements can smuggle `javascript:` urls through `to`/`from`/
 * `by`/`values` — urls the audit's attribute list cannot see — so the elements
 * go entirely, in the serializer AND again here as defense against crafted
 * input html.
 */
const SMIL_TAGS: ReadonlySet<string> = new Set([
  "animate",
  "set",
  "animatemotion",
  "animatetransform",
  "discard",
]);

const detach = (node: P5Element): void => {
  const parent = node.parentNode;
  /* v8 ignore next -- walk only reaches in-tree elements, which have parents */
  if (parent === null) return;
  const index = parent.childNodes.indexOf(node);
  if (index !== -1) parent.childNodes.splice(index, 1);
};

const attrOf = (el: P5Element, name: string): P5Attr | undefined =>
  el.attrs.find((a) => a.name === name);

const removeAttr = (el: P5Element, attr: P5Attr): void => {
  const index = el.attrs.indexOf(attr);
  if (index !== -1) el.attrs.splice(index, 1);
};

const relTokens = (el: P5Element): readonly string[] =>
  (attrOf(el, "rel")?.value ?? "")
    .toLowerCase()
    .split(/\s+/u)
    .filter((t) => t !== "");

const isIconLink = (tokens: readonly string[]): boolean =>
  tokens.some((t) => t === "icon" || t.endsWith("-icon"));

const imageTypeIsImage = (el: P5Element): boolean =>
  (attrOf(el, "type")?.value ?? "").toLowerCase() === "image";

/**
 * A `data-hr-canvas` id is only ever generated by the serializer — the attr is
 * resolved here and always removed, so it can never leak into the output. The
 * value is still untrusted: an id absent from the Map drops the attr, adds no
 * src, and counts the slot skipped.
 */
interface CanvasSlot {
  readonly kind: "canvas";
  readonly el: P5Element;
  readonly attr: P5Attr;
  readonly id: string;
}

interface AttrSlot {
  readonly kind: "url" | "stylesheet";
  readonly attr: P5Attr;
}

type WorkItem =
  | AttrSlot
  | CanvasSlot
  | { readonly kind: "srcset"; readonly attr: P5Attr }
  | { readonly kind: "style-attr"; readonly attr: P5Attr }
  | { readonly kind: "style-text"; readonly el: P5Element };

/** Should this url attribute be fetched — tag- and attribute-aware. */
const fetchableAttr = (
  tag: string,
  parentTag: string,
  name: string,
  el: P5Element,
): "url" | "stylesheet" | undefined => {
  if (name === "src") {
    if (tag === "img" || tag === "image" || (tag === "input" && imageTypeIsImage(el))) {
      return "url";
    }
    return tag === "source" && parentTag === "picture" ? "url" : undefined;
  }
  if (name === "poster") return tag === "video" ? "url" : undefined;
  if (name === "href" || name === "xlink:href") {
    if (tag === "image" || tag === "use" || tag === "feimage") return "url";
    if (tag === "link" && name === "href") {
      const tokens = relTokens(el);
      if (tokens.includes("stylesheet")) return "stylesheet";
      if (isIconLink(tokens)) return "url";
    }
  }
  return undefined;
};

/**
 * Walk the parsed tree (iterative — corpus docs nest thousands deep, and
 * `<template>` contents live in `content`, not `childNodes`), collecting every
 * fetchable/rewritable slot in document order. SMIL elements are detached
 * where found — defense in depth under the serializer's own drop.
 */
const collectWork = (document: DefaultTreeAdapterTypes.Document): WorkItem[] => {
  const items: WorkItem[] = [];
  const stack: { readonly node: P5Node; readonly parentTag: string }[] = [
    { node: document, parentTag: "" },
  ];
  for (;;) {
    const frame = stack.pop();
    if (frame === undefined) break;
    const { node, parentTag } = frame;
    if ("tagName" in node) {
      const tag = node.tagName.toLowerCase();
      if (SMIL_TAGS.has(tag)) {
        detach(node);
        continue;
      }
      for (const attr of node.attrs) {
        if (attr.name === "style") {
          items.push({ kind: "style-attr", attr });
          continue;
        }
        if (attr.name === "data-hr-canvas") {
          items.push({ kind: "canvas", el: node, attr, id: attr.value });
          continue;
        }
        if (attr.name === "srcset") {
          if (tag === "img" || (tag === "source" && parentTag === "picture")) {
            items.push({ kind: "srcset", attr });
          }
          continue;
        }
        const fetchable = fetchableAttr(tag, parentTag, attr.name, node);
        if (fetchable !== undefined) items.push({ kind: fetchable, attr });
      }
      if (tag === "style") items.push({ kind: "style-text", el: node });
      const kids = "content" in node ? node.content.childNodes : node.childNodes;
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        stack.push({ node: kids[i] as P5Node, parentTag: tag });
      }
      continue;
    }
    if ("childNodes" in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node.childNodes[i] as P5Node, parentTag });
      }
    }
  }
  return items;
};

/** The fetchable attr rules on `data:` urls: image content only, else the inert `#`. */
const attrUrlIsFetchable = (url: string): boolean =>
  normalizedScheme(url) !== "data:" || dataUrlIsImage(url);

/**
 * Rebuild a srcset attribute: each candidate url is replaced in place by its
 * landed name (or `#` when dangerous), descriptors and separators untouched.
 * The candidate budget is global across the document, matching the old
 * serializer-side bound.
 */
const rewriteSrcsetAttr = async (ctx: Ctx, attr: P5Attr): Promise<void> => {
  const candidates = tokenizeSrcset(attr.value);
  let out = "";
  let cursor = 0;
  for (const cand of candidates) {
    out += attr.value.slice(cursor, cand.start);
    ctx.srcsetSeen += 1;
    if (ctx.srcsetSeen <= LIMITS.srcsetCandidates && attrUrlIsFetchable(cand.url)) {
      if (dangerousScheme(cand.url)) {
        out += "#";
      } else {
        const name = await assetNameFor(ctx, cand.url);
        out += name === undefined ? cand.url : `assets/${name}`;
      }
    } else {
      out += cand.url;
    }
    cursor = cand.end;
  }
  out += attr.value.slice(cursor);
  attr.value = out;
};

const styleTextOf = (el: P5Element): string =>
  el.childNodes.map((c) => ("value" in c ? c.value : "")).join("");

/**
 * `<style>` raw text: `</` must never survive — `<\/` is the CSS escape that
 * decodes back to `/`. parse5 emits raw-text children unescaped, so this
 * replacement is the whole raw-text safety story (url tokens are additionally
 * re-emitted in quoted, `<`-escaped form by the css rewriter).
 */
const escapeCssRawText = (text: string): string => text.replace(/<\//gi, "<\\/");

const processItem = async (ctx: Ctx, item: WorkItem, pageUrl: string): Promise<void> => {
  if (item.kind === "style-attr") {
    item.attr.value = await processCssText(ctx, item.attr.value, pageUrl, 0, "assets/");
    return;
  }
  if (item.kind === "style-text") {
    const text = styleTextOf(item.el);
    const rewritten = escapeCssRawText(await processCssText(ctx, text, pageUrl, 0, "assets/"));
    // Replace the children with a single text node carrying the rewritten css.
    const textNode: DefaultTreeAdapterTypes.TextNode = {
      nodeName: "#text",
      value: rewritten,
      parentNode: item.el,
    };
    item.el.childNodes = [textNode];
    return;
  }
  if (item.kind === "canvas") {
    removeAttr(item.el, item.attr);
    const dataUrl = ctx.canvases.get(item.id);
    if (dataUrl === undefined) {
      // The attribute value is untrusted input — an id with no snapshot behind
      // it drops the slot entirely and is counted, never resolved through a
      // prototype chain.
      ctx.skipped.push({ url: `data-hr-canvas:${item.id}`, reason: "invalid" });
      return;
    }
    const decoded = decodeDataUrl(dataUrl);
    const landed =
      decoded === undefined ? undefined : await store(ctx, decoded.bytes, decoded.mime);
    // Anything the store refuses stays inline — a canvas png is inert in src.
    item.el.attrs.push({
      name: "src",
      value: landed?.ok === true ? `assets/${landed.name}` : dataUrl,
    });
    return;
  }
  if (item.kind === "srcset") {
    await rewriteSrcsetAttr(ctx, item.attr);
    return;
  }
  if (item.kind === "stylesheet") {
    const url = item.attr.value;
    if (url === "" || url.startsWith("#")) return;
    if (dangerousScheme(url)) {
      item.attr.value = "#";
      return;
    }
    // The slot's own url seeds the visited set — a sheet importing itself stays verbatim.
    ctx.cssVisited.add(url);
    const sheet = await fetchStylesheet(ctx, url, 0);
    if ("reason" in sheet) {
      ctx.skipped.push(sheet);
      return;
    }
    item.attr.value = `assets/${sheet.name}`;
    return;
  }
  // kind === "url"
  const url = item.attr.value;
  if (url === "" || url.startsWith("#")) return;
  if (dangerousScheme(url) || !attrUrlIsFetchable(url)) {
    item.attr.value = "#";
    return;
  }
  const name = await assetNameFor(ctx, url);
  if (name !== undefined) item.attr.value = `assets/${name}`;
};

/**
 * Rewrite the serialized html's resource slots on the parsed tree: url slots
 * fetch (or stay), stylesheet links fetch+rewrite, srcset candidates rewrite
 * in place, inline css rewrites in place, canvas ids resolve to assets.
 * Sequential by design — dedup maps make slot order the fetch order and the
 * result deterministic.
 */
export const processResources = async (
  input: {
    readonly html: string;
    /** `data-hr-canvas` id -> canvas PNG data url, from the serializer — a Map, never a plain object an attribute value could poison. */
    readonly canvases?: ReadonlyMap<string, string>;
    readonly pageUrl: string;
  },
  deps: PipelineDeps,
): Promise<PipelineResult> => {
  const ctx: Ctx = {
    deps,
    limits: limitsOf(deps),
    canFetchAll: deps.canFetchAll ?? false,
    pageOrigin: originOf(input.pageUrl),
    canvases: input.canvases ?? new Map(),
    assets: [],
    skipped: [],
    byUrl: new Map(),
    byHash: new Map(),
    fetchedBytes: 0,
    cssVisited: new Set(),
    srcsetSeen: 0,
  };
  // Same options as the sanitize layer's parse — scripting on, no locations.
  const document = parse5(input.html, { scriptingEnabled: true });
  for (const item of collectWork(document)) {
    await processItem(ctx, item, input.pageUrl);
  }
  return { html: serialize5(document), assets: ctx.assets, skipped: ctx.skipped };
};
