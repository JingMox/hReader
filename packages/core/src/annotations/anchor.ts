// This layer owns: resolving and disambiguating TextQuoteSelectors; pure functions, no IO, no throws.
// **Failures are return values** (`anchor_lost` / `orphaned`), not exceptions — the reader must keep working when an annotation goes stale.

import { normalizeWhitespace } from "../html/text";
import {
  collapseRuns,
  collapsedTextOf,
  GAP_EDGE,
  type CollapsedText,
  type FusedText,
} from "./collapsed-text";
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

/**
 * Bit-parallel work units (D99): one unit is one machine word's share of the
 * active-state update per fused element — a scan of `T` elements against an
 * `L`-element pattern costs `T·⌈L/64⌉` units, so the complexity-ratio test can
 * measure real work without touching wall time.
 */
export interface MatchWork {
  units: number;
}

/**
 * The FUSED domain (D99). Whitespace positions are isolated in the collapsed
 * domain — a run emits one " " and a break only flags that run — so between two
 * consecutive non-space chars sits at most ONE ws position. Each non-space char
 * pairs with the class of the gap BEFORE it:
 *   0 = the chars are adjacent, 1 = an OPTIONAL boundary ws (matches "" or " "),
 *   2 = a required ws (only a needle " " may consume it), 3 = no gap exists
 *   (rank 0, or the position after the last rank).
 * A needle " " is flag 1 on the char after it; flag `s` accepts gap classes
 * `{s, s+1}` — a fused needle gap tolerates an optional boundary, a needle " "
 * accepts any ws. Boundary whitespace is REAL: a leading/trailing collapsed
 * " " is class 1/2 (not edge), so a context element can neither skip it nor
 * land on it — only a needle " " may consume it, exactly like the walk. That
 * pairing turns needle and text into same-stride sequences matched by a
 * Shift-And over (code, class) bitmasks: `T·⌈L/64⌉` word ops, no candidate
 * rescans — a haystack dense in optional positions can no longer multiply
 * per-anchor work (D99).
 */
const GAP_ANY = 0b1111;
const GAP_FREE = 0b0011; // classes 0,1: no required ws may sit between the chars
const GAP_WS = 0b0110; // classes 1,2: a ws position must sit between the chars
const GAP_WS_OR_EDGE = 0b1110; // GAP_WS plus class 3 — out-of-bounds leniency
const GAP_FREE_OR_EDGE = 0b1011; // GAP_FREE plus class 3

const at = <T>(items: ArrayLike<T>, index: number): T => items[index] as T;

/** A collapsed string (needle or context) in fused form. */
interface FusedSeq {
  /** the non-space code units, in order */
  readonly codes: readonly number[];
  /** `flags[i]` is 1 iff a " " separates `codes[i]` and `codes[i+1]` — never two (the needle is collapsed too) */
  readonly flags: readonly (0 | 1)[];
  /** the string starts/ends with " " — a ws requirement on the neighbouring gap */
  readonly leadWs: boolean;
  readonly trailWs: boolean;
}

