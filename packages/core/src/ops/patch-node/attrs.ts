// This layer: attribute reading and "can be a patch target" judgment (shares the same tag constants as html/inject.ts); no validation, no IO.

import type { HtmlAttribute, HtmlElementNode } from "../../html/constants";
import { PATCHABLE_TAGS } from "../../html/constants";

export const attributeValue = (
  attrs: readonly HtmlAttribute[],
  name: string,
): string | undefined => {
  for (const [attributeName, value] of attrs) {
    if (attributeName === name) return value;
  }
  return undefined;
};

export const hasAttribute = (attrs: readonly HtmlAttribute[], name: string): boolean =>
  attrs.some(([attributeName]) => attributeName === name);

/** The parser preserves attribute-name source case (SVG's `attributeName` is camelCase): lookup by name must compare lowercase uniformly. */
export const attributeValueLoose = (
  attrs: readonly HtmlAttribute[],
  name: string,
): string | undefined => {
  const needle = name.toLowerCase();
  for (const [attributeName, value] of attrs) {
    if (attributeName.toLowerCase() === needle) return value;
  }
  return undefined;
};

/** Same as above, only checks existence. */
export const hasAttributeLoose = (attrs: readonly HtmlAttribute[], name: string): boolean =>
  attrs.some(([attributeName]) => attributeName.toLowerCase() === name.toLowerCase());

/**
 * Only target-able elements can be patched: a patch is the minimal change unit made "per block"; replacing
 * an inline element would scatter the typesetting assumptions of surrounding text. The set is
 * `PATCHABLE_TAGS` (sharing tag constants with `html/inject.ts`, but judging the `target-able` set here,
 * which may be smaller than the addressable set `ADDRESSABLE_TAGS`).
 */
export const isPatchableTarget = (node: HtmlElementNode): boolean => PATCHABLE_TAGS.has(node.tag);
