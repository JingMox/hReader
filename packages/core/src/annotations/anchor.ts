// This layer owns: resolving and disambiguating TextQuoteSelectors; pure functions, no IO, no throws.
// **Failures are return values** (`anchor_lost` / `orphaned`), not exceptions — the reader must keep working when an annotation goes stale.

import { normalizeWhitespace } from "../html/text";
import { collapseRuns, collapsedTextOf, type CollapsedText } from "./collapsed-text";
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

/** A `[start, end)` slice of the matched text, always in RAW offsets — never in collapsed positions. */
export interface AnchorRegion {
  readonly start: number;
  readonly end: number;
}

// Callers guarantee a non-empty `needle` (an empty one would match at every index).
const occurrenceStarts = (text: string, needle: string): number[] => {
  const starts: number[] = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at === -1) return starts;
    starts.push(at);
    from = at + 1; // self-overlap allowed ("aa" occurs twice in "aaa"), so disambiguation isn't eaten by overlap
  }
};

/**
 * The anchor in collapsed-domain form: `exact` normalizes like the model's
 * `node.text` — runs collapse AND edges trim, which is what makes the two
 * annotation views agree (an edge-space needle could never hit the trimmed
 * block text). `prefix`/`suffix` only collapse runs: "先 " asserts whitespace
 * adjacency, not mere proximity.
 */
interface PreparedAnchor {
  readonly exact: string;
  readonly prefix: string;
  readonly suffix: string;
}

const preparedOf = (anchor: TextAnchor): PreparedAnchor => ({
  exact: normalizeWhitespace(anchor.exact),
  prefix: collapseRuns(anchor.prefix),
  suffix: collapseRuns(anchor.suffix),
});

/**
 * Collapsed index → the raw `[start, end)` its char (or whitespace run) came
 * from. Call sites pass `indexOf` hits on `view.text` — the map covers every
 * collapsed index — so `noUncheckedIndexedAccess`'s `| undefined` can never
 * materialize and the assertion is the honest way to say so.
 */
const spanAt = (view: CollapsedText, index: number): { start: number; end: number } =>
  view.spans[index] as { start: number; end: number };

/** A raw offset's collapsed bound; out-of-range offsets clamp to the view's ends. */
const collapsedBoundOf = (view: CollapsedText, offset: number): number => {
  const clamped = Math.min(Math.max(offset, 0), view.lengthBefore.length - 1);
  // eslint-disable-next-line @typescript-eslint/non-nullable-type-assertion-style -- `!` is banned repo-wide; `as` is the sanctioned narrowing for a provably in-bounds index.
  return view.lengthBefore[clamped] as number;
};

/** Prefix/suffix matching: an empty pattern counts as "not part of disambiguation"; out of bounds only compares the segment that **actually exists** (out of bounds is not a mismatch). Both sides compare in the collapsed domain. */
const fitsContext = (text: string, at: number, end: number, anchor: PreparedAnchor): boolean => {
  const prefixFrom = Math.max(0, at - anchor.prefix.length);
  const prefixShown = text.slice(prefixFrom, at);
  const prefixOk =
    anchor.prefix === "" ||
    prefixShown === anchor.prefix.slice(anchor.prefix.length - prefixShown.length);
  const suffixShown = text.slice(end, end + anchor.suffix.length);
  const suffixOk =
    anchor.suffix === "" || suffixShown === anchor.suffix.slice(0, suffixShown.length);
  return prefixOk && suffixOk;
};

/** With several fitting hits, the one whose RAW start is closest to `anchor.start` wins; ties go to the earlier hit (deterministic). */
const closestAt = (fitting: readonly number[], view: CollapsedText, start: number): number =>
  fitting.reduce((best, at) =>
    Math.abs(spanAt(view, at).start - start) < Math.abs(spanAt(view, best).start - start)
      ? at
      : best,
  );

/** Call sites already guarantee `list.length === 1`: `reduce` without an initial value returns the only element (no `?? 0` fallback needed). */
const onlyOf = (list: readonly number[]): number => list.reduce((first) => first);

/**
 * The ONE matching rule both annotation views share (D93): `exact`/`prefix`/`suffix`
 * and the haystack all compare in the whitespace-collapsed domain — every run of
 * the model's `\s` counts as a single space, everything else compares exactly.
 * `regions` — raw-domain `[start, end)` slices — restrict where an occurrence may
 * land (its collapsed range must lie fully inside one region's collapsed range);
 * prefix/suffix and the closest-to-`start` verdict still read the whole text.
 * Result `start`/`end` are RAW offsets into the source text.
 *
 * Verdict order: does `exact` occur → a **single hit is taken as is** (context
 * ignored) → several hits are disambiguated by `prefix`/`suffix` → the closest
 * one wins; no hit is `anchor_lost`, no fitting hit is `ambiguous`.
 */
export const matchAnchorInCollapsed = (
  view: CollapsedText,
  anchor: TextAnchor,
  regions?: readonly AnchorRegion[],
): AnchorResult => {
  const prepared = preparedOf(anchor);
  const needle = prepared.exact;
  if (needle === "") return { ok: false, reason: "anchor_lost" };
  const bounds =
    regions === undefined
      ? undefined
      : regions.map((region) => ({
          start: collapsedBoundOf(view, region.start),
          end: collapsedBoundOf(view, region.end),
        }));
  const starts = occurrenceStarts(view.text, needle).filter(
    (at) =>
      bounds === undefined ||
      bounds.some((region) => at >= region.start && at + needle.length <= region.end),
  );
  if (starts.length === 0) return { ok: false, reason: "anchor_lost" };
  const lastOf = (at: number): number => at + needle.length - 1;
  const rawRange = (at: number): { start: number; end: number } => ({
    start: spanAt(view, at).start,
    end: spanAt(view, lastOf(at)).end,
  });
  if (starts.length === 1) return { ok: true, ...rawRange(onlyOf(starts)) };
  const fitting = starts.filter((at) => fitsContext(view.text, at, at + needle.length, prepared));
  if (fitting.length === 0) return { ok: false, reason: "ambiguous" };
  return { ok: true, ...rawRange(closestAt(fitting, view, anchor.start)) };
};

/**
 * The plain-text entry to the shared matcher: `text` is collapsed on entry, the
 * match runs in that domain, and `start`/`end` come back in raw offsets — for
 * whitespace-free texts nothing changes at all.
 */
export const matchAnchorInText = (text: string, anchor: TextAnchor): AnchorResult =>
  matchAnchorInCollapsed(collapsedTextOf(text), anchor);

/**
 * Resolution order: is the block still there → the shared matching rule above.
 * `doc.text` is the block's own text (the model's already-normalized
 * `node.text` — collapsing again is the same operation, so both views literally
 * run one matcher over one domain).
 */
export const resolveAnchor = (annotation: Annotation, doc: AnchorDocument): AnchorResult => {
  if (!doc.nodeIds.includes(annotation.nodeId)) return { ok: false, reason: "orphaned" };
  return matchAnchorInText(doc.text, annotation.anchor);
};
