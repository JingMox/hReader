// This layer: the judgments that cut untrusted HTML down to safe semantic content (wholesale-dropped elements,
// stripped attributes, pseudo-protocol and external-link accounting), plus probing "does the document have
// an executable surface"; the `print` (print output) and `import` (foreign-document onboarding) presets share
// the same judgments and the same two rule tables; this module does not mutate the tree, parse, or serialize.

import type { HtmlAttribute, HtmlElementNode, HtmlNode } from "./constants";
import { decodeCssEscapes, scrubCss } from "../css/scrub";
import { drainStack } from "./stack";

/**
 * `print`: print-output sanitization; behavior is an existing contract (byte-compatible), relatively lax —
 * the source document is already a hosted document.
 * `import`: sanitization of foreign documents via `hr import`; stricter — a foreign HTML's editing
 * state/hidden surface/SMIL must all be cleaned.
 * `capture`: browser-extension captures — keeps presentation (stylesheets,
 * inline styles, shadow DOM, forms, SVG/MathML, media) while executable content
 * is removed and dangerous URL schemes are neutralized to `#`.
 */
export type SanitizePreset = "print" | "import" | "capture";

/**
 * The lowest common denominator of executable/external-resource containers: the `forbidden_content`
 * (ops/patch-node) reject list and the wholesale-drop lists of the two presets below share this base table,
 * so two lists don't drift as each evolves.
 */
export const FORBIDDEN_CONTAINER_TAGS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "link",
  "base",
]);

/**
 * URL scheme prefixes that "can execute / can swap the document": shares the same value set as
 * `forbidden_content`. `vbscript:` is appended only on the sanitize side — adding it to fragment validation
 * would change the existing reject accounting; don't "fill it in" on the side.
 */
export const DANGEROUS_URL_PREFIXES: readonly string[] = ["javascript:", "data:text/html"];

/** Browsers drop whitespace and control characters before parsing the scheme: `java\tscript:`, `java&#x0A;script:` are equivalent to `javascript:`. */
const URL_IGNORABLE = /[\s\p{Cc}]/gu;

/** Strict normalization (shared by import and `forbidden_content`): strip all whitespace/control characters, then lowercase. */
export const normalizedUrl = (value: string): string =>
  value.replaceAll(URL_IGNORABLE, "").toLowerCase();

/** `on*` always counts as an event attribute; case-insensitive — doesn't rely on the premise "attribute names are already lowercased by the parser". */
export const isEventAttribute = (name: string): boolean => name.toLowerCase().startsWith("on");

/** Non-content, interactive controls, external media: drop the whole node. CSS-hidden nodes still go into print output. */
const PRINT_DROPPED_TAGS: ReadonlySet<string> = new Set([
  ...FORBIDDEN_CONTAINER_TAGS,
  "meta",
  "video",
  "audio",
  "form",
  "button",
  "input",
  "select",
  "textarea",
  // `<noscript>`'s raw-text parsing ambiguity (`</noscript>` inside an attribute value cuts out a live element): only wholesale subtree deletion works.
  "noscript",
  // SVG resource elements are dropped wholesale (`<use href="#sym">` isn't kept either — that would leave the external-resource surface for the theme to gamble on)
  "image",
  "use",
  "feimage",
]);

/**
 * `import` adds three surfaces on top of `print`'s list:
 * - SMIL animation elements (`animate`/`set` etc.): they can rewrite parent-node attributes —
 *   `attributeName="onload"` writes an event handler, `values="…;javascript:…"` writes a dangerous URL;
 *   attribute-level filtering can't cover value lists, so the whole element must go;
 * - `foreignObject`: a second HTML entry point inside SVG; foreign documents have no legitimate reason to keep it;
 * - hidden/lazy content shells, legacy embeds, raw-text elements: `template`'s content doesn't enter the
 *   rendering surface; `xmp`/`noembed`/`noframes`/`plaintext` subtrees are text, not elements, and serialize
 *   verbatim — the script string of `<xmp><script>…</script></xmp>` passes through filtering as-is; only
 *   wholesale deletion works.
 */
