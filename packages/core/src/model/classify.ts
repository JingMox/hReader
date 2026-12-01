// This layer owns: classifying a ParsedHtml into three tiers (managed / normalizable / foreign); it does not derive models or throw.

import {
  ARTICLE_TAG,
  type HtmlElementNode,
  type HtmlNode,
  type ParsedHtml,
} from "../html/constants";
import { drainStack } from "../html/stack";
import { validIdOf } from "./attrs";

export type DocClass = "managed" | "normalizable" | "foreign";

export interface Classification {
  readonly cls: DocClass;
  readonly articles: number;
  /** For `foreign`, a human-readable reason that can go straight into a UI banner. */
  readonly reason?: string;
}

const articleNodesOf = (root: HtmlNode): readonly HtmlElementNode[] => {
  const found: HtmlElementNode[] = [];
  const stack: HtmlNode[] = [root];
  for (const node of drainStack(stack)) {
    if (node.kind === "element" && node.tag === ARTICLE_TAG) found.push(node);
    if (node.kind === "element" || node.kind === "document") {
      for (const child of node.children) stack.push(child);
    }
  }
  return found;
};

/**
 * The tier criteria map one-to-one onto `toDocumentModel`'s throw points:
 * - 0 or more than 1 `<article>` → foreign (multiple articles are legal HTML, not corruption, no error);
 * - exactly 1 but invalid `data-hr-id` → normalizable (`hr normalize --write` can fix it);
 * - exactly 1 and a valid id → managed (derive always succeeds).
 * With several `<article>`s there is no "which one is the body", so none of them gets a kind/id.
 */
export const classifyDocument = (parsed: ParsedHtml): Classification => {
  const articles = articleNodesOf(parsed.root);
  const single = articles.length === 1 ? articles[0] : undefined;
  if (single === undefined) {
    return {
      cls: "foreign",
      articles: articles.length,
      reason:
        articles.length === 0
          ? `文档里没有 <${ARTICLE_TAG}>：按普通 HTML 原样展示，按块修改用块地址（blocks）`
          : `文档里有 ${String(articles.length)} 个 <${ARTICLE_TAG}>：按普通 HTML 原样展示，按块修改用块地址（blocks）`,
    };
  }
  return validIdOf(single) === ""
    ? { cls: "normalizable", articles: 1 }
    : { cls: "managed", articles: 1 };
};
