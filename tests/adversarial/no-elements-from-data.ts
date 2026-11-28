// Shared adversarial checker: rendered data must stay text, never become elements.
//
// Given a rendered container — a happy-dom Element/Document, a real browser node, or any
// structure-compatible DOM — this asserts that
//   1. the subtree holds no dangerous element (the DANGEROUS_TAGS set below), no element
//      carrying an `on*` handler attribute or a `srcdoc` attribute, and no URL-bearing
//      attribute (href, src, action, formaction, xlink:href) whose scheme — after HTML
//      character-reference decoding and ASCII whitespace/control stripping, as browsers
//      do — is javascript:, vbscript: or data:;
//   2. the text nodes equal exactly the given data, in order.
// It answers "did the payload stay text" end to end, not "was some pattern filtered".
//
// Failure taxonomy: a judgment throws a ViolationError whose message names the
// violation ("data rendered as …" or a text mismatch). A checker defect throws
// `CheckerInternalError` — e.g. an element that exposes neither `attributes` nor
// parse5 `attrs` (a getAttribute-only node cannot be enumerated for `on*`
// handlers, so silence would pass `<b onmouseover=x>`). Every public checker
// runs inside ONE outermost wrapper (`toCheckerError`): judgments and internal
// diagnostics rethrow unchanged, errors thrown by caller-supplied functions are
// boxed in CallerError and rethrown untouched, and ANY other thrown value —
// a bug, a hostile getter/Proxy, an engine exception — becomes
// CheckerInternalError. An internal crash can therefore never be mistaken for a
// detected violation — and no raw error can ever escape a checker.

/** One attribute as the checker needs it — DOM Attr, NamedNodeMap entries and parse5 attrs fit. */
export interface DomAttrLike {
  readonly name: string;
  readonly value: string;
  /** parse5 puts `xlink` here for namespaced attributes in foreign content. */
  readonly prefix?: string;
}

/** The members of a DOM node this checker reads — satisfied by happy-dom and real DOM nodes. */
export interface DomNodeLike {
  readonly nodeType: number;
  readonly nodeValue?: string | null;
  readonly tagName?: string;
  readonly getAttribute?: (name: string) => string | null;
  /** DOM-style enumerable attributes (a NamedNodeMap is Iterable). */
  readonly attributes?: Iterable<DomAttrLike> | undefined;
  /** parse5-style attribute list. */
  readonly attrs?: readonly DomAttrLike[] | undefined;
  readonly childNodes?: Iterable<DomNodeLike> | undefined;
}

/** Anything with children to walk — Element, Document, DocumentFragment, or a fake root. */
export interface DomContainerLike {
  readonly childNodes: Iterable<DomNodeLike>;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

/**
 * The checker itself failed — not a violation. Thrown when a container cannot be
 * inspected (an element without an enumerable attribute list) and wrapping any
 * unexpected exception inside the walk, so a crash is never confused with a
 * caught payload.
 */
export class CheckerInternalError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CheckerInternalError";
  }
}

/** A deliberate judgment — kept distinct so the catch can tell violations from crashes. */
export class ViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ViolationError";
  }
}

/**
 * Boxes an error thrown by a CALLER-SUPPLIED function (a locator) so the outer
 * wrapper can recognize it and rethrow the ORIGINAL value untouched — a caller
 * bug is not a checker defect and must never be relabeled as one.
 */
export class CallerError extends Error {
  constructor(readonly error: unknown) {
    super("caller-supplied error — boxed for passthrough");
    this.name = "CallerError";
  }
}

/**
 * The single exit discipline every public checker shares. Rethrown unchanged:
 * a boxed caller error ({@link CallerError} — unboxed), an internal diagnostic
 * ({@link CheckerInternalError}) or a deliberate judgment ({@link ViolationError}).
 * Anything else — a bug, a hostile thrown value, an engine exception — becomes
 * `CheckerInternalError("<checker> failed internally")`, so no raw value can
 * ever escape a checker.
 */
export const toCheckerError = (checkerName: string, error: unknown): never => {
  let passthrough = false;
  let value: unknown;
  try {
    if (error instanceof CallerError) {
      value = error.error;
      passthrough = true;
    } else if (error instanceof CheckerInternalError || error instanceof ViolationError) {
      value = error;
      passthrough = true;
    }
  } catch {
    // `instanceof` or the `.error` read on a hostile thrown Proxy can itself
    // throw — the value stays unclassified and is wrapped below.
  }
  if (passthrough) throw value;
  throw new CheckerInternalError(`${checkerName} failed internally`, { cause: error });
};

