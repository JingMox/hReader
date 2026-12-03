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
 */
export interface CollapsedText {
  readonly text: string;
  readonly spans: readonly { readonly start: number; readonly end: number }[];
  readonly lengthBefore: readonly number[];
}

/**
 * One left→right pass over the raw code units: each whitespace run emits a
 * single " ", anything else passes through unchanged. No regex runs over the
 * input and no backtracking exists — the pass is strictly O(n).
 *
 * `breaks` (D97): SORTED raw offsets that count as whitespace positions for
 * matching only — the `<br>`/block boundaries `bodyMapOf` reports. A break at
 * k is the LAST collapsed char of `raw.slice(0, k)`: it emits before char k and
 * before `lengthBefore[k]` is stamped, so a span ending at k covers it while a
 * span starting at k does not — mirroring the model's enter-only `separateBlock`.
 * Inside an open whitespace run a break merges into the run's single " "; alone
 * it emits a " " whose span is the zero-width `{k, k}` — no real char is claimed.
 */
export const collapsedTextOf = (raw: string, breaks?: readonly number[]): CollapsedText => {
  const chars: string[] = [];
  const spans: { start: number; end: number }[] = [];
  const lengthBefore: number[] = new Array<number>(raw.length + 1).fill(0);
  let openSpace: { start: number; end: number } | undefined;
  let pendingBreak = 0;
  const emitBreaks = (limit: number): void => {
    for (;;) {
      const at = breaks?.[pendingBreak];
      if (at === undefined || at > limit) return;
      if (openSpace === undefined) {
        openSpace = { start: at, end: at };
        chars.push(" ");
        spans.push(openSpace);
      }
      pendingBreak += 1;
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
      }
    } else {
      if (openSpace !== undefined) {
        openSpace.end = index;
        openSpace = undefined;
      }
      chars.push(char);
      spans.push({ start: index, end: index + 1 });
    }
  }
  emitBreaks(raw.length);
  lengthBefore[raw.length] = chars.length;
  if (openSpace !== undefined) openSpace.end = raw.length;
  return { text: chars.join(""), spans, lengthBefore };
};
