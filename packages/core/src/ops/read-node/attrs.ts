// This layer: element attribute lookup (only recognizes `data-hr-id`); no shell judgment, no traversal.

import type { HtmlElementNode } from "../../html/constants";
import { attributeValue } from "../../html/hr-ids";

// There's exactly one attribute-lookup loop, living in `html/hr-ids.ts`; `html/` doesn't depend on `ops/`, so delegation can only point this way.
export const attributeOf = (node: HtmlElementNode, name: string): string | undefined =>
  attributeValue(node.attrs, name);

/** Anchors only recognize `data-hr-id`: an author page's `id` must not become an anchor (it would blur with `hr-meta`'s id space). */
export const identifierOf = (node: HtmlElementNode): string | undefined =>
  attributeOf(node, "data-hr-id");
