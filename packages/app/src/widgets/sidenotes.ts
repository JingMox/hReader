// This layer owns: the right column (first version has placeholder copy only — **no fabricated
// annotation data**). Panel open/close only toggles a class.

import type { Host, NodeSpec } from "../dom.ts";
import type { ReaderState } from "../state.ts";
import { COPY } from "./copy.ts";
import type { Widget } from "./library.ts";

export const mountSidenotes = (host: Host, parent: string): Widget => {
  host.text(`${parent} #hr-notes-title`, COPY.sidenotes);
  host.text(`${parent} #hr-notes-body`, COPY.sidenotesEmpty);

  const update = (next: ReaderState): void => {
    // The only write point for `sidenotes--open` stays in `wiring.ts`'s `syncView` (writing here would always be overwritten by its full sync).
    host.attr(`${parent} #hr-notes`, "data-active-id", next.sidenoteId);
  };

  return { update };
};

// ---- Annotation cards ----

export interface AnnotationView {
  readonly id: string;
  readonly nodeId: string;
  readonly note: string;
  readonly status: "pending" | "resolved";
  readonly resolvedAt?: string;
  readonly resolutionNote?: string;
  /** When the anchor is stale (`anchor_lost` / block deleted), the card is greyed out with the reason written on it. */
  readonly lost?: "anchor_lost" | "orphaned";
}

const lostLabel = (lost: AnnotationView["lost"]): string | undefined => {
  if (lost === "orphaned") return "锚点失效（原节点已删除）";
  if (lost === "anchor_lost") return "锚点失效（正文已改写）";
  return undefined;
};

/** The three sections in a card (note / stale-anchor reason / archive info): each section decides for itself whether to appear — no "check first then read" that leads to a second default. */
const noteChildrenOf = (annotation: AnnotationView): readonly NodeSpec[] => {
  const lost = lostLabel(annotation.lost);
  const resolved = annotation.resolvedAt;
  const resolution = annotation.resolutionNote;
  return [
    { tag: "p", attrs: { class: "annotation-note" }, text: annotation.note },
    ...(lost === undefined ? [] : [{ tag: "p", attrs: { class: "annotation-lost" }, text: lost }]),
    ...(resolved === undefined
      ? []
      : [
          {
            tag: "p",
            attrs: { class: "annotation-resolved" },
            text:
              resolution === undefined ? `已归档 ${resolved}` : `已归档 ${resolved}：${resolution}`,
          },
        ]),
  ];
};

/** One card → NodeSpec. `note` goes through `text` (`textContent` semantics), **never** `html`. */
const cardOf = (annotation: AnnotationView): NodeSpec => ({
  tag: "li",
  attrs: {
    "data-hr-annotation": annotation.id,
    "data-hr-node": annotation.nodeId,
    "data-hr-status": annotation.status,
    ...(annotation.lost === undefined ? {} : { "data-hr-lost": annotation.lost }),
  },
  children: noteChildrenOf(annotation),
});

interface SidenotesSpecs {
  readonly pending: readonly NodeSpec[];
  readonly resolved: readonly NodeSpec[];
}

/** Two groups: stable order = input order; the UI does not re-sort (re-sorting would make cards jump). */
export const annotationSpecsOf = (view: readonly AnnotationView[]): SidenotesSpecs => {
  const pending = view.filter((item) => item.status === "pending").map(cardOf);
  const resolved = view.filter((item) => item.status === "resolved").map(cardOf);
  return { pending, resolved };
};
