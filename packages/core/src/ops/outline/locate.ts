// This layer: locating the unique `<article>` in an HTML tree; doesn't traverse subtree content, doesn't modify the tree.

import type { HtmlElementNode, HtmlNode } from "../../html/constants";
import { drainStack } from "../../html/stack";

export const firstArticleOf = (root: HtmlNode): HtmlElementNode | undefined => {
  const stack: HtmlNode[] = [root];
  for (const current of drainStack(stack)) {
    if (current.kind === "element" && current.tag === "article") {
      return current;
    }
    if (current.kind === "element" || current.kind === "document") {
      for (const child of current.children) {
        stack.push(child);
      }
      continue;
    }
  }
  return undefined;
};