/** Tags whose mere presence under rendered data means the payload executed structural control. */
const DANGEROUS_TAGS: ReadonlySet<string> = new Set([
  "img",
  "script",
  "svg",
  "iframe",
  "object",
  "embed",
  "form",
  "style",
  "link",
  "meta",
  "base",
  // MathML can re-enter HTML parsing through <annotation-xml encoding="text/html">.
  "math",
  "annotation-xml",
  // Media elements add attack surface (handlers on sources, tracks, posters).
  "video",
  "audio",
  "source",
  // Interactive or legacy-active elements.
  "details",
  "marquee",
  // With scripting on in a renderer, <noscript> contents are markup — never let data carry them.
  "noscript",
]);

/** Attributes that load or navigate a URL — their scheme is checked on every element. */
const URL_ATTRS: ReadonlySet<string> = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "xlink:href",
]);

/** Schemes that must never appear in a URL-bearing attribute. */
const DANGEROUS_SCHEMES = ["javascript:", "vbscript:", "data:"] as const;

/**
 * The named character references a scheme check must honor — entities are decoded
 * before checking, exactly like the HTML parser does inside attributes. Numeric
 * references below cover everything else.
 */
const NAMED_REFS: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  colon: ":",
  Tab: "\t",
  NewLine: "\n",
  sol: "/",
  bsol: "\\",
  lpar: "(",
  rpar: ")",
  equals: "=",
};

/** Decodes HTML character references — numeric (with optional `;`) plus the named table. */
const decodeCharRefs = (value: string): string =>
  value.replace(
    /&(#(?:[0-9]+|[xX][0-9a-fA-F]+);?|[A-Za-z][A-Za-z0-9]+;)/gu,
    (match, body: string) => {
      if (body.startsWith("#")) {
        const hex = body[1] === "x" || body[1] === "X";
        const digits = body.slice(hex ? 2 : 1).replace(/;$/u, "");
        const code = Number.parseInt(digits, hex ? 16 : 10);
        if (!Number.isFinite(code) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
          return "�";
        }
        return String.fromCodePoint(code);
      }
      const name = body.slice(0, -1);
      return NAMED_REFS[name] ?? match;
    },
  );

/** URL-scheme normalization per the URL parser: drop ASCII whitespace/controls, then lowercase. */
const normalizeScheme = (value: string): string => {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code > 0x20 && code !== 0x7f) out += ch;
  }
  return out.toLowerCase();
};

/**
 * Every attribute of the node as lowercase `prefix:name` pairs. Sources, in order:
 * DOM `attributes` (iterable), parse5 `attrs`, then `getAttribute` for the fixed
 * URL/srcdoc names — so a container exposing only `getAttribute` is still covered.
 */
const attributesOf = (node: DomNodeLike): { name: string; value: string }[] => {
  const out: { name: string; value: string }[] = [];
  const seen = new Set<string>();
  const add = (name: string, value: string, prefix?: string): void => {
    const lowerName = name.toLowerCase();
    const lowerPrefix = (prefix ?? "").toLowerCase();
    // An Attr whose name already carries the prefix (name="xlink:href",
    // prefix="xlink") must not double it into "xlink:xlink:href".
    const qualified =
      lowerPrefix === "" || lowerName.startsWith(`${lowerPrefix}:`)
        ? lowerName
        : `${lowerPrefix}:${lowerName}`;
    if (seen.has(qualified)) return;
    seen.add(qualified);
    out.push({ name: qualified, value });
  };
  if (node.attributes !== undefined) {
    for (const attr of node.attributes) add(attr.name, attr.value, attr.prefix);
  }
  if (node.attrs !== undefined) {
    for (const attr of node.attrs) add(attr.name, attr.value, attr.prefix);
  }
  if (node.getAttribute !== undefined) {
    for (const name of [...URL_ATTRS, "srcdoc"]) {
      const value = node.getAttribute(name);
      if (value !== null) add(name, value);
    }
  }
  return out;
};

/**
 * Defensive bounds — a synthetic or hostile container may hand back cyclic,
 * self-referencing, or infinite `childNodes`; the walk must fail loud instead
 * of hanging or eating memory. Exported so tests can pin the production
 * defaults without walking a 5M-node input; `diffStructure` shares them so the
 * two checkers stay consistent.
 */
