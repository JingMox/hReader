// This layer owns: whether the document contains an `<article>` (the minimal "is this a document" test); it builds no model and mutates no input.

import { ARTICLE_TAG, type HtmlNode, type ParsedHtml } from "./constants";
import { drainStack } from "./stack";

/**
 * Only the tag is checked, not id or structure: an `<article>` present but missing `data-hr-id`
 * and "not a document at all" are two different things — the former is fixable with one command
 * (`hr normalize`), the latter is not.
 */
export const hasArticle = (parsed: ParsedHtml): boolean => {
  const stack: HtmlNode[] = [parsed.root];
  for (const current of drainStack(stack)) {
    if (current.kind === "element" && current.tag === ARTICLE_TAG) return true;
    if (current.kind === "element" || current.kind === "document") {
      for (const child of current.children) stack.push(child);
    }
  }
  return false;
};
