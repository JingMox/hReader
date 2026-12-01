// This layer owns: right-column rendering of the visual diff; it only produces NodeSpec and
// **never touches the body DOM**.
// `ins`/`del` use real elements to carry semantics; Accept only closes the view, Revert goes
// through an undo request (unrelated to the body).

import type { DiffChunk, DiffKind, NodeSpec } from "../dom.ts";

export interface DiffView {
  readonly nodeId: string;
  readonly chunks: readonly DiffChunk[];
  readonly degraded: boolean;
  readonly reason?: string;
}

const kindTag: Readonly<Record<DiffKind, string>> = {
  same: "span",
  ins: "ins",
  del: "del",
};

/** Empty chunks are already dropped in `diffText`; this is defense in depth — the right column must never show zero-width elements. */
export const diffSpecsOf = (view: DiffView): readonly NodeSpec[] =>
  view.chunks
    .filter((chunk) => chunk.text !== "")
    .map((chunk) => ({
      tag: kindTag[chunk.kind],
      // `data-hr-node` lets the panel mark "which block" a diff belongs to (the server computes per-block).
      attrs: { "data-hr-diff": chunk.kind, "data-hr-node": view.nodeId },
      text: chunk.text,
    }));

export const diffStatusOf = (view: DiffView): string => {
  if (!view.degraded) return "字符级对比";
  return view.reason ?? "内容较长：已退化为按段落对比";
};