export const DEFAULT_MAX_VISITED_NODES = 5_000_000;
export const DEFAULT_MAX_CHILDREN_READ = 5_000_000;

/**
 * Optional walk bounds for a checker call — every field falls back to the
 * production default above when omitted, so a caller that passes nothing gets
 * identical behavior. Exists so self-tests can prove the caps with small
 * inputs instead of building 5M-node structures.
 *
 * A bound may only shrink: every provided field is validated at entry by
 * {@link resolveWalkLimits} and must be an integer in [1, the default] —
 * `0`, negatives, non-integers, `Infinity`, `NaN`, non-numbers like `"3"` or
 * `null`, and values above the default all throw `CheckerInternalError`.
 */
export interface WalkLimits {
  /** Nodes the walk may visit before throwing `CheckerInternalError`. */
  readonly maxVisited?: number;
  /** Children one `childNodes` may list before throwing `CheckerInternalError`. */
  readonly maxChildren?: number;
}

/**
 * Renders a rejected or caught value faithfully — quotes strings, keeps
 * `NaN`/`Infinity` readable. NEVER throws: a value whose `toString` or
 * `Symbol.toPrimitive` throws (or which `String()` cannot render at all)
 * degrades to `"<unprintable>"`, and output is truncated past 200 characters.
 */
export const safeShow = (value: unknown): string => {
  try {
    const text = typeof value === "string" ? JSON.stringify(value) : String(value);
    if (typeof text !== "string") return "<unprintable>";
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
  } catch {
    return "<unprintable>";
  }
};

/**
 * The `.message` of a caught Error, or a rendered non-Error — never throws:
 * `instanceof` and the `message` read run inside a guard, so a thrown Proxy or
 * an Error with a hostile `message` getter degrades to `"<unprintable>"`.
 */
export const errorText = (error: unknown): string => {
  try {
    if (error instanceof Error) {
      const message: unknown = error.message;
      if (typeof message === "string") return message;
    }
  } catch {
    return "<unprintable>";
  }
  return safeShow(error);
};

const checkLimit = (value: unknown, field: string, max: number): number => {
  if (value === undefined) return max;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new CheckerInternalError(
      `limits.${field} must be an integer between 1 and ${String(max)} — got ${safeShow(value)}`,
    );
  }
  return value;
};

/**
 * Validates caller-supplied limits once at entry — see {@link WalkLimits} for
 * the rule. Omitted fields (and an omitted argument) resolve to the production
 * defaults, so `{}` is identical to passing nothing. Even READING a bound can
 * throw (a hostile getter, a Proxy `get` trap): that failure is wrapped as
 * `CheckerInternalError("limits could not be read: …")` too — never a raw
 * escape outside the crash-wrapper contract.
 */
export const resolveWalkLimits = (limits?: WalkLimits): Required<WalkLimits> => {
  let maxVisited: unknown;
  let maxChildren: unknown;
  try {
    maxVisited = limits?.maxVisited;
    maxChildren = limits?.maxChildren;
  } catch (error) {
    throw new CheckerInternalError(`limits could not be read: ${errorText(error)}`, {
      cause: error,
    });
  }
  return {
    maxVisited: checkLimit(maxVisited, "maxVisited", DEFAULT_MAX_VISITED_NODES),
    maxChildren: checkLimit(maxChildren, "maxChildren", DEFAULT_MAX_CHILDREN_READ),
  };
};

/**
 * Reads an iterable of children into an array with a hard bound. `for..of`
 * terminates a generator cleanly on throw; a spread (`[...iterable]`) would
 * iterate forever on an infinite source.
 */
const readChildren = (
  iterable: Iterable<DomNodeLike>,
  owner: string,
  maxChildren: number,
): DomNodeLike[] => {
  const kids: DomNodeLike[] = [];
  for (const kid of iterable) {
    kids.push(kid);
    if (kids.length > maxChildren) {
      throw new CheckerInternalError(
        `${owner} lists more than ${String(maxChildren)} children — refusing to continue`,
      );
    }
  }
  return kids;
};

/**
 * Asserts a rendered container holds no dangerous element and that its text nodes equal
 * `expectedTexts` (document order, exact match — whitespace nodes count too).
 * Throws an Error naming the violation on a judgment, `CheckerInternalError` when
 * the container cannot be inspected, the tree is cyclic or oversized, or the walk
 * itself crashes.
 */
