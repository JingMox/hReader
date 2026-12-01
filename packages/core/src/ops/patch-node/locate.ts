// This layer: finding the first matching element in the tree (document order); doesn't modify the tree, no validation, no IO.

import type { HtmlElementNode, HtmlNode } from "../../html/constants";
import { drainStack } from "../../html/stack";

const pushChildrenReversed = (
  node: Extract<HtmlNode, { kind: "document" | "element" }>,
  stack: HtmlNode[],
): void => {
  for (let index = node.children.length - 1; index >= 0; index -= 1) {
    const child = node.children[index];
    if (child !== undefined) stack.push(child);
  }
};

/** Children push onto the stack in reverse; `drainStack` pops them in document order (pre-order); returns on first hit. */
export const findElement = (
  root: HtmlNode,
  matches: (node: HtmlElementNode) => boolean,
): HtmlElementNode | undefined => {
  const stack: HtmlNode[] = [root];
  for (const node of drainStack(stack)) {
    if (node.kind === "element" && matches(node)) return node;
    if (node.kind === "element" || node.kind === "document") pushChildrenReversed(node, stack);
  }
  return undefined;
};

/** The direct parent element: `replace`/`insert_*` place the fragment at the target's original position; content-model judgment looks at the parent container. */
export const parentElementOf = (root: HtmlNode, child: HtmlNode): HtmlElementNode | undefined => {
  const stack: HtmlNode[] = [root];
  for (const node of drainStack(stack)) {
    if (node.kind !== "element" && node.kind !== "document") continue;
    for (const candidate of node.children) {
      if (candidate === child) return node.kind === "element" ? node : undefined;
    }
    pushChildrenReversed(node, stack);
  }
  return undefined;
};