const fusedSeqOf = (collapsed: string): FusedSeq => {
  const codes: number[] = [];
  const flags: (0 | 1)[] = [];
  let pendingWs = false;
  for (let i = 0; i < collapsed.length; i += 1) {
    const code = collapsed.charCodeAt(i);
    if (code === 32) {
      pendingWs = true;
      continue;
    }
    if (codes.length > 0) flags.push(pendingWs ? 1 : 0);
    codes.push(code);
    pendingWs = false;
  }
  return {
    codes,
    flags,
    leadWs: collapsed.charCodeAt(0) === 32,
    trailWs: collapsed.length > 0 && collapsed.charCodeAt(collapsed.length - 1) === 32,
  };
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

/** One fused-pattern element: a code unit plus the gap classes it accepts before it. */
interface FusedElem {
  readonly code: number;
  readonly allowed: number;
}

/**
 * Shift-And over the fused stream: `active`'s bit i is set when the pattern's
 * first i+1 elements match ending at the current element; the top bit firing
 * reports a whole-pattern hit. `padLeft`/`padRight` append wildcard elements —
 * a pattern ending (or starting) inside padding is a truncated match, which is
 * exactly the old context walk's out-of-bounds leniency — EXCEPT the first
 * right-pad slot: it stands just past a real boundary ws, so it enforces the
 * ws class (any code, real class check) — an element may land there only by
 * consuming that ws as its gap. `onEnd` fires with the hit's end rank per hit.
 */
const scanFused = (
  proj: FusedText,
  elems: readonly FusedElem[],
  padLeft: number,
  padRight: number,
  work: MatchWork | undefined,
  onEnd: (endRank: number) => void,
  onRun: (fromRank: number, toRank: number) => void,
): void => {
  // masks: (code, class) → bits of the pattern elements that combination
  // satisfies; clsMask: class → bits of elements accepting it (any code).
  const masks = new Map<number, bigint>();
  const clsMask = [0n, 0n, 0n, 0n];
  let all = 0n;
  for (let i = 0; i < elems.length; i += 1) {
    const bit = 1n << BigInt(i);
    all |= bit;
    const elem = at(elems, i);
    for (let cls = 0; cls < 4; cls += 1) {
      if ((elem.allowed & (1 << cls)) !== 0) {
        const key = elem.code * 4 + cls;
        masks.set(key, (masks.get(key) ?? 0n) | bit);
        clsMask[cls] = at(clsMask, cls) | bit;
      }
    }
  }
  const topBit = 1n << BigInt(elems.length - 1);
  const units = Math.ceil(elems.length / 64);
  const n = proj.codes.length;
  // The first right-pad slot sits where a trailing collapsed " " stands: real
  // text, so the class check still applies; `all` beyond it is true edge.
  const edgeMask = proj.trail === GAP_EDGE ? all : at(clsMask, proj.trail);
  let active = 0n;
  const step = (k: number, mask: bigint): void => {
    active = ((active << 1n) | 1n) & mask;
    if (work !== undefined) work.units += units;
    if ((active & topBit) !== 0n) onEnd(k);
  };
  for (let k = -padLeft; k < 0; k += 1) step(k, all);
  // Uniform runs converge: after `elems.length` steps under one mask the state
  // is that mask's lowest gap-free prefix — the rest of the run reports hits
  // (or not) identically, so a long plateau skips its per-element word ops.
  // The theoretical units are still counted — the bound stays T·⌈L/64⌉.
  let k = 0;
  while (k < n) {
    const key = at(proj.keys, k);
    const mask = masks.get(key) ?? 0n;
    const runEnd = at(proj.nextDiff, k);
    const head = Math.min(runEnd - k, elems.length);
    for (let j = 0; j < head; j += 1) step(k + j, mask);
    k += head;
    if (k < runEnd) {
      const conv = mask & ((~mask & (mask + 1n)) - 1n);
      if (work !== undefined) work.units += units * (runEnd - k);
      // The whole tail fires identically — report it as one range so the
      // caller fills hits in a tight loop instead of per-hit dispatch (D99).
      if ((conv & topBit) !== 0n) onRun(k, runEnd);
      k = runEnd;
      active = conv;
    }
  }
  for (let k2 = n; k2 < n + padRight; k2 += 1) step(k2, k2 === n ? edgeMask : all);
};

/**
 * The hits, lazily: internally a list of endRank RANGES `[e0, e1]` (consecutive
 * hit ends collapse to one pair — a uniform run's ~n hits cost one push), plus
 * an amortized cursor over them. `rankAt`/`endRankAt` resolve the i-th hit's
 * fused ranks on demand — consumers only pay for the hits they actually read,
 * which for a single- or closest-hit verdict is O(#ranges), not O(#hits) (D99).
 */
interface CollapsedHits {
  count: number;
  rankAt(index: number): number;
  endRankAt(index: number): number;
}

/**
 * Every position where the needle hits, exposed as fused start/end ranks — the
 * collapsed bounds context matching needs and `nc[]` resolves on demand. One
 * Shift-And pass, strictly `O(n·⌈m/64⌉)` — self-overlap is preserved ("aa"
 * occurs twice in "aaa"), so disambiguation isn't eaten by overlap. `bounds`
 * (collapsed ranges) filters during emission — out-of-region hits never
 * materialize: a run's in-region sub-interval is two binary searches.
 */
const occurrencesOf = (
  proj: FusedText,
  needle: string,
  bounds: readonly { start: number; end: number }[] | undefined,
  work: MatchWork | undefined,
): CollapsedHits => {
  const seq = fusedSeqOf(needle);
  const m = seq.codes.length;
  const elems: FusedElem[] = [{ code: at(seq.codes, 0), allowed: GAP_ANY }];
  for (let i = 1; i < m; i += 1) {
    elems.push({
      code: at(seq.codes, i),
      allowed: at(seq.flags, i - 1) === 1 ? GAP_WS : GAP_FREE,
    });
  }
  // ranges: flat [e0, e1] pairs of consecutive endRanks; count tracks totals.
  const ranges: number[] = [];
  let count = 0;
  let openE0 = -1;
  let openE1 = -1;
  const flush = (): void => {
    if (openE0 >= 0) ranges.push(openE0, openE1);
    openE0 = -1;
  };
  const emit = (e: number): void => {
    const inRegion =
      bounds === undefined ||
      bounds.some(
        (region) => at(proj.nc, e - (m - 1)) >= region.start && at(proj.nc, e) < region.end,
      );
    if (!inRegion) {
      flush();
      return;
    }
    if (openE0 >= 0 && e === openE1 + 1) openE1 = e;
    else {
      flush();
      openE0 = e;
      openE1 = e;
    }
    count += 1;
  };
  const emitRange = (e0: number, e1: number): void => {
    if (e0 > e1) return;
    flush();
    ranges.push(e0, e1);
    count += e1 - e0 + 1;
  };
  // First index in nc[lo..hi) where `pred(nc[i])` is false — both uses below
  // are monotone in e because nc is sorted.
  const bisect = (lo: number, hi: number, pred: (value: number) => boolean): number => {
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (pred(at(proj.nc, mid))) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  scanFused(proj, elems, 0, 0, work, emit, (from, to) => {
    // Converged run: every end rank from..to-1 is a hit. Without regions it is
    // one range entry; with regions the hit's collapsed span is
    // [nc[e-m+1], nc[e]+1) — monotone in e — so each region contributes a
    // binary-searched sub-interval. Overlapping regions merge so no hit is
    // emitted twice, exactly like the per-hit `some` dedupe.
    if (bounds === undefined) {
      emitRange(from, to - 1);
      return;
    }
    const intervals: number[][] = [];
    for (const region of bounds) {
      // rank index must satisfy nc[r] >= region.start; end rank must satisfy
      // nc[e] + 1 <= region.end, i.e. nc[e] <= region.end - 1.
      const rankLo = bisect(from - (m - 1), to - (m - 1), (v) => v < region.start);
      const eHi = bisect(from, to, (v) => v <= region.end - 1) - 1;
      const eLo = Math.max(from, rankLo + (m - 1));
      if (eLo <= eHi) intervals.push([eLo, eHi]);
    }
    intervals.sort((x, y) => at(x, 0) - at(y, 0));
    for (const interval of intervals) {
      // Sorted intervals may overlap: start each past the last emitted end —
      // ranges are pushed in order, so the tail is the maximum end so far.
      const lastEnd = ranges.length === 0 ? -1 : at(ranges, ranges.length - 1);
      emitRange(Math.max(at(interval, 0), lastEnd + 1), at(interval, 1));
    }
  });
  flush();
  // Cursor over ranges: hit i lives in the first range whose cumulative length
  // covers i. Sequential access (the fitting filter, closestAt) is amortized
  // O(1); a backwards jump resets to the front.
  let cursorRange = 0; // pair index into ranges
  let cursorBase = 0; // hits before the cursor range
  const locate = (i: number): number => {
    if (i < cursorBase) {
      cursorRange = 0;
      cursorBase = 0;
    }
    // No exit condition: the ranges hold exactly `count` hits and callers bound
    // i by `count`, so the walk always returns from inside a range.
    for (;;) {
      const len = at(ranges, cursorRange + 1) - at(ranges, cursorRange) + 1;
      if (i < cursorBase + len) return at(ranges, cursorRange) + (i - cursorBase);
      cursorBase += len;
      cursorRange += 2;
    }
  };
  return {
    count,
    rankAt: (i) => locate(i) - (m - 1),
    endRankAt: locate,
  };
};

/** A raw offset's collapsed bound; out-of-range offsets clamp to the view's ends. */
const collapsedBoundOf = (view: CollapsedText, offset: number): number => {
  const clamped = Math.min(Math.max(offset, 0), view.lengthBeforeI32.length - 1);
  return at(view.lengthBeforeI32, clamped);
};

/**
 * Context predicates over the same fused machinery — the D99-strict version of
 * the old per-candidate walk (which was O(candidates × context)):
 * - `prefixFit(startRank)` — the prefix pattern (needle-side fused elements)
 *   must end one rank before the hit. The junction — the gap between the
 *   prefix's last element and the hit — is checked for EVERY end position,
 *   padding included: a leading boundary ws sits at `gapBefore[0]`, so a
 *   prefix that can't consume it fails there (the walk would hit the ws
 *   position, not the text's start). EDGE is always acceptable to the
 *   junction itself: the text's start can never refute context.
 * - `suffixFit(endRank)` — the mirror image: the FIRST suffix element's gap
 *   requirement is the junction from `exact` (a leading " " needs ws, anything
 *   else rejects a required ws), enforced by `scanFused`'s boundary slot;
 *   `padRight` truncates leniently only past real text.
 * An all-whitespace context is its own junction requirement — checked in O(1).
 */
const contextFits = (
  proj: FusedText,
  prepared: PreparedAnchor,
  work?: MatchWork,
): {
  readonly prefixFit: (startRank: number) => boolean;
  readonly suffixFit: (endRank: number) => boolean;
} => {
  const n = proj.codes.length;
  // gapAfter(k): the gap between fused slot k and k+1 — real classes for k < n,
  // the trailing-ws class at k === n-1, and a true edge (nothing) for k ≥ n.
  const gapAfter = (k: number): number =>
    k + 1 < n ? at(proj.gapBefore, k + 1) : k === n - 1 ? proj.trail : GAP_EDGE;
  const pre = fusedSeqOf(prepared.prefix);
  let prefixFit: (startRank: number) => boolean;
  if (prepared.prefix === "") {
    prefixFit = () => true;
  } else if (pre.codes.length === 0) {
    // The prefix is all whitespace: the gap right before the hit must hold ws.
    prefixFit = (r) => r === 0 || at(proj.gapBefore, r) >= 1;
  } else {
    // fits[r] = 1 iff a prefix-match end makes rank r a valid hit start — a
    // byte table instead of a Set: the adversarial case marks ~n positions.
    const fits = new Uint8Array(n + 1);
    const elems: FusedElem[] = [
      { code: at(pre.codes, 0), allowed: pre.leadWs ? GAP_WS_OR_EDGE : GAP_ANY },
    ];
    // Interior elements also accept EDGE: landing at rank 0 means the
    // predecessor was truncated into padding, so the gap flag can't refute it.
    for (let i = 1; i < pre.codes.length; i += 1) {
      elems.push({
        code: at(pre.codes, i),
        allowed: at(pre.flags, i - 1) === 1 ? GAP_WS_OR_EDGE : GAP_FREE_OR_EDGE,
      });
    }
    const junction = pre.trailWs ? GAP_WS_OR_EDGE : GAP_FREE_OR_EDGE;
    const mark = (e: number): void => {
      // The junction constrains the gap between the prefix's last char and the
      // hit — including when the prefix ended in padding (e === -1, the whole
      // pattern out-of-bounds): the boundary ws at gapBefore[0] is real text
      // and may still refute a junction that forbids it. Ends deeper in
      // padding (e + 1 < 0) can never be a real rank — the typed array just
      // drops them, exactly like the never-queried Set entries they were.
      if (((junction >> gapAfter(e)) & 1) === 1) fits[e + 1] = 1;
    };
    scanFused(proj, elems, elems.length, 0, work, mark, (from, to) => {
      for (let e = from; e < to; e += 1) mark(e);
    });
    prefixFit = (r) => fits[r] === 1;
  }
  const suf = fusedSeqOf(prepared.suffix);
  let suffixFit: (endRank: number) => boolean;
  if (prepared.suffix === "") {
    suffixFit = () => true;
  } else if (suf.codes.length === 0) {
    // The suffix is all whitespace: the gap right after the hit must hold ws.
    suffixFit = (e) => e === n - 1 || gapAfter(e) >= 1;
  } else {
    // starts[s] = 1 iff a suffix match starting at rank s satisfies its
    // trailing " " constraint — the hit queries s = endRank + 1, so the table
    // needs indices 0..n (a start at n means the suffix fell entirely into
    // padding, which is exactly the old walk's out-of-bounds leniency).
    const starts = new Uint8Array(n + 1);
    const elems: FusedElem[] = [
      { code: at(suf.codes, 0), allowed: suf.leadWs ? GAP_WS : GAP_FREE },
    ];
    for (let i = 1; i < suf.codes.length; i += 1) {
      elems.push({
        code: at(suf.codes, i),
        allowed: at(suf.flags, i - 1) === 1 ? GAP_WS : GAP_FREE,
      });
    }
    const trailing = suf.trailWs ? GAP_WS_OR_EDGE : GAP_ANY;
    const mark = (e: number): void => {
      // A trailing " " needs the gap after its last char to hold ws — or to be
      // the text's edge (the walk's out-of-bounds leniency).
      if (((trailing >> gapAfter(e)) & 1) === 1) starts[e - (elems.length - 1)] = 1;
    };
    scanFused(proj, elems, 0, elems.length, work, mark, (from, to) => {
      for (let e = from; e < to; e += 1) mark(e);
    });
    suffixFit = (e) => starts[e + 1] === 1;
  }
  return { prefixFit, suffixFit };
};

/**
 * With several fitting hits, the one whose RAW start is closest to `anchor.start`
 * wins; ties go to the earlier hit (deterministic). `indexAt` maps candidate
 * position → hits index (the fitting table, or identity when all hits fit).
 * Hits arrive in increasing rank, so raw starts increase monotonically — the
 * distance is unimodal and the first non-improving candidate ends the search.
 */
const closestAt = (
  indexAt: (position: number) => number,
  count: number,
  hits: CollapsedHits,
  proj: FusedText,
  start: number,
): number => {
  const rawStartOf = (i: number): number => at(proj.rawStart, hits.rankAt(indexAt(i)));
  let best = 0;
  let bestDist = Math.abs(rawStartOf(0) - start);
  for (let i = 1; i < count; i += 1) {
    const dist = Math.abs(rawStartOf(i) - start);
    if (dist >= bestDist) break;
    bestDist = dist;
    best = i;
  }
  return indexAt(best);
};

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
 * `work` — if given — accumulates the Shift-And word-op count (D99's complexity
 * measure); callers that don't measure pass nothing.
 */
export const matchAnchorInCollapsed = (
  view: CollapsedText,
  anchor: TextAnchor,
  regions?: readonly AnchorRegion[],
  work?: MatchWork,
): AnchorResult => {
  const prepared = preparedOf(anchor);
  const needle = prepared.exact;
  if (needle === "") return { ok: false, reason: "anchor_lost" };
  const proj = view.fused;
  const bounds =
    regions === undefined
      ? undefined
      : regions.map((region) => ({
          start: collapsedBoundOf(view, region.start),
          end: collapsedBoundOf(view, region.end),
        }));
  // Zero regions means no hit can land inside one — the scan is skipped whole.
  if (bounds?.length === 0) return { ok: false, reason: "anchor_lost" };
  const hits = occurrencesOf(proj, needle, bounds, work);
  if (hits.count === 0) return { ok: false, reason: "anchor_lost" };
  const rawRange = (index: number): { start: number; end: number } => ({
    // A hit starts and ends on non-space chars: the raw range is the first
    // char's own span to one past the last char's raw offset.
    start: at(proj.rawStart, hits.rankAt(index)),
    end: at(proj.rawStart, hits.endRankAt(index)) + 1,
  });
  if (hits.count === 1) return { ok: true, ...rawRange(0) };
  const needsContext = prepared.prefix !== "" || prepared.suffix !== "";
  let fitting: Int32Array | undefined;
  let fittingCount = hits.count;
  if (needsContext) {
    const { prefixFit, suffixFit } = contextFits(proj, prepared, work);
    fitting = new Int32Array(hits.count);
    fittingCount = 0;
    for (let i = 0; i < hits.count; i += 1) {
      if (prefixFit(hits.rankAt(i)) && suffixFit(hits.endRankAt(i))) {
        fitting[fittingCount] = i;
        fittingCount += 1;
      }
    }
  }
  if (fittingCount === 0) return { ok: false, reason: "ambiguous" };
  const indexAt =
    fitting === undefined ? (i: number): number => i : (i: number): number => at(fitting, i);
  return {
    ok: true,
    ...rawRange(closestAt(indexAt, fittingCount, hits, proj, anchor.start)),
  };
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
