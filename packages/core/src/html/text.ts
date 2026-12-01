// This layer: collects a subtree's text in document order up to a limit (meta validation wants the full text, ID seeds only a prefix).

import type { HtmlNode } from "./constants";

const childNodesOf = (node: HtmlNode): readonly HtmlNode[] => {
  if (node.kind === "element" || node.kind === "document") {
    return node.children;
  }
  return [];
};

/**
 * Compute "each node's text prefix" for the whole tree in one pass (post-order iteration, no recursion:
 * a 40k-deep document can't blow the stack).
 *
 * Calling `textSampleOf` alone is O(depth of subtree to first text): in deep documents every ancestor must
 * sink to the bottom to fetch 1 character, so per-node calls degrade to O(n²). One post-order pass is
 * O(n·limit): a node's prefix = child prefixes concatenated up to `limit`, byte-identical to "pre-order
 * traversal taking the first limit characters" (comments/doctype produce no text, same accounting as
 * `textSampleOf`).
 */
/** Push children in reverse: the stack is LIFO, so pushing in reverse pops them in document order. */
const pushUnvisited = (
  children: readonly HtmlNode[],
  pending: { readonly node: HtmlNode; readonly childrenDone: boolean }[],
): void => {
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (child !== undefined) pending.push({ node: child, childrenDone: false });
  }
};

export const textSamplesOf = (root: HtmlNode, limit: number): Map<HtmlNode, string> => {
  const samples = new Map<HtmlNode, string>();
  const pending: { readonly node: HtmlNode; readonly childrenDone: boolean }[] = [
    { node: root, childrenDone: false },
  ];
  while (pending.length > 0) {
    const frame = pending.pop();
    // The loop condition already guarantees non-empty; `pop`'s `undefined` is just `Array#pop`'s signature — this branch is unreachable.
    /* v8 ignore next */
    if (frame === undefined) break;
    const children = childNodesOf(frame.node);
    if (!frame.childrenDone) {
      pending.push({ node: frame.node, childrenDone: true });
      pushUnvisited(children, pending);
      continue;
    }
    samples.set(frame.node, sampleFromChildren(frame.node, children, samples, limit));
  }
  return samples;
};

/** Single-node prefix: text nodes truncate, containers join child prefixes until long enough, comments/doctype have no text. */
const sampleFromChildren = (
  node: HtmlNode,
  children: readonly HtmlNode[],
  samples: ReadonlyMap<HtmlNode, string>,
  limit: number,
): string => {
  if (node.kind === "text") return node.value.slice(0, limit);
  let acc = "";
  for (const child of children) {
    // Post-order traversal guarantees every child is already written into `samples` when the parent's turn comes; `?? ""` is just `Map#get`'s signature — unreachable.
    /* v8 ignore next */
    acc += samples.get(child) ?? "";
    if (acc.length >= limit) break;
  }
  return acc.slice(0, limit);
};

/**
 * Collect the text prefix — exactly `textSamplesOf`'s whole-tree post-order pass (per-node sinking sums are
 * O(n²) on large documents). Passing `Infinity` as `limit` means the full text (meta validation's accounting).
 */
const textSampleOf = (node: HtmlNode, limit: number): string => {
  // `textSamplesOf` also writes an entry for the root frame itself, so `get(node)` always has a value; `?? ""` is just `Map#get`'s signature.
  /* v8 ignore next */
  return textSamplesOf(node, limit).get(node) ?? "";
};

export const textContentOf = (node: HtmlNode): string =>
  textSampleOf(node, Number.POSITIVE_INFINITY);

/** Whitespace normalization: runs of whitespace (including newlines/tabs/full-width spaces/NBSP) collapse to a single space, with trim at both ends. */
export const normalizeWhitespace = (text: string): string => text.replace(/\s+/gu, " ").trim();
