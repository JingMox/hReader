// This layer owns: the left column (library + TOC tree). It only builds `NodeSpec` and calls
// `Host` — never touches `document`; `update` rebuilds the list only when the **outline reference
// changed**, otherwise it just toggles `toc__item--on` (subtrees are not rebuilt).

import type { Host, NodeSpec } from "../dom.ts";
import type { OutlineNode, ReaderIntent, ReaderState } from "../state.ts";
import { escapeAttr } from "../escape-attr.ts";
import { COPY } from "./copy.ts";

export interface Widget {
  readonly update: (state: ReaderState) => void;
}

const tocSpecs = (nodes: readonly OutlineNode[]): NodeSpec[] =>
  nodes.flatMap((node) => [
    {
      tag: "li",
      attrs: { class: `toc__item toc__item--h${String(node.level)}`, "data-toc-id": node.id },
      children: [{ tag: "span", text: node.text }],
    },
    ...(node.children === undefined ? [] : tocSpecs(node.children)),
  ]);

export const mountLibrary = (
  host: Host,
  parent: string,
  state: ReaderState,
  onIntent: (intent: ReaderIntent) => void,
): Widget => {
  host.text(`${parent} #hr-lib-title`, COPY.library);
  host.text(`${parent} #hr-toc-title`, COPY.outline);
  host.children(`${parent} #hr-toc`, tocSpecs(state.outline));
  host.on(`${parent} #hr-toc`, "click", (target) => {
    if (target.tocId === undefined) return;
    // The left column owns scrolling itself (it knows the TOC and body selectors); the intent
    // only carries state: if scroll were also hung on `boot.dispatchIntent`, one intent would
    // have two exits.
    host.scrollTo(`${parent} [data-hr-id="${escapeAttr(target.tocId)}"]`);
    onIntent({ kind: "scrollTo", id: target.tocId });
  });

  let outline: readonly OutlineNode[] | undefined = state.outline;
  const update = (next: ReaderState): void => {
    if (next.outline !== outline) {
      host.children(`${parent} #hr-toc`, tocSpecs(next.outline));
      outline = next.outline;
    }
    for (const id of next.blocks) {
      host.cls(
        `${parent} [data-toc-id="${escapeAttr(id)}"]`,
        "toc__item--on",
        next.activeId === id,
      );
    }
  };

  return { update };
};
