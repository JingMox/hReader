// This layer: the whitespace-collapsed text domain (D93) — the ONE domain both
// annotation views match in — plus the index map that projects a collapsed
// match back to raw offsets. Pure: no IO, no clock.

/**
 * The whitespace set is exactly the `\s` class the model's `normalizeWhitespace`
 * collapses — space, tab, the line breaks, NBSP, ideographic space, the
 * separators, …; ZWSP (u+200b) is NOT whitespace and compares as a real char.
 */
const WHITESPACE = /\s/u;

/**
 * `text.replace(/\s+/gu, " ")`: runs collapse to one space, edges stay. The
 * anchor's `exact` additionally trims (the model's `node.text` is trimmed, so
 * an untrimmed needle could never hit there) — but `prefix`/`suffix` keep edge
 * whitespace: "先 " asserts whitespace adjacency, not mere proximity.
 */
export const collapseRuns = (text: string): string => text.replace(/\s+/gu, " ");

/**
 * A raw text projected into the collapsed domain, together with the map that
 * projects back:
 * - `spans[i]` is the raw `[start, end)` the i-th collapsed char came from —
 *   a whole whitespace run for the single " ", one code unit otherwise —
 * - `lengthBefore` gives the collapsed length `raw.slice(0, offset)` produces,
 *   so a raw `[start, end)` region reads its collapsed bounds as
 *   `[lengthBefore[start], lengthBefore[end])`.
 * - `optional[i]` marks a whitespace position the needle may ALSO leave
 *   unconsumed (D97): `<br>`/block-enter boundaries match both "" and " ".
 */
export interface CollapsedText {
  readonly text: string;
  readonly spans: readonly { readonly start: number; readonly end: number }[];
  readonly lengthBefore: readonly number[];
  readonly optional: readonly boolean[];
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
export interface CollapseOptions {
  readonly breaks?: readonly number[];
  readonly optional?: readonly number[];
}

/**
 * One left→right pass over the raw code units: each whitespace run emits a
 * single " ", anything else passes through unchanged. No regex runs over the
 * input and no backtracking exists — the pass is strictly O(n).
 */
export const collapsedTextOf = (raw: string, options?: CollapseOptions): CollapsedText => {
  const breaks = options?.breaks;
  const marks = options?.optional;
  const chars: string[] = [];
  const spans: { start: number; end: number }[] = [];
  const optional: boolean[] = [];
  const lengthBefore: number[] = new Array<number>(raw.length + 1).fill(0);
  let openSpace: { start: number; end: number } | undefined;
  let openIndex = -1;
  let pendingBreak = 0;
  let pendingMark = 0;
  const emitBreaks = (limit: number): void => {
    for (;;) {
      const at = breaks?.[pendingBreak];
      if (at === undefined || at > limit) return;
      if (openSpace === undefined) {
        openSpace = { start: at, end: at };
        chars.push(" ");
        spans.push(openSpace);
        optional.push(true);
        openIndex = optional.length - 1;
      } else {
        optional[openIndex] = true;
      }
      pendingBreak += 1;
    }
  };
  const emitMarks = (limit: number): void => {
    for (;;) {
      const at = marks?.[pendingMark];
      if (at === undefined || at > limit) return;
      if (openSpace !== undefined) optional[openIndex] = true;
      pendingMark += 1;
    }
  };
  for (let index = 0; index < raw.length; index += 1) {
    emitBreaks(index);
    lengthBefore[index] = chars.length;
    const char = raw.charAt(index);
    if (WHITESPACE.test(char)) {
      if (openSpace === undefined) {
        // The run's end is patched when it closes — a run of one shares the shape.
        openSpace = { start: index, end: index };
        chars.push(" ");
        spans.push(openSpace);
        optional.push(false);
        openIndex = optional.length - 1;
      }
    } else {
      if (openSpace !== undefined) {
        openSpace.end = index;
        openSpace = undefined;
        openIndex = -1;
      }
      chars.push(char);
      spans.push({ start: index, end: index + 1 });
      optional.push(false);
    }
    emitMarks(index);
  }
  emitBreaks(raw.length);
  lengthBefore[raw.length] = chars.length;
  if (openSpace !== undefined) openSpace.end = raw.length;
  return { text: chars.join(""), spans, lengthBefore, optional };
};