const walkContainer = (
  container: DomContainerLike,
  expectedTexts: readonly string[],
  limits: Required<WalkLimits>,
): void => {
  const { maxVisited, maxChildren } = limits;
  const texts: string[] = [];
  const visited = new Set<DomNodeLike>();
  // An explicit stack, not recursion — corpus payloads nest thousands deep.
  const stack = readChildren(container.childNodes, "the container", maxChildren).reverse();
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) break;
    if (visited.has(node)) {
      throw new CheckerInternalError(
        "container revisited a node — childNodes is cyclic or aliased",
      );
    }
    visited.add(node);
    if (visited.size > maxVisited) {
      throw new CheckerInternalError(
        `container exceeds ${String(maxVisited)} visited nodes — refusing to continue`,
      );
    }
    if (node.nodeType === ELEMENT_NODE) {
      const tag = (node.tagName ?? "").toLowerCase();
      if (DANGEROUS_TAGS.has(tag)) {
        throw new ViolationError(`data rendered as a dangerous <${tag}> element`);
      }
      if (node.attributes === undefined && node.attrs === undefined) {
        // Only getAttribute remains — fine for the fixed URL/srcdoc names, but
        // on* handlers are open-ended and cannot be enumerated. Failing closed
        // is the only honest answer.
        throw new CheckerInternalError(
          `cannot inspect <${tag}>: the container exposes neither 'attributes' nor parse5 'attrs', so on* handlers would go unchecked`,
        );
      }
      for (const attr of attributesOf(node)) {
        if (attr.name.startsWith("on")) {
          throw new ViolationError(
            `data rendered as <${tag}> with a handler attribute ${JSON.stringify(attr.name)}`,
          );
        }
        if (attr.name === "srcdoc") {
          throw new ViolationError(`data rendered as <${tag}> with a srcdoc attribute`);
        }
        if (URL_ATTRS.has(attr.name)) {
          const scheme = normalizeScheme(decodeCharRefs(attr.value));
          for (const bad of DANGEROUS_SCHEMES) {
            if (scheme.startsWith(bad)) {
              throw new ViolationError(
                `data rendered as <${tag}> with a dangerous-scheme ${attr.name}: ${JSON.stringify(attr.value)}`,
              );
            }
          }
        }
      }
    } else if (node.nodeType === TEXT_NODE) {
      texts.push(node.nodeValue ?? "");
    }
    if (node.childNodes !== undefined) {
      // Loop-push, never a spread into push(): hundreds of thousands of
      // children would exceed the engine's argument-count limit (RangeError).
      const kids = readChildren(
        node.childNodes,
        `a <${node.tagName?.toLowerCase() ?? "unknown"}> node`,
        maxChildren,
      );
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        const kid = kids[i];
        if (kid !== undefined) stack.push(kid);
      }
    }
  }
  if (texts.length !== expectedTexts.length) {
    throw new ViolationError(
      `rendered text node count ${String(texts.length)} != expected ${String(expectedTexts.length)} (got ${JSON.stringify(texts)})`,
    );
  }
  for (let i = 0; i < texts.length; i += 1) {
    if (texts[i] !== expectedTexts[i]) {
      throw new ViolationError(
        `text node ${String(i)} mismatch: rendered ${JSON.stringify(texts[i])}, expected ${JSON.stringify(expectedTexts[i])}`,
      );
    }
  }
};

/**
 * Public entry — same judgment as {@link walkContainer}, behind the single
 * outermost wrapper every checker shares (see {@link toCheckerError}): a
 * judgment or internal diagnostic is rethrown unchanged and ANY other thrown
 * value becomes `CheckerInternalError` — no raw error can escape, whatever a
 * hostile container, `expectedTexts` or `limits` does. `limits` may shrink the
 * walk bounds for tests; omitted fields (or an omitted argument) keep the
 * 5,000,000 production defaults. Validation runs once here, before the walk:
 * a bound that would disable or widen a cap throws `CheckerInternalError`
 * (see {@link WalkLimits}).
 */
export const assertNoElementsFromData = (
  container: DomContainerLike,
  expectedTexts: readonly string[],
  limits?: WalkLimits,
): void => {
  try {
    walkContainer(container, expectedTexts, resolveWalkLimits(limits));
  } catch (error) {
    toCheckerError("assertNoElementsFromData", error);
  }
};
