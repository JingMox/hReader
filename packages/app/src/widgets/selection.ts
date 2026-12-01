// This layer owns: text selection → selection description → Intent; **it writes no files and touches no DOM events**.
// Cross-block selections keep only the anchor block and produce a notice — cross-block anchoring is a next-version matter.

import type { AnchorSpec } from "../dom.ts";

export interface RawSelection {
  /** The `data-hr-id` of the anchor block; still the only one when the selection spans blocks. */
  readonly nodeId: string;
  /** Plain text inside the anchor block (not the whole document). */
  readonly blockText: string;
  readonly start: number;
  readonly end: number;
  /** Whether the selection spans multiple blocks (the event layer compares start/end blocks). */
  readonly crossBlock: boolean;
}

export type SelectionIntent =
  | { readonly kind: "annotate"; readonly nodeId: string; readonly anchor: AnchorSpec }
  | { readonly kind: "crossBlock" }
  | { readonly kind: "empty" };

/** 32 chars each of prefix/suffix suffice to disambiguate; longer only bloats meta (the protocol cap of 64 chars also suffices). */
const CONTEXT_CHARS = 32;

const clamped = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), Math.max(min, max));

export const selectionIntentOf = (selection: RawSelection): SelectionIntent => {
  if (selection.crossBlock) return { kind: "crossBlock" };
  const start = clamped(selection.start, 0, selection.blockText.length);
  const end = clamped(selection.end, start, selection.blockText.length);
  const exact = selection.blockText.slice(start, end);
  if (exact.trim() === "") return { kind: "empty" };
  return {
    kind: "annotate",
    nodeId: selection.nodeId,
    anchor: {
      exact,
      prefix: selection.blockText.slice(Math.max(0, start - CONTEXT_CHARS), start),
      suffix: selection.blockText.slice(end, end + CONTEXT_CHARS),
      start,
    },
  };
};

/** Element exposing only `closest` + text read (a subset of `Element`/`HTMLElement`, easy to fake in tests). */
export interface BlockElementLike {
  readonly getAttribute: (name: string) => string | null;
  readonly textContent: string | null;
  readonly closest: (selector: string) => {
    readonly textContent: string | null;
    readonly getAttribute: (name: string) => string | null;
  } | null;
}

/** Minimal subset of `window.getSelection()` (no DOM types, so it can be constructed under node). */
export interface SelectionLike {
  readonly anchorNode: {
    readonly parentElement: { readonly closest: BlockElementLike["closest"] } | null;
  } | null;
  /** The focus side; `crossBlock` compares the **nearest block ancestors** of anchor/focus, not node identity. */
  readonly focusNodeParent?: { readonly closest: BlockElementLike["closest"] } | null;
  readonly anchorOffset: number;
  readonly focusNode: {
    readonly parentElement?: { readonly closest: BlockElementLike["closest"] } | null;
  } | null;
  readonly focusOffset: number;
}

/** Selection → description: `undefined` when there is no block ancestor; other decisions go to `selectionIntentOf`. */
interface BlockLike {
  readonly textContent: string | null;
  readonly getAttribute: (name: string) => string | null;
}

const anchorBlockOf = (selection: SelectionLike | null): BlockLike | undefined => {
  const anchor = selection?.anchorNode;
  const element = anchor?.parentElement;
  if (
    selection === null ||
    anchor === null ||
    anchor === undefined ||
    element === null ||
    element === undefined
  ) {
    return undefined;
  }
  return element.closest("[data-hr-id]") ?? undefined;
};

/** Measurer of **character** offsets within the block (the real implementation uses the length delta of `Range.toString()`). */
export interface MeasureLike {
  readonly offsets: (selection: SelectionLike) => { readonly start: number; readonly end: number };
  readonly crossBlock: (selection: SelectionLike) => boolean;
}

/**
 * Selection → description. Given `measure`, uses Range character offsets (supports backwards drags);
 * otherwise falls back to anchor/focus offsets (still usable by pure tests/old callers).
 */
export const rawSelectionOf = (
  selection: SelectionLike | null,
  measure?: MeasureLike,
): RawSelection | undefined => {
  const block = anchorBlockOf(selection);
  const anchor = selection?.anchorNode;
  if (
    block === undefined ||
    block.textContent === null ||
    selection === null ||
    anchor === null ||
    anchor === undefined
  ) {
    return undefined;
  }
  const offsets =
    measure === undefined
      ? { start: selection.anchorOffset, end: selection.focusOffset }
      : measure.offsets(selection);
  return {
    nodeId: block.getAttribute("data-hr-id") ?? "",
    blockText: block.textContent,
    start: offsets.start,
    end: offsets.end,
    crossBlock:
      measure === undefined ? anchor !== selection.focusNode : measure.crossBlock(selection),
  };
};
