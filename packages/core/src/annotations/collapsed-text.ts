// This layer: the whitespace-collapsed text domain (D93) — the ONE domain both
// annotation views match in — plus the index map that projects a collapsed
// match back to raw offsets. Pure: no IO, no clock.

/**
 * The whitespace set is exactly the `\s` class the model's `normalizeWhitespace`
 * collapses — space, tab, the line breaks, NBSP, ideographic space, the
 * separators, …; ZWSP (u+200b) is NOT whitespace and compares as a real char.
 * A code-unit check is used instead of a per-char regex so the scan stays cheap
 * on megabyte inputs (D99).
 */
const isWhitespace = (code: number): boolean =>
  code === 32 ||
  (code >= 9 && code <= 13) ||
  code === 160 ||
  code === 5760 ||
  (code >= 8192 && code <= 8202) ||
  code === 8232 ||
  code === 8233 ||
  code === 8239 ||
  code === 8287 ||
  code === 12288 ||
  code === 65279;

/**
 * `text.replace(/\s+/gu, " ")`: runs collapse to one space, edges stay. The
 * anchor's `exact` additionally trims (the model's `node.text` is trimmed, so
 * an untrimmed needle could never hit there) — but `prefix`/`suffix` keep edge
 * whitespace: "先 " asserts whitespace adjacency, not mere proximity.
 */
export const collapseRuns = (text: string): string => text.replace(/\s+/gu, " ");

/** Indexed reads under `noUncheckedIndexedAccess` widen to `| undefined` — callers bound the index. */
const at = <T>(list: ArrayLike<T>, index: number): T => list[index] as T;

/** Gap classes of the fused domain (D99): 0 adjacent, 1 OPTIONAL ws, 2 required ws, 3 no gap (edge). */
export const GAP_EDGE = 3;

/**
 * The fused projection of the collapsed domain (D99): whitespace positions are
 * isolated there, so between two consecutive non-space chars sits at most ONE
 * ws position — each non-space char folds with the class of the gap BEFORE it
 * into one element. `rank`/`endRank` bookkeeping and the Shift-And scan in
 * anchor.ts run on these arrays; boundary whitespace is REAL text: a leading
 * or trailing " " is class 1/2, never the edge.
 */
export interface FusedText {
  /** code unit of the k-th non-space collapsed char (its "rank" is k) */
  readonly codes: Int32Array;
  /** gap class before the k-th non-space char; rank 0's is the LEADING-ws class (or edge) */
  readonly gapBefore: Uint8Array;
  /** `codes[k] * 4 + gapBefore[k]` — the (code, class) pair in one load, so the scan's run detection reads a single array */
  readonly keys: Int32Array;
  /** first index > k whose key differs — `nextDiff[k]` jumps straight past a uniform run, so the scan never walks it (D99) */
  readonly nextDiff: Int32Array;
  /** collapsed index of the k-th non-space char */
  readonly nc: Int32Array;
  /** raw offset of the k-th non-space char */
  readonly rawStart: Int32Array;
  /** gap class after the last rank — the TRAILING-ws class (or edge) */
  readonly trail: number;
}

/**
 * A raw text projected into the collapsed domain, together with the maps that
 * project back:
 * - `spans[i]` is the raw `[start, end)` the i-th collapsed char came from —
 *   a whole whitespace run for the single " ", one code unit otherwise —
 * - `lengthBefore` gives the collapsed length `raw.slice(0, offset)` produces,
 *   so a raw `[start, end)` region reads its collapsed bounds as
 *   `[lengthBefore[start], lengthBefore[end])`.
 * - `optional[i]` marks a whitespace position the needle may ALSO leave
 *   unconsumed (D97): `<br>`/block-enter boundaries match both "" and " ".
 * - `fused` is the same text one level deeper: the non-space chars each paired
 *   with their gap class — the matcher's domain (D99).
 * `spans`/`lengthBefore`/`optional` are the legacy projections, materialized on
 * first access over the typed arrays the builder already writes — the matcher
 * path never pays for the boxed objects.
 */
export interface CollapsedText {
  readonly text: string;
  readonly spans: readonly { readonly start: number; readonly end: number }[];
  readonly lengthBefore: readonly number[];
  /** `lengthBefore` without boxing — the matcher's region clamps read this so a `regions` call never materializes the boxed array */
  readonly lengthBeforeI32: Int32Array;
  readonly optional: readonly boolean[];
  readonly fused: FusedText;
}

/**
 * The domain-building knobs — both are SORTED raw offsets into `raw`:
 * - `breaks` (D97): positions that count as whitespace for matching only —
 *   the `<br>`/block boundaries `bodyMapOf` reports. A break at k is the LAST
 *   collapsed char of `raw.slice(0, k)`: it emits before char k and before
 *   `lengthBefore[k]` is stamped, so a span ending at k covers it while a span
 *   starting at k does not — mirroring the model's enter-only `separateBlock`.
 * - `optional`: positions INSIDE an existing whitespace run that make it a
 *   boundary — the model-side path (`node.text` carries its separators as real
 *   " " chars, and `derive` reports which ones came from `separateBlock`).
 * Every boundary position lands in `optional` of the returned view; a boundary
 * merging into a run marks the run's single " " instead of duplicating it.
 */
interface CollapseOptions {
  readonly breaks?: readonly number[];
  readonly optional?: readonly number[];
}

/**
 * One left→right pass over the raw code units: each whitespace run emits a
 * single " ", anything else passes through unchanged, and each emitted
 * non-space char simultaneously extends the fused projection. No regex runs
 * over the input and no backtracking exists — the pass is strictly O(n).
 * `spans`/`lengthBefore`/`optional` materialize lazily so the per-anchor cost
 * on a megabyte document is a single typed-array pass (D99).
 */
