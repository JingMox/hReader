// This layer: capture-time HTML scrub. The extension already strips, so this is
// defense in depth on the host: the document is re-parsed and rebuilt under the
// "capture" preset — presentation (stylesheets, inline styles, shadow DOM,
// forms, SVG/MathML, media) survives while executable elements are removed
// whole, dangerous URL schemes are neutralized to `#`, and dangerous CSS is
// scrubbed out of <style> text and style attributes. Structure is kept — unlike
// `hr import` there is no trunk projection, the captured page lands as a
// document, not as managed content.

import type { HtmlElementNode, HtmlNode } from "../html/constants";
import { RAW_TEXT_TAGS } from "../html/constants";
import { parseHtml } from "../html/parse";
import { isDroppedNode, sanitizedAttributesOf } from "../html/sanitize";
import { escapeText, serializeHtml } from "../html/serialize";
import { drainStack } from "../html/stack";
import { scrubCss } from "../css/scrub";

/**
 * Elements and text survive (elements after the drop/attr pass), and the
 * document node itself is rebuilt with scrubbed children; comments do not — a
 * foreign document's comments are edit residue and a legacy conditional-comment
 * script surface, the same call the import scrub makes.
 */
const scrubbedLeaf = (node: HtmlNode): HtmlNode | undefined =>
  node.kind === "text" || node.kind === "doctype" ? node : undefined;

type ParentNode = Extract<HtmlNode, { readonly kind: "element" | "document" }>;

/**
 * The parser's namespace for an element's children. Foreign content flips back
 * to HTML inside the spec's integration points: `foreignObject`/`desc`/`title`
 * in SVG, the MathML text integration points, and `annotation-xml` whose
 * encoding names an HTML representation.
 */
type Namespace = "html" | "svg" | "math";

const SVG_HTML_EXIT: ReadonlySet<string> = new Set(["foreignobject", "desc", "title"]);
const MATH_TEXT_EXIT: ReadonlySet<string> = new Set(["mi", "mo", "mn", "ms", "mtext"]);
const HTML_ENCODING = /^(?:text\/html|application\/xhtml\+xml)$/iu;

const attrValue = (node: HtmlElementNode, name: string): string | undefined =>
  node.attrs.find(([key]) => key.toLowerCase() === name)?.[1];

/**
 * An element's own namespace: `svg`/`math` always start foreign subtrees;
 * inside a MathML text-integration point `mglyph`/`malignmark` are the spec's
 * two exceptions that stay MathML instead of becoming HTML.
 */
const MATH_KEEPERS: ReadonlySet<string> = new Set(["mglyph", "malignmark"]);

const elementNamespace = (
  node: HtmlElementNode,
  childrenNs: Namespace,
  parentNs: Namespace,
): Namespace => {
  const tag = node.tag.toLowerCase();
  if (tag === "svg") return "svg";
  if (tag === "math") return "math";
  if (parentNs === "math" && MATH_KEEPERS.has(tag)) return "math";
  // Stryker disable next-line all: the arms return childrenNs on every
  // branch — the ternary is an identity for readability.
  return childrenNs === "html" ? "html" : childrenNs;
};

const childrenNamespaceOf = (node: HtmlElementNode, ns: Namespace): Namespace => {
  if (ns === "html") return "html";
  const tag = node.tag.toLowerCase();
  if (ns === "svg") return SVG_HTML_EXIT.has(tag) ? "html" : "svg";
  if (MATH_TEXT_EXIT.has(tag)) return "html";
  // Stryker disable next-line LogicalOperator,StringLiteral: a junk `??` arm
  // fails the encoding test exactly like `""` does when the attribute is absent.
  if (tag === "annotation-xml" && HTML_ENCODING.test((attrValue(node, "encoding") ?? "").trim())) {
    return "html";
  }
  return "math";
};

/** Concatenate the text of already-scrubbed children — element children contribute their inner text. */
const textOf = (children: readonly HtmlNode[]): string => {
  const parts: string[] = [];
  const stack: HtmlNode[] = [];
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (child !== undefined) stack.push(child);
  }
  for (const node of drainStack(stack)) {
    if (node.kind === "text") parts.push(node.value);
    if (node.kind === "element") {
      for (let index = node.children.length - 1; index >= 0; index -= 1) {
        const child = node.children[index];
        if (child !== undefined) stack.push(child);
      }
    }
  }
  return parts.join("");
};

/**
 * HTML-context `<style>` text that would serialize a `</` opener is rewritten
 * as `<\/` — identical after CSS escape decoding, and it can never close the
 * raw-text element early. Foreign-context raw-text content instead gets plain
 * markup escaping: there `<tag` in text re-parses as an element, so every `<`
 * must become `&lt;`.
 */
const styleTextFor = (css: string, ns: Namespace): string =>
  ns === "html" ? css.replaceAll("</", "<\\/") : escapeText(css);

/**
 * Rebuild the parsed tree bottom-up without recursion — a hostile page nests
 * thousands deep and a recursive walk would die on the call stack, so each
 * node is pushed twice (open + close) and the close frame assembles from the
 * already-scrubbed children map. Each frame carries the namespace children
 * parse in, so foreign-context raw-text elements get markup escaping instead
 * of the raw emission that would let their text reopen as markup.
 */
