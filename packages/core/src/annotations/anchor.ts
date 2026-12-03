// This layer owns: resolving and disambiguating TextQuoteSelectors; pure functions, no IO, no throws.
// **Failures are return values** (`anchor_lost` / `orphaned`), not exceptions — the reader must keep working when an annotation goes stale.

import { normalizeWhitespace } from "../html/text";
import { collapseRuns, collapsedTextOf, type CollapsedText } from "./collapsed-text";
import type { Annotation, TextAnchor } from "./model";

/** The document side only needs three things: the whole text, the set of live block ids, and which whitespace positions are optional boundaries (D97). */
export interface AnchorDocument {
  readonly text: string;
  readonly nodeIds: readonly string[];
  /** Sorted raw offsets inside whitespace runs that are OPTIONAL boundaries — the needle may consume such a position as " " or skip it as "". The lost view feeds `separateBlock` positions here; absent means every space is required. */
  readonly optional?: readonly number[];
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

/** A `[start, end)` hit in the collapsed domain — `end` follows the LAST consumed position (skipped optional positions sit strictly inside). */
interface CollapsedHit {
  readonly start: number;
  readonly end: number;
}

/**
 * Every position where the needle hits, in collapsed-domain `[start, end)` form.
 * One left→right scan per candidate start, strictly linear, no backtracking:
 * a candidate start must land on a consumed char (needle[0]), then at each
 * position the rule is consume equal chars, skip OPTIONAL whitespace the needle
 * doesn't carry, fail otherwise — so a `<br>`/block boundary (D97) matches both
 * "" and a single space while every other whitespace still demands a needle " ".
 * Self-overlap is preserved ("aa" occurs twice in "aaa"), so disambiguation
 * isn't eaten by overlap.
 */
const occurrencesOf = (view: CollapsedText, needle: string): CollapsedHit[] => {
  const text = view.text;
  const hits: CollapsedHit[] = [];
  for (let start = 0; start + needle.length <= text.length; start += 1) {
    // A hit always covers at least `needle.length` positions, so the bound also
    // ends the scan; a candidate start must land on a consumed char (needle[0]).
    if (text[start] !== needle[0]) continue;
    let at = start;
    let j = 0;
    while (at < text.length && j < needle.length) {
      if (text[at] === needle[j]) {
        at += 1;
        j += 1;
      } else if (view.optional[at] === true) {
        at += 1;
      } else {
        break;
      }
    }
    if (j === needle.length) hits.push({ start, end: at });
  }
  return hits;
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
 * from. Call sites pass `occurrencesOf` hits on `view.text` — the map covers
 * every collapsed index — so `noUncheckedIndexedAccess`'s `| undefined` can
 * never materialize and the assertion is the honest way to say so.
 */
const spanAt = (view: CollapsedText, index: number): { start: number; end: number } =>
  view.spans[index] as { start: number; end: number };

/** A raw offset's collapsed bound; out-of-range offsets clamp to the view's ends. */
const collapsedBoundOf = (view: CollapsedText, offset: number): number => {
  const clamped = Math.min(Math.max(offset, 0), view.lengthBefore.length - 1);
  // eslint-disable-next-line @typescript-eslint/non-nullable-type-assertion-style -- `!` is banned repo-wide; `as` is the sanctioned narrowing for a provably in-bounds index.
  return view.lengthBefore[clamped] as number;
};

/**
 * Prefix/suffix matching: an empty pattern counts as "not part of disambiguation";
 * out of bounds only compares the segment that **actually exists** (out of
 * bounds is not a mismatch). Both sides compare in the collapsed domain — and
 * OPTIONAL positions skip there too, so a boundary the needle's context doesn't
 * carry can't poison disambiguation (D97).
 */
const fitsContext = (
  view: CollapsedText,
  at: number,
  end: number,
  anchor: PreparedAnchor,
): boolean => {
  // The prefix compares right-to-left from `at`, the suffix left-to-right from `end`.
  let prefixOk = true;
  for (let i = at - 1, j = anchor.prefix.length - 1; i >= 0 && j >= 0;) {
    if (view.text[i] === anchor.prefix[j]) {
      i -= 1;
      j -= 1;
    } else if (view.optional[i] === true) {
      i -= 1;
    } else {
      prefixOk = false;
      break;
    }
  }
  let suffixOk = true;
  for (let i = end, j = 0; i < view.text.length && j < anchor.suffix.length;) {
    if (view.text[i] === anchor.suffix[j]) {
      i += 1;
      j += 1;
    } else if (view.optional[i] === true) {
      i += 1;
    } else {
      suffixOk = false;
      break;
    }
  }
  return prefixOk && suffixOk;
};

/** With several fitting hits, the one whose RAW start is closest to `anchor.start` wins; ties go to the earlier hit (deterministic). */
const closestAt = (
  fitting: readonly CollapsedHit[],
  view: CollapsedText,
  start: number,
): CollapsedHit =>
  fitting.reduce((best, hit) =>
    Math.abs(spanAt(view, hit.start).start - start) <
    Math.abs(spanAt(view, best.start).start - start)
      ? hit
      : best,
  );

/**
 * The ONE matching rule both annotation views share (D93): `exact`/`prefix`/`suffix`
 * and the haystack all compare in the whitespace-collapsed domain — every run of
 * the model's `\s` counts as a single space, everything else compares exactly.
 * D97: a position the view marks `optional` (a `<br>`/block-enter boundary) is
 * whitespace the needle may consume or skip — both spellings match there.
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
  const hits = occurrencesOf(view, needle).filter(
    (hit) =>
      bounds === undefined ||
      bounds.some((region) => hit.start >= region.start && hit.end <= region.end),
  );
  if (hits.length === 0) return { ok: false, reason: "anchor_lost" };
  const rawRange = (hit: CollapsedHit): { start: number; end: number } => ({
    start: spanAt(view, hit.start).start,
    end: spanAt(view, hit.end - 1).end,
  });
  // Call sites already guarantee `hits.length === 1`: `reduce` without an
  // initial value returns the only element — no index assertion needed.
  if (hits.length === 1) return { ok: true, ...rawRange(hits.reduce((first) => first)) };
  const fitting = hits.filter((hit) => fitsContext(view, hit.start, hit.end, prepared));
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
  return matchAnchorInCollapsed(
    collapsedTextOf(doc.text, doc.optional === undefined ? undefined : { optional: doc.optional }),
    annotation.anchor,
  );
};
