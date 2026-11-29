// This layer: capture-time HTML scrub. The extension already strips, so this is
// defense in depth on the host: the document is re-parsed, every node the
// foreign-document ("import") preset drops is removed whole, and every
// attribute the preset strips (on*, javascript:/vbscript:/data: URLs, inline
// style, data-hr-*) is removed from what survives. Structure is kept — unlike
// `hr import` there is no trunk projection, the captured page lands as a
// document, not as managed content.

import type { HtmlElementNode, HtmlNode } from "../html/constants";
import { parseHtml } from "../html/parse";
import { isDroppedNode, sanitizedAttributesOf } from "../html/sanitize";
import { serializeHtml } from "../html/serialize";
import { drainStack } from "../html/stack";

/**
 * Elements and text survive (elements after the drop/attr-strip pass), and the
 * document node itself is rebuilt with scrubbed children; comments do not — a
 * foreign document's comments are edit residue and a legacy conditional-comment
 * script surface, the same call the import scrub makes.
 */
const scrubbedLeaf = (node: HtmlNode): HtmlNode | undefined =>
  node.kind === "text" || node.kind === "doctype" ? node : undefined;

/**
 * Capture-only drops on top of the import preset: `<isindex>` reaches this
 * parser as a real element and its `action` URL is a script surface no
 * attribute filter can cover — the whole element goes.
 */
const CAPTURE_DROPPED_TAGS: ReadonlySet<string> = new Set(["isindex"]);

/**
 * Rebuild the parsed tree bottom-up without recursion — a hostile page nests
 * thousands deep and a recursive walk would die on the call stack, so each
 * node is pushed twice (open + close) and the close frame assembles from the
 * already-scrubbed children map.
 */
type ParentNode = Extract<HtmlNode, { readonly kind: "element" | "document" }>;

const scrubbedTree = (root: HtmlNode): HtmlNode => {
  const results = new Map<HtmlNode, HtmlNode | undefined>();
  const stack: (
    | { readonly node: HtmlNode; readonly closing: false }
    | { readonly node: ParentNode; readonly closing: true }
  )[] = [{ node: root, closing: false }];
  for (const frame of drainStack(stack)) {
    if (!frame.closing) {
      const node = frame.node;
      if (node.kind === "element" || node.kind === "document") {
        if (
          node.kind === "element" &&
          (isDroppedNode(node, "import") || CAPTURE_DROPPED_TAGS.has(node.tag.toLowerCase()))
        ) {
          results.set(node, undefined);
          continue;
        }
        stack.push({ node, closing: true });
        for (const child of node.children) stack.push({ node: child, closing: false });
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
    results.set(
      node,
      node.kind === "document"
        ? { ...node, children }
        : ({
            kind: "element",
            tag: node.tag,
            attrs: sanitizedAttributesOf(node, "import"),
            children,
          } satisfies HtmlElementNode),
    );
  }
  /* v8 ignore next -- the root frame always resolves: every branch above writes results */
  return results.get(root) ?? root;
};

/**
 * Re-parse and rebuild `html` without executable content. Malformed input is
 * tolerated the same way `parseHtml` tolerates it everywhere else: parse5
 * repairs the tree and the scrub still applies to what came out.
 */
export const sanitizeCaptureHtml = (html: string): string => {
  const parsed = parseHtml(html);
  return serializeHtml({ root: scrubbedTree(parsed.root), diagnostics: [] });
};