const scrubbedTree = (root: HtmlNode): HtmlNode => {
  const results = new Map<HtmlNode, HtmlNode | undefined>();
  const stack: (
    | {
        readonly node: HtmlNode;
        readonly closing: false;
        readonly parentNs: Namespace;
        readonly childrenNs: Namespace;
      }
    | { readonly node: ParentNode; readonly closing: true; readonly ns: Namespace }
  )[] = [{ node: root, closing: false, parentNs: "html", childrenNs: "html" }];
  for (const frame of drainStack(stack)) {
    if (!frame.closing) {
      const node = frame.node;
      if (node.kind === "element") {
        if (isDroppedNode(node, "capture")) {
          // Stryker disable next-line all: an absent entry reads back as
          // `undefined` — the flatMap drops the child identically.
          results.set(node, undefined);
          continue;
        }
        const ns = elementNamespace(node, frame.childrenNs, frame.parentNs);
        const childrenNs = childrenNamespaceOf(node, ns);
        stack.push({ node, closing: true, ns });
        for (const child of node.children) {
          stack.push({ node: child, closing: false, parentNs: ns, childrenNs });
        }
        continue;
      }
      if (node.kind === "document") {
        stack.push({ node, closing: true, ns: "html" });
        for (const child of node.children) {
          stack.push({ node: child, closing: false, parentNs: "html", childrenNs: "html" });
        }
        continue;
      }
      results.set(node, scrubbedLeaf(node));
      continue;
    }
    const node = frame.node;
    const children = node.children.flatMap((child) => {
      const kept = results.get(child);
      return kept === undefined ? [] : [kept];
    });
    if (node.kind === "document") {
      results.set(node, { ...node, children });
      continue;
    }
    const tag = node.tag.toLowerCase();
    if (tag === "style") {
      // The element's content IS a stylesheet: element children collapse to
      // their text (foreign <style> can hold elements; the scrub only sees
      // text), then the CSS scrub decides whether the element survives.
      const css = scrubCss(textOf(children));
      if (css === undefined) {
        // Stryker disable next-line all: an absent entry reads back as
        // `undefined` — the flatMap drops the child identically.
        results.set(node, undefined);
        continue;
      }
      results.set(node, {
        kind: "element",
        tag: node.tag,
        attrs: sanitizedAttributesOf(node, "capture"),
        children: [{ kind: "text", value: styleTextFor(css, frame.ns) }],
      });
      continue;
    }
    if (frame.ns !== "html" && RAW_TEXT_TAGS.has(tag)) {
      // A foreign <xmp>/<noembed>/<noframes> serializes its text raw; inside
      // foreign content that text re-parses as markup, so it is collapsed to
      // escaped text — <script> in it becomes inert characters.
      results.set(node, {
        kind: "element",
        tag: node.tag,
        attrs: sanitizedAttributesOf(node, "capture"),
        children: [{ kind: "text", value: escapeText(textOf(children)) }],
      });
      continue;
    }
    if (tag === "plaintext") {
      // <plaintext> swallows the rest of the document as raw text on re-parse —
      // the serialized tree can never be idempotent with it in place. Its
      // presentation (monospace, un-wrapped text) is <pre>, so it lands as one.
      results.set(node, {
        kind: "element",
        tag: "pre",
        attrs: sanitizedAttributesOf(node, "capture"),
        children,
      });
      continue;
    }
    results.set(node, {
      kind: "element",
      tag: node.tag,
      attrs: sanitizedAttributesOf(node, "capture"),
      children,
    });
  }
  /* v8 ignore next -- the root frame always resolves: every branch above writes results */
  return results.get(root) ?? root;
};

const scrubOnce = (html: string): string =>
  serializeHtml({ root: scrubbedTree(parseHtml(html).root), diagnostics: [] });

/**
 * Re-parse and rebuild `html` without executable content. Malformed input is
 * tolerated the same way `parseHtml` tolerates it everywhere else: parse5
 * repairs the tree and the scrub still applies to what came out.
 *
 * The scrub iterates to a fixpoint: serialized markup re-parses under the
 * browser's own tree rules, and foreign-content breakout elements (an <img>
 * inside MathML, a <pre> inside SVG) can land differently than the first parse
 * placed them, so the scrubbed string is scrubbed again until a browser would
 * re-derive the same tree. The bound exists because pathological nesting can
 * oscillate instead of converging — every pass is already scrubbed, so an
 * unconverged result is still safe output.
 */
export const sanitizeCaptureHtml = (html: string): string => {
  let current = html;
  // Stryker disable next-line EqualityOperator: `<` vs `<=` differs by one
  // extra idempotent pass — converged output is unchanged.
  for (let pass = 0; pass < 4; pass += 1) {
    const next = scrubOnce(current);
    // Stryker disable next-line ConditionalExpression: skipping the early
    // return only runs more idempotent passes — output is unchanged.
    if (next === current) return current;
    current = next;
    /* v8 ignore next 3 — every observed payload converges within the pass bound */
  }
  return current;
};