export const collapsedTextOf = (raw: string, options?: CollapseOptions): CollapsedText => {
  const breaks = options?.breaks;
  const marks = options?.optional;
  const cap = raw.length + (breaks?.length ?? 0) + 1;
  // The pass's own bookkeeping is typed arrays; the legacy projections are
  // materialized from them on first read.
  const spanStarts = new Int32Array(cap);
  const spanEnds = new Int32Array(cap);
  const optional8 = new Uint8Array(cap);
  const lengthI32 = new Int32Array(raw.length + 1);
  const codes = new Int32Array(cap);
  const gapBefore = new Uint8Array(cap);
  const keys = new Int32Array(cap);
  const nc = new Int32Array(cap);
  const rawStart = new Int32Array(cap);
  let openIndex = -1; // collapsed index of the open run's " ", -1 when none
  let openGap = 2; // the open run's class: 1 optional, 2 required
  let collapsedLen = 0;
  let ranks = 0;
  const emitBreaks = (limit: number): void => {
    for (;;) {
      const offset = breaks?.[pendingBreak];
      if (offset === undefined || offset > limit) return;
      if (openIndex < 0) {
        openIndex = collapsedLen;
        openGap = 1;
        spanStarts[collapsedLen] = offset;
        optional8[collapsedLen] = 1;
        collapsedLen += 1;
      } else {
        optional8[openIndex] = 1;
        openGap = 1;
      }
      pendingBreak += 1;
    }
  };
  const emitMarks = (limit: number): void => {
    for (;;) {
      const offset = marks?.[pendingMark];
      if (offset === undefined || offset > limit) return;
      if (openIndex >= 0) {
        optional8[openIndex] = 1;
        openGap = 1;
      }
      pendingMark += 1;
    }
  };
  let pendingBreak = 0;
  let pendingMark = 0;
  for (let index = 0; index < raw.length; index += 1) {
    emitBreaks(index);
    lengthI32[index] = collapsedLen;
    const code = raw.charCodeAt(index);
    if (isWhitespace(code)) {
      if (openIndex < 0) {
        openIndex = collapsedLen;
        openGap = 2;
        spanStarts[collapsedLen] = index;
        collapsedLen += 1;
      }
    } else {
      // A closing run fixes its gap class for the char that follows it; absent
      // a run the gap is adjacency — or the text's leading edge at rank 0.
      const gap =
        openIndex >= 0 ? ((spanEnds[openIndex] = index), openGap) : ranks === 0 ? GAP_EDGE : 0;
      openIndex = -1;
      codes[ranks] = code;
      gapBefore[ranks] = gap;
      keys[ranks] = code * 4 + gap;
      nc[ranks] = collapsedLen;
      rawStart[ranks] = index;
      ranks += 1;
      spanStarts[collapsedLen] = index;
      spanEnds[collapsedLen] = index + 1;
      collapsedLen += 1;
    }
    emitMarks(index);
  }
  emitBreaks(raw.length);
  lengthI32[raw.length] = collapsedLen;
  // A run still open at the end is the trailing boundary whitespace.
  const trail = openIndex >= 0 ? ((spanEnds[openIndex] = raw.length), openGap) : GAP_EDGE;
  // One backward pass: nextDiff[k] = first index past k whose key differs —
  // the scan's uniform-run jump. O(n) once, O(1) per run afterwards (D99).
  const nextDiff = new Int32Array(ranks);
  let nextDifferent = ranks;
  for (let k = ranks - 1; k >= 0; k -= 1) {
    if (k + 1 >= ranks || keys[k + 1] !== keys[k]) nextDifferent = k + 1;
    nextDiff[k] = nextDifferent;
  }
  const fused: FusedText = {
    codes: codes.subarray(0, ranks),
    gapBefore: gapBefore.subarray(0, ranks),
    keys: keys.subarray(0, ranks),
    nextDiff,
    nc: nc.subarray(0, ranks),
    rawStart: rawStart.subarray(0, ranks),
    trail,
  };
  let textCache: string | undefined;
  let spansCache: { start: number; end: number }[] | undefined;
  let lengthCache: number[] | undefined;
  let optionalCache: boolean[] | undefined;
  return {
    get text() {
      // The collapsed text is fully determined by the fused projection:
      // a leading " " iff rank 0's gap holds ws (it is never 0 — EDGE stands
      // for no leading ws), one " " per interior ws gap, a trailing " " iff
      // the trailing class holds ws. Lazy: matching never reads `text`, so a
      // megabyte input skips building the second big string (D99).
      if (textCache === undefined) {
        const parts: string[] = [];
        for (let k = 0; k < ranks; k += 1) {
          if (k === 0 ? at(gapBefore, k) === GAP_EDGE : at(gapBefore, k) === 0) {
            parts.push(String.fromCharCode(at(codes, k)));
          } else {
            parts.push(" ", String.fromCharCode(at(codes, k)));
          }
        }
        if (trail !== GAP_EDGE) parts.push(" ");
        textCache = parts.join("");
      }
      return textCache;
    },
    lengthBeforeI32: lengthI32,
    fused,
    get spans() {
      spansCache ??= Array.from({ length: collapsedLen }, (_, i) => ({
        start: at(spanStarts, i),
        end: at(spanEnds, i),
      }));
      return spansCache;
    },
    get lengthBefore() {
      lengthCache ??= Array.from(lengthI32);
      return lengthCache;
    },
    get optional() {
      optionalCache ??= Array.from(optional8.subarray(0, collapsedLen), (flag) => flag === 1);
      return optionalCache;
    },
  };
};
