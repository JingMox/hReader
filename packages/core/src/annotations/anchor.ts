// This layer owns: resolving and disambiguating TextQuoteSelectors; pure functions, no IO, no throws.
// **Failures are return values** (`anchor_lost` / `orphaned`), not exceptions — the reader must keep working when an annotation goes stale.

import type { Annotation, TextAnchor } from "./model";

/** The document side only needs two things: the whole text and the set of live block ids. */
export interface AnchorDocument {
  readonly text: string;
  readonly nodeIds: readonly string[];
}

export type AnchorFailure = "anchor_lost" | "orphaned" | "ambiguous";

export type AnchorResult =
  | { readonly ok: true; readonly start: number; readonly end: number }
  | { readonly ok: false; readonly reason: AnchorFailure };

const occurrenceStarts = (text: string, needle: string): number[] => {
  if (needle === "") return [];
  const starts: number[] = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at === -1) return starts;
    starts.push(at);
    from = at + 1; // self-overlap allowed ("aa" occurs twice in "aaa"), so disambiguation isn't eaten by overlap
  }
};

/** Prefix/suffix matching: an empty pattern counts as "not part of disambiguation"; out of bounds only compares the segment that **actually exists** (out of bounds is not a mismatch). */
const fitsContext = (text: string, at: number, anchor: TextAnchor): boolean => {
  const prefixFrom = Math.max(0, at - anchor.prefix.length);
  const prefixShown = text.slice(prefixFrom, at);
  const prefixOk =
    anchor.prefix === "" ||
    prefixShown === anchor.prefix.slice(anchor.prefix.length - prefixShown.length);
  const end = at + anchor.exact.length;
  const suffixShown = text.slice(end, end + anchor.suffix.length);
  const suffixOk =
    anchor.suffix === "" || suffixShown === anchor.suffix.slice(0, suffixShown.length);
  return prefixOk && suffixOk;
};

/** With several hits, take the one closest to the `start` recorded at write time; ties go to the earlier one (deterministic). */
const closestOf = (candidates: readonly number[], start: number): number =>
  candidates.reduce((best, at) => (Math.abs(at - start) < Math.abs(best - start) ? at : best));

/** Call sites already guarantee `list.length === 1`: `reduce` without an initial value returns the only element (no `?? 0` fallback needed). */
const onlyOf = (list: readonly number[]): number => list.reduce((first) => first);

const needleOf = (anchor: TextAnchor): string => anchor.exact;

/**
 * Matches an anchor within a plain text span: does `exact` occur at all → a **single hit is taken
 * as is** (context ignored) → several hits are disambiguated by `prefix`/`suffix` → if several still
 * fit, the one closest to `start` wins; if none fits the context, the result is `ambiguous`.
 * Unlike `resolveAnchor` there is no "is the block still there" step: for sidecar annotations the
 * caller picks the text span (the element the selector hits, or the body as a fallback).
 */
export const matchAnchorInText = (text: string, anchor: TextAnchor): AnchorResult => {
  const needle = needleOf(anchor);
  const starts = occurrenceStarts(text, needle);
  if (starts.length === 0) return { ok: false, reason: "anchor_lost" };
  if (starts.length === 1) {
    const only = onlyOf(starts);
    return { ok: true, start: only, end: only + needle.length };
  }
  const fitting = starts.filter((at) => fitsContext(text, at, anchor));
  if (fitting.length === 0) return { ok: false, reason: "ambiguous" };
  const start = closestOf(fitting, anchor.start);
  return { ok: true, start, end: start + needle.length };
};

/** A `[start, end)` slice of the matched text: an occurrence must lie fully inside one region. */
export interface AnchorRegion {
  readonly start: number;
  readonly end: number;
}

/**
 * `matchAnchorInText` restricted to the listed regions: an `exact` occurrence only counts when it
 * lies fully inside one of them, but prefix/suffix context and the closest-to-`start` verdict still
 * read the whole text (an annotator records context from the readable stream, not per element).
 * Everything else — single hit taken as is, multi-hit disambiguation — mirrors `matchAnchorInText`.
 */
export const matchAnchorInRegions = (
  text: string,
  anchor: TextAnchor,
  regions: readonly AnchorRegion[],
): AnchorResult => {
  const needle = needleOf(anchor);
  const inside = (at: number): boolean =>
    regions.some((region) => at >= region.start && at + needle.length <= region.end);
  const starts = occurrenceStarts(text, needle).filter(inside);
  if (starts.length === 0) return { ok: false, reason: "anchor_lost" };
  if (starts.length === 1) {
    const only = onlyOf(starts);
    return { ok: true, start: only, end: only + needle.length };
  }
  const fitting = starts.filter((at) => fitsContext(text, at, anchor));
  if (fitting.length === 0) return { ok: false, reason: "ambiguous" };
  const start = closestOf(fitting, anchor.start);
  return { ok: true, start, end: start + needle.length };
};

/**
 * Resolution order: is the block still there → does `exact` occur → a **single hit is taken as is**
 * (context ignored) → several hits are disambiguated by `prefix`/`suffix` → if several still fit, the
 * one closest to `start` wins; if none fits the context, the result is `ambiguous`.
 */
export const resolveAnchor = (annotation: Annotation, doc: AnchorDocument): AnchorResult => {
  if (!doc.nodeIds.includes(annotation.nodeId)) return { ok: false, reason: "orphaned" };
  return matchAnchorInText(doc.text, annotation.anchor);
};
