// This layer owns: the document model's types and vocabulary (inline elements, heading levels, the article tag); no logic, no IO.

/** Model nodes are pure data: `structuredClone`-able, no class instances, no getters, no cycles. */
export interface DocumentModel {
  readonly id: string;
  readonly tag: string;
  readonly component?: string;
  /** This node's own visible text: direct text + inline descendants, whitespace-normalized; excludes block descendants' text. */
  readonly text: string;
  /** Block-level descendants (injected by the parse layer's manifest), in document order. */
  readonly children: readonly DocumentModel[];
}

export const ARTICLE_TAG = "article";

/** Renders as a line break: the model must treat it as a word boundary, or `a<br>b` would fuse into `ab`. */
export const BR_TAG = "br";

/** An h1 inside `<article>` is the normal shape and gets no diagnostic; level-skipping is judged only by a level-number gap >1 between adjacent headings. */
export const HEADING_LEVELS: Readonly<Record<string, number>> = {
  h1: 1,
  h2: 2,
  h3: 3,
  h4: 4,
  h5: 5,
  h6: 6,
};
