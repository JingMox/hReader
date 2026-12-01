// This layer: the patch side's whole-tree element traversal (document-order pre-order); traversal only, doesn't modify the tree or make judgments.

import type { HtmlElementNode, HtmlNode } from "../../html/constants";
import { drainStack } from "../../html/stack";

/**
 * `document` must be descended into too: writing only `if (node.kind !== "element") continue` would stop
 * traversal at the root and visit zero elements in the whole tree (the tests must include a "root under
 * document" case).
 */
export const walkElements = (root: HtmlNode, visit: (node: HtmlElementNode) => void): void => {
  const stack: HtmlNode[] = [root];
  for (const node of drainStack(stack)) {
    if (node.kind === "element") visit(node);
    if (node.kind !== "element" && node.kind !== "document") continue;
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      const child = node.children[index];
      if (child !== undefined) stack.push(child);
    }
  }
};