const IMPORT_DROPPED_TAGS: ReadonlySet<string> = new Set([
  ...PRINT_DROPPED_TAGS,
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "discard",
  "mpath",
  "foreignobject",
  "template",
  "applet",
  "frame",
  "frameset",
  "noembed",
  "noframes",
  "xmp",
  "plaintext",
]);

/** Interactive-UI class names (measured: these classes have 0 hits on the app side, so the list is defensive, not an existing contract). */
const UI_CLASSES: readonly string[] = ["hr-sidebar", "hr-toc-toggle", "hr-mode-toggle"];

/** Attributes where carrying a scheme equals script execution. */
const SCRIPT_URL_ATTRIBUTES: ReadonlySet<string> = new Set(["href", "src", "xlink:href"]);

/** Prefixes to block on link attributes beyond `scriptUrlPrefixes` (`data:` blocks links only, not resource attributes). */
const LINK_URL_ATTRIBUTES: ReadonlySet<string> = new Set(["href", "xlink:href"]);

const SCRIPT_SCHEMES: readonly string[] = [...DANGEROUS_URL_PREFIXES, "vbscript:"];

/** Resource attributes only allow inline `data:image/…`; relative paths are also dropped (in a single-file artifact they're necessarily broken images). */
const DATA_IMAGE_URL = /^data:image\//iu;

/**
 * `srcset` is judged per candidate, not just by the string head: `data:image/png;base64,AAA 1x,
 * https://cdn/b.png 2x` starts with an inline image, but the second candidate really goes external.
 * Descriptors only cover density/width; non-base64 inline payloads (`;charset=…,<svg…>`) count as external
 * and the whole attribute is dropped — fail-closed, since that shape is a payload surface anyway.
 */
const INLINE_SRCSET_ITEM =
  /^\s*data:image\/[a-z0-9.+-]+(?:;base64)?,[A-Za-z0-9+/=%]*\s*(?:\d+(?:\.\d+)?(?:w|x))?\s*(?:,|$)/iu;

const hasExternalSrcset = (value: string): boolean => {
  let rest = value;
  while (rest.trim() !== "") {
    const match = INLINE_SRCSET_ITEM.exec(rest);
    if (match === null) {
      return true;
    }
    rest = rest.slice(match[0].length);
  }
  return false;
};

