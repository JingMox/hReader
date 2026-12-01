// This layer owns: the **single existence test** for element source ranges — it only answers "does the
// element exist", it does not decide for callers whether the range is usable.
// An existing element yields at least `ZERO_SPAN` (parse5 reports that for synthesized `html/head/body`
// nodes); callers must check `span.end <= span.start` themselves. This differs from the two local
// `spanOrZero` helpers in `style/apply.ts` and `ops/patch-node/apply.ts`: those are "fill zero-width
// when missing" value tools, while returning `null` here only means **the element does not exist**.
//
// `ZERO_SPAN` is the **single source of truth** for zero-width ranges: `html/parse.ts`, `style/apply.ts`
// and `ops/patch-node/apply.ts` all reference it here instead of copying the literal.

import type { HtmlElementNode, SourceSpan } from "./constants";

export const ZERO_SPAN: SourceSpan = { start: 0, end: 0, innerStart: 0, innerEnd: 0 };

/** Element exists (including parser-synthesized nodes) → its range, zero-width when no location info; element absent → `null`. */
export function spanOf(node: HtmlElementNode): SourceSpan;
export function spanOf(node: HtmlElementNode | undefined): SourceSpan | null;
export function spanOf(node: HtmlElementNode | undefined): SourceSpan | null {
  if (node === undefined) return null;
  return node.span ?? ZERO_SPAN;
}
