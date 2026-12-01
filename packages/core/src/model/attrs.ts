// This layer owns: the model's per-element decisions (attribute values, block-level, valid id, valid component); it does not traverse.

import {
  BLOCK_TAGS,
  COMPONENT_ATTRIBUTE,
  COMPONENT_WHITELIST,
  HR_ID_ATTRIBUTE,
  HR_ID_PATTERN,
  type HtmlElementNode,
} from "../html/constants";

export const attributeOf = (node: HtmlElementNode, name: string): string | undefined => {
  for (const [attributeName, value] of node.attrs) {
    if (attributeName === name) {
      return value;
    }
  }
  return undefined;
};

/** The model surface is a subset of the addressable surface: block tags, or a `div` carrying `data-hr-component` (narrower than `ADDRESSABLE_TAGS`). */
export const isBlockElement = (node: HtmlElementNode): boolean =>
  BLOCK_TAGS.has(node.tag) ||
  (node.tag === "div" && attributeOf(node, COMPONENT_ATTRIBUTE) !== undefined);

/** Only valid ids enter the model; invalid/missing returns an empty string and `validateDocument` produces the diagnostic. */
export const validIdOf = (node: HtmlElementNode): string => {
  const id = attributeOf(node, HR_ID_ATTRIBUTE);
  return id !== undefined && HR_ID_PATTERN.test(id) ? id : "";
};

/** Only whitelisted components enter the model; invalid values stay empty (diagnostics come from the parse layer — don't report twice). */
export const componentOf = (node: HtmlElementNode): string | undefined => {
  const value = attributeOf(node, COMPONENT_ATTRIBUTE);
  return value !== undefined && COMPONENT_WHITELIST.includes(value) ? value : undefined;
};