/** Whitespace inside quotes and case variants are normalized then blocked: a decoded `url( ' //…' )` is still the same external request. */
const STYLE_EXTERNAL_URL = /url\(\s*['"]?\s*(?:[a-z][a-z0-9+.-]*:)?\/\//iu;

/**
 * Bare-string image functions without `url(`: `image-set("https://…" 1x)` (incl. -webkit-/-moz- prefixes),
 * `image("…")`, `cross-fade("…","…")`, `src("…")` all take quoted URLs per CSS Images syntax.
 * When a print export renders in Chrome this is a real request — an intranet-SSRF and file://-leak hole.
 * Same accounting as the previous rule: quote (with leading whitespace) + optional scheme + `//` to block;
 * relative-path bare strings pass.
 */
const STYLE_EXTERNAL_STRING =
  /(?:image-set|cross-fade|image|src)\s*\([^)]*?['"]\s*(?:[a-z][a-z0-9+.-]*:)?\/\//iu;

/** print's historical accounting: only strips characters ≤0x20. Narrower than strict accounting (NEL/C1 etc. not stripped), but print behavior is a frozen contract. */
const normalizedPrintUrl = (value: string): string => {
  let normalized = "";
  for (const char of value) {
    if (char.charCodeAt(0) > 0x20) {
      normalized += char;
    }
  }
  return normalized.toLowerCase();
};

interface SanitizeRules {
  readonly droppedTags: ReadonlySet<string>;
  /** Attribute names that drop the whole node on hit (UI/editing-state markers, not judged by value). */
  readonly droppedIfAttributes: readonly string[];
  readonly droppedIfClasses: readonly string[];
  /**
   * Lowercase before comparing attribute names: parse5 lowercases attribute names (foreign adjustment only
   * restores a known camelCase list), but import doesn't assume the input tree came from parse5 — `ONLOAD`
   * on a hand-built tree is still an event attribute. print disables it for byte compatibility.
   */
  readonly lowercaseAttributeNames: boolean;
  /** Attribute names stripped on hit (the element is kept). */
  readonly strippedAttributes: ReadonlySet<string>;
  /** Attribute-name prefixes stripped on hit: namespace-level occupation; naming values one by one would miss future additions. */
  readonly strippedAttributePrefixes: readonly string[];
  readonly scriptUrlPrefixes: readonly string[];
  /** Prefixes blocked only on link attributes (import blocks `data:` along with them). */
  readonly blockedLinkPrefixes: readonly string[];
  readonly normalizeUrl: (value: string) => string;
  /** Resource-attribute surface allowing only inline `data:image/`; the two presets currently share the accounting, but accounting belongs to the rule table, not the function. */
  readonly resourceAttributes: readonly string[];
  /** `style` handling: print only drops ones carrying external `url()` (byte-level contract); import drops all. */
  readonly style: "keep-unless-external-url" | "drop";
}

const PRINT_RULES: SanitizeRules = {
  droppedTags: PRINT_DROPPED_TAGS,
  droppedIfAttributes: ["contenteditable", "data-hr-ui"],
  droppedIfClasses: UI_CLASSES,
  lowercaseAttributeNames: false,
  strippedAttributes: new Set<string>(),
  strippedAttributePrefixes: [],
  scriptUrlPrefixes: SCRIPT_SCHEMES,
  blockedLinkPrefixes: [],
  normalizeUrl: normalizedPrintUrl,
  resourceAttributes: ["src", "srcset", "poster"],
  style: "keep-unless-external-url",
};

const IMPORT_RULES: SanitizeRules = {
  droppedTags: IMPORT_DROPPED_TAGS,
  // Foreign documents often hang contenteditable on body/large containers (editor exports): wholesale deletion would take the content along, so degrade to attribute stripping.
  droppedIfAttributes: ["data-hr-ui"],
  droppedIfClasses: UI_CLASSES,
  lowercaseAttributeNames: true,
  strippedAttributes: new Set<string>([
    // Editing/interaction affordances: a hosted document isn't an editor; these attributes are pure residue once imported.
    "contenteditable",
    "autofocus",
    "tabindex",
    "accesskey",
    "draggable",
    "spellcheck",
    // `hidden` content is invisible and isn't semantic content; `ping` is a tracking beacon; `background` is a legacy external-link surface.
    "hidden",
    "ping",
    "background",
  ]),
  // `data-hr-*` is hReader's own namespace: `data-hr-id` in a foreign document collides with injector-assigned IDs.
  strippedAttributePrefixes: ["data-hr-"],
  scriptUrlPrefixes: SCRIPT_SCHEMES,
  // `data:` on a link is a whole document's payload (`data:image` is allowed only on resource attributes — see hasExternalResource).
  blockedLinkPrefixes: ["data:"],
  normalizeUrl: normalizedUrl,
  resourceAttributes: ["src", "srcset", "poster"],
  // In hosted documents inline style is already an `inline_style` warning surface (appearance belongs to the theme); foreign styles often also carry
  // positioning/hiding/external url(), and filtering by parsing CSS declarations one by one isn't worth it — strip all.
  style: "drop",
};

const RULES: Readonly<Record<"print" | "import", SanitizeRules>> = {
  print: PRINT_RULES,
  import: IMPORT_RULES,
};

/* ---------------------------- capture preset ------------------------------
 * The capture preset keeps presentation and does not fit the drop-strip rules
 * table: its URL judgment rewrites values to `#` instead of removing them, so
 * its judgments live in dedicated predicates below rather than a RULES row.
 */

/**
 * Elements the capture preset removes whole: anything that can run code, embed
 * another document, re-frame this one, or rewrite attributes through SMIL
 * animation (`attributeName="onload"`, `values="…;javascript:…"`).
 */
const CAPTURE_DROPPED_TAGS: ReadonlySet<string> = new Set([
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

/** `<link rel>` tokens that count as presentation: stylesheets and icons only. */
const CAPTURE_LINK_RELS: ReadonlySet<string> = new Set([
  "stylesheet",
  "icon",
  "shortcut",
  "apple-touch-icon",
  "mask-icon",
]);

/** `<meta http-equiv>` values that re-frame or re-arm the document — other metas stay. */
const CAPTURE_META_EQUIV_DROPPED: ReadonlySet<string> = new Set([
  "refresh",
  "content-security-policy",
]);

/** Attributes the capture URL rules cover. `srcset`/`ping` are list-shaped and handled per token. */
const CAPTURE_URL_ATTRIBUTES: ReadonlySet<string> = new Set([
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

const CAPTURE_SRCSET_ATTRIBUTES: ReadonlySet<string> = new Set(["srcset", "imagesrcset"]);

/** Navigable slots: any `data:` here is a document payload — always `#`. */
const CAPTURE_NAVIGABLE_TAGS: ReadonlySet<string> = new Set(["a", "area"]);

const caseInsensitiveAttr = (node: HtmlElementNode, name: string): string | undefined =>
  node.attrs.find(([key]) => key.toLowerCase() === name)?.[1];

const captureLinkKept = (node: HtmlElementNode): boolean => {
  const rel = caseInsensitiveAttr(node, "rel");
  if (rel === undefined) return false;
  const tokens = rel.trim().toLowerCase().split(/\s+/u);
  return tokens.every((token) => CAPTURE_LINK_RELS.has(token));
};

const captureMetaDropped = (node: HtmlElementNode): boolean => {
  const equiv = caseInsensitiveAttr(node, "http-equiv");
  return equiv !== undefined && CAPTURE_META_EQUIV_DROPPED.has(normalizedUrl(equiv));
};

const isDroppedCaptureNode = (node: HtmlElementNode): boolean => {
  const tag = node.tag.toLowerCase();
  if (CAPTURE_DROPPED_TAGS.has(tag)) return true;
  if (tag === "link") return !captureLinkKept(node);
  if (tag === "meta") return captureMetaDropped(node);
  return false;
};

/**
 * The capture URL rule: `javascript:`/`vbscript:` always go; `data:` goes on a
 * navigable slot (document payload) and outside `image/*` anywhere else. The
 * media check is a prefix, so `,`/`;` boundaries inside it never matter.
 */
const dangerousCaptureUrl = (value: string, navigable: boolean): boolean => {
  const normalized = normalizedUrl(value);
  if (normalized.startsWith("javascript:") || normalized.startsWith("vbscript:")) return true;
  if (!normalized.startsWith("data:")) return false;
  return navigable || !normalized.startsWith("data:image/");
};

const isNavigableAttr = (node: HtmlElementNode, key: string): boolean =>
  // `xlink:href` needs no operand: parse5 reports attributes by local name, so
  // SVG xlink links arrive here as plain `href`.
  key === "action" || (key === "href" && CAPTURE_NAVIGABLE_TAGS.has(node.tag.toLowerCase()));

/**
 * One srcset candidate's leading whitespace plus its URL run (everything up to
 * the first whitespace). Candidates split on `,` per spec — without the split a
 * comma inside the URL run hides the next candidate behind it.
 */
const SRCSET_CANDIDATE = /^(\s*)(\S+)/u;

/**
 * Neutralize dangerous `srcset`/`imagesrcset` candidates in place: the URL part
 * of each candidate becomes `#`, every other byte — descriptors, commas,
 * spacing — stays verbatim.
 */
const scrubbedSrcset = (value: string): string =>
  value
    .split(",")
    .map((piece) => {
      const match = SRCSET_CANDIDATE.exec(piece);
      if (match === null) return piece;
      const [, leading, url] = match;
      /* v8 ignore next — the regex guarantees both groups whenever it matches */
      if (leading === undefined || url === undefined) return piece;
      return dangerousCaptureUrl(url, false)
        ? `${leading}#${piece.slice(leading.length + url.length)}`
        : piece;
    })
    .join(",");

/** Neutralize dangerous URLs inside a `ping` list, preserving its spacing. */
const scrubbedPing = (value: string): string => {
  const out: string[] = [];
  let cursor = 0;
  for (const match of value.matchAll(/\S+/gu)) {
    const start = match.index;
    if (dangerousCaptureUrl(match[0], false)) {
      out.push(value.slice(cursor, start), "#");
      cursor = start + match[0].length;
    }
  }
  out.push(value.slice(cursor));
  return out.join("");
};

const captureAttributesOf = (node: HtmlElementNode): readonly HtmlAttribute[] => {
  const kept: HtmlAttribute[] = [];
  for (const [name, value] of node.attrs) {
    const key = name.toLowerCase();
    if (isEventAttribute(key) || key === "formaction" || key === "srcdoc") continue;
    if (key.startsWith("data-hr-")) continue;
    if (key === "style") {
      const scrubbed = scrubCss(value);
      if (scrubbed !== undefined) kept.push([name, scrubbed]);
      continue;
    }
    if (CAPTURE_SRCSET_ATTRIBUTES.has(key)) {
      kept.push([name, scrubbedSrcset(value)]);
      continue;
    }
    if (key === "ping") {
      kept.push([name, scrubbedPing(value)]);
      continue;
    }
    if (CAPTURE_URL_ATTRIBUTES.has(key) && dangerousCaptureUrl(value, isNavigableAttr(node, key))) {
      kept.push([name, "#"]);
      continue;
    }
    kept.push([name, value]);
  }
  return kept;
};

/** Tags counted into `droppedImages` on deletion: `<img>` and SVG `<image>`; an `<image>` inside `<svg>` goes with `<svg>`'s wholesale drop and naturally isn't counted. */
export const isCountedImage = (node: HtmlElementNode): boolean =>
  node.tag.toLowerCase() === "img" || node.tag.toLowerCase() === "image";

export const attributeOf = (node: HtmlElementNode, name: string): string | undefined =>
  node.attrs.find(([key]) => key === name)?.[1];

const classTokensOf = (node: HtmlElementNode): readonly string[] => {
  const value = attributeOf(node, "class");
  return value === undefined ? [] : Array.from(value.matchAll(/\S+/gu), (match) => match[0]);
};

export const isDroppedNode = (node: HtmlElementNode, preset: SanitizePreset): boolean => {
  if (preset === "capture") {
    return isDroppedCaptureNode(node);
  }
  const rules = RULES[preset];
  // parse5 rewrites SVG tag names to camelCase (`feImage`), so normalize before the table lookup.
  return (
    rules.droppedTags.has(node.tag.toLowerCase()) ||
    rules.droppedIfAttributes.some((name) => attributeOf(node, name) !== undefined) ||
    classTokensOf(node).some((token) => rules.droppedIfClasses.includes(token))
  );
};

/** On hit, drop the **whole element** (not just the attribute): keeping a `<img>` without `src` is a broken-image icon on paper. */
export const hasExternalResource = (node: HtmlElementNode, preset: SanitizePreset): boolean =>
  // capture keeps external resources — it neutralizes dangerous URLs instead of
  // dropping elements. `RULES` has no "capture" entry, so the preset check is a
  // fail-safe: it also keeps `RULES[preset]` from indexing past its record.
  preset !== "capture" &&
  RULES[preset].resourceAttributes.some((name) => {
    const value = attributeOf(node, name);
    if (value === undefined) {
      return false;
    }
    return name === "srcset" ? hasExternalSrcset(value) : !DATA_IMAGE_URL.test(value.trim());
  });

const hasAnyPrefix = (normalized: string, prefixes: readonly string[]): boolean =>
  prefixes.some((prefix) => normalized.startsWith(prefix));

/**
 * Drop attributes only, not the node: `on*` always drops (incl. `svg onload`), pseudo-protocols drop just
 * that attribute (`<a href="https://…">` in the content is content and must stay).
 */
const isDroppedAttribute = ([name, value]: HtmlAttribute, rules: SanitizeRules): boolean => {
  const key = rules.lowercaseAttributeNames ? name.toLowerCase() : name;
  if (key.startsWith("on")) {
    return true;
  }
  if (rules.strippedAttributes.has(key)) {
    return true;
  }
  if (rules.strippedAttributePrefixes.some((prefix) => key.startsWith(prefix))) {
    return true;
  }
  if (key === "style") {
    if (rules.style === "drop") {
      return true;
    }
    const decoded = decodeCssEscapes(value);
    return STYLE_EXTERNAL_URL.test(decoded) || STYLE_EXTERNAL_STRING.test(decoded);
  }
  if (SCRIPT_URL_ATTRIBUTES.has(key) || LINK_URL_ATTRIBUTES.has(key)) {
    const normalized = rules.normalizeUrl(value);
    return (
      (SCRIPT_URL_ATTRIBUTES.has(key) && hasAnyPrefix(normalized, rules.scriptUrlPrefixes)) ||
      (LINK_URL_ATTRIBUTES.has(key) && hasAnyPrefix(normalized, rules.blockedLinkPrefixes))
    );
  }
  return false;
};

export const sanitizedAttributesOf = (
  node: HtmlElementNode,
  preset: SanitizePreset,
): readonly HtmlAttribute[] =>
  preset === "capture"
    ? captureAttributesOf(node)
    : node.attrs.filter((attribute) => !isDroppedAttribute(attribute, RULES[preset]));

/**
 * The element list for the executable surface: the "can run code / can open another document" subset of
 * `IMPORT_DROPPED_TAGS` (non-executable containers like `style`/`link`/`template` don't count). Evolves
 * from the same source as the wholesale-drop list: future executable containers newly dropped by the
 * import preset must be synced here.
 */
const EXECUTABLE_TAGS: ReadonlySet<string> = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "frame",
  "frameset",
  // SMIL can rewrite parent-node attributes (`attributeName="onload"`, `values="javascript:…"`); attribute-level probing can't cover it.
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "discard",
  "mpath",
  "foreignobject",
]);

/** The probe surface is wider than the strip surface: `action`/`formaction` count as "can execute" only on the probe side —
 *  the host elements carrying them are wholesale-dropped in both presets, so the strip list needn't follow; a
 *  miss is only a probe miss. */
const EXECUTABLE_URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  ...SCRIPT_URL_ATTRIBUTES,
  "action",
  "formaction",
]);

const hasExecutableAttribute = (node: HtmlElementNode): boolean => {
  // `srcdoc` packs a whole HTML payload into an attribute value: element-level probing can't reach inside, so it's judged by the attribute itself.
  if (attributeOf(node, "srcdoc") !== undefined) return true;
  const equiv = attributeOf(node, "http-equiv");
  const refreshMeta =
    node.tag.toLowerCase() === "meta" && equiv !== undefined && normalizedUrl(equiv) === "refresh";
  return node.attrs.some(([name, value]) => {
    const key = name.toLowerCase();
    if (isEventAttribute(key)) return true;
    if (EXECUTABLE_URL_ATTRIBUTES.has(key)) {
      const normalized = normalizedUrl(value);
      if (hasAnyPrefix(normalized, SCRIPT_SCHEMES)) return true;
    }
    // `<meta http-equiv="refresh" content="0; url=javascript:…">`: the scheme hides inside content,
    // so judge by substring after normalization (there's still a `0;url=` prefix up front — can't use startsWith).
    return (
      refreshMeta &&
      key === "content" &&
      SCRIPT_SCHEMES.some((scheme) => normalizedUrl(value).includes(scheme))
    );
  });
};

/**
 * Document-level "does it have executable content" probe (the `scripts` field of `GET /api/doc/:id/info`).
 * It only answers "should the reader offer the user an 'allow scripts' entry" — the real defense is the CSP
 * `sandbox` served under `/s/`; a miss at worst hides the entry, it doesn't constitute allowance.
 */
export const hasExecutableContent = (root: HtmlNode): boolean => {
  const stack: HtmlNode[] = [root];
  for (const node of drainStack(stack)) {
    if (
      node.kind === "element" &&
      (EXECUTABLE_TAGS.has(node.tag.toLowerCase()) || hasExecutableAttribute(node))
    ) {
      return true;
    }
    if (node.kind === "element" || node.kind === "document") {
      for (const child of node.children) stack.push(child);
    }
  }
  return false;
};
