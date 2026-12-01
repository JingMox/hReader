// This layer owns: mapping `children` into two indexes — "same-tag sibling ordinal + raw index"; it assigns no IDs and judges no content model.

import type { HtmlNode } from "./constants";

interface ChildSlot {
  /** Same-tag sibling ordinal: feeds only the ID seed — changing the recipe shifts every existing `data-hr-id`. */
  readonly siblingIndex: number;
  /** The raw index inside the parent's `children`: feeds only diagnostic paths, same convention as the parse layer. */
  readonly childIndex: number;
}

/**
 * Elements are counted **per tag** (the two `<p>` in `<p>a<div>b</div><p>c` are 0 and 1), non-elements get -1.
 * The injector and `injectSeedOf` share this one table: if either convention changes, the IDs that
 * `replace` recomputes drift away from normalize's.
 */
export const childSlots = (children: readonly HtmlNode[]): readonly ChildSlot[] => {
  const seen = new Map<string, number>();
  return children.map((child, childIndex) => {
    if (child.kind !== "element") {
      return { siblingIndex: -1, childIndex };
    }
    const index = seen.get(child.tag) ?? 0;
    seen.set(child.tag, index + 1);
    return { siblingIndex: index, childIndex };
  });
};
