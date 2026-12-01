// This layer owns: with networking off, precisely removing prefetch/preconnect hints like
// `<link rel="dns-prefetch|preconnect|prefetch|prerender|modulepreload">` from the **served bytes** —
// CSP can't govern resource hints and they still let a foreign document send DNS/TCP probes to
// external hosts. Removal works on string ranges (parse5 source locations), not serialization;
// the on-disk file doesn't change by one byte.

import { attributeOf } from "../model/attrs";
import type { HtmlElementNode, HtmlNode } from "./constants";
import { parseHtml } from "./parse";
import { spanOf } from "./span";
import { drainStack } from "./stack";

const PREFETCH_RELS: ReadonlySet<string> = new Set([
  "dns-prefetch",
  "preconnect",
  "prefetch",
  "prerender",
  "modulepreload",
]);

/**
 * A `<link>`'s `rel` is a space-separated token list (case-insensitive): any listed token hit
 * deletes the whole element. An inverse whitelist (only removing rels that are *all* prefetch)
 * would miss mixed spellings like `rel="preconnect stylesheet"`.
 */
const hasPrefetchRel = (node: HtmlElementNode): boolean => {
  if (node.tag !== "link") return false;
  const rel = attributeOf(node, "rel");
  if (rel === undefined) return false;
  for (const token of rel.toLowerCase().split(/\s+/u)) {
    if (PREFETCH_RELS.has(token)) return true;
  }
  return false;
};

const prefetchSpansOf = (root: HtmlNode): readonly { start: number; end: number }[] => {
  const spans: { start: number; end: number }[] = [];
  const stack: HtmlNode[] = [root];
  for (const node of drainStack(stack)) {
    if (node.kind === "element" || node.kind === "document") {
      if (node.kind === "element" && hasPrefetchRel(node)) {
        const span = spanOf(node);
        if (span.end > span.start) spans.push({ start: span.start, end: span.end });
        // <link> is a void element with no subtree, but once deleted its children's positions are stale — no need to descend.
        continue;
      }
      for (const child of node.children) stack.push(child);
    }
  }
  return spans;
};

/**
 * Returns the HTML with every prefetch `<link>` removed; when nothing matches the input is returned
 * as-is (the same string, callers may reuse). Ranges are deleted back-to-front: removing the later
 * ones first keeps earlier offsets valid.
 */
export const stripPrefetchLinks = (html: string): string => {
  const { root } = parseHtml(html, { locations: true });
  const spans = prefetchSpansOf(root);
  if (spans.length === 0) return html;
  let out = html;
  for (const span of [...spans].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, span.start) + out.slice(span.end);
  }
  return out;
};
