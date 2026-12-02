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
 */
export const collapsedTextOf = (raw: string): CollapsedText => {
  const chars: string[] = [];
  const spans: { start: number; end: number }[] = [];
  const lengthBefore: number[] = new Array<number>(raw.length + 1).fill(0);
  let openSpace: { start: number; end: number } | undefined;
  for (let index = 0; index < raw.length; index += 1) {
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
  lengthBefore[raw.length] = chars.length;
  if (openSpace !== undefined) openSpace.end = raw.length;
  return { text: chars.join(""), spans, lengthBefore };
};
