// This layer: the whitespace-collapsed matching domain (D93) — the unit surface
// of `collapsedTextOf` / `collapseRuns` / `matchAnchorInCollapsed` behind the
// shared rule both annotation views use. Cross-view agreement and the raw-offset
// contract are pinned in collapsed-anchor.test.ts.

import { describe, expect, it } from "vitest";

import { matchAnchorInCollapsed, matchAnchorInText } from "../../src/annotations/anchor";
import { collapsedTextOf, collapseRuns } from "../../src/annotations/collapsed-text";
import type { TextAnchor } from "../../src/annotations/model";

const anchorOf = (exact: string, patch: Partial<TextAnchor> = {}): TextAnchor => ({
  exact,
  prefix: "",
  suffix: "",
  start: 0,
  ...patch,
});

describe("collapsedTextOf · the collapsed text domain", () => {
  it("should collapse every whitespace run into one space and keep its raw bounds", () => {
    const view = collapsedTextOf("甲  乙\t\n丙");

    expect(view.text).toBe("甲 乙 丙");
    expect(view.spans).toEqual([
      { start: 0, end: 1 },
      { start: 1, end: 3 },
      { start: 3, end: 4 },
      { start: 4, end: 6 },
      { start: 6, end: 7 },
    ]);
    expect(view.lengthBefore).toEqual([0, 1, 2, 2, 3, 4, 4, 5]);
  });

  it("should treat the model's whole whitespace set as a run — NBSP, ideographic, separators included", () => {
    // The set is exactly the `\s` class `normalizeWhitespace` collapses.
    const view = collapsedTextOf("a\u00a0\u2007\u2003\u2028\u2029\ufeff\u2000\u202fb");

    expect(view.text).toBe("a b");
    expect(view.spans[1]).toEqual({ start: 1, end: 9 });
  });

  it("should not collapse ZWSP — it is not in the model's whitespace set", () => {
    expect(collapsedTextOf("a\u200b b").text).toBe("a\u200b b");
  });

  it("should keep surrogate pairs intact — matching and offsets are code-unit based", () => {
    const view = collapsedTextOf("a😀  b");

    expect(view.text).toBe("a😀 b");
    // Each code unit carries its own span; a matched pair still slices the right raw range.
    expect(view.spans[1]).toEqual({ start: 1, end: 2 });
    expect(view.spans[3]).toEqual({ start: 3, end: 5 });
    expect(matchAnchorInText("a😀  b", anchorOf("a😀 b"))).toEqual({
      ok: true,
      start: 0,
      end: 6,
    });
  });

  it("should produce an empty view for empty input and a lone space for all-whitespace input", () => {
    const empty = collapsedTextOf("");
    expect(empty).toMatchObject({ text: "", spans: [], lengthBefore: [0], optional: [] });
    expect(empty.fused.codes).toHaveLength(0);
    const padded = collapsedTextOf(" \t\n ");

    expect(padded.text).toBe(" ");
    expect(padded.spans).toEqual([{ start: 0, end: 4 }]);
  });
});

describe("collapseRuns · context normalization", () => {
  it("should collapse runs but keep edge whitespace (adjacency is part of the context)", () => {
    expect(collapseRuns("  先  后\t")).toBe(" 先 后 ");
    expect(collapseRuns("")).toBe("");
  });
});

describe("collapsedTextOf · boundary breaks (D97)", () => {
  it("should emit a whitespace position per break while every real character keeps its raw offset", () => {
    const view = collapsedTextOf("第一行第二行", { breaks: [3] });

    expect(view.text).toBe("第一行 第二行");
    // The synthetic space carries a ZERO-WIDTH span: no real byte is claimed by it.
    expect(view.spans).toEqual([
      { start: 0, end: 1 },
      { start: 1, end: 2 },
      { start: 2, end: 3 },
      { start: 3, end: 3 },
      { start: 3, end: 4 },
      { start: 4, end: 5 },
      { start: 5, end: 6 },
    ]);
    expect(view.lengthBefore).toEqual([0, 1, 2, 4, 5, 6, 7]);
  });

  it("should merge a break into an open whitespace run — still a single space", () => {
    // The break sits before, inside, and after real whitespace; the run stays one " ".
    expect(collapsedTextOf("A  B", { breaks: [1] }).text).toBe("A B");
    expect(collapsedTextOf("A  B", { breaks: [2] }).text).toBe("A B");
    expect(collapsedTextOf("A  B", { breaks: [3] }).text).toBe("A B");
  });

  it("should collapse adjacent breaks into one position, like the model's repeated separateBlock", () => {
    const view = collapsedTextOf("AB", { breaks: [1, 1] });

    expect(view.text).toBe("A B");
    expect(view.spans[1]).toEqual({ start: 1, end: 1 });
  });

  it("should count a boundary toward the text ending at its offset, not the one starting there", () => {
    // A break at k is the last collapsed char of raw.slice(0, k): an element's
    // span [s, e) then excludes the separator its own open tag emitted at s but
    // covers a trailing <br> at e — mirroring the model's enter-only rule.
    const view = collapsedTextOf("AB", { breaks: [1] });

    expect(view.lengthBefore).toEqual([0, 2, 3]);
  });

  it("should let a boundary at the very start or end emit the edge space", () => {
    expect(collapsedTextOf("AB", { breaks: [0] }).text).toBe(" AB");
    expect(collapsedTextOf("AB", { breaks: [2] }).text).toBe("AB ");
    expect(collapsedTextOf("AB", { breaks: [0, 2] }).text).toBe(" AB ");
  });

  it("should match an anchor spelled either way across a boundary — it is OPTIONAL whitespace", () => {
    const view = collapsedTextOf("第一行第二行", { breaks: [3] });

    // `optional` marks exactly the break positions: there the haystack matches
    // both "" and a single space, so the annotator's fused spelling and the
    // rendered-whitespace spelling land on the same raw range.
    expect(view.optional).toEqual([false, false, false, true, false, false, false]);
    expect(matchAnchorInCollapsed(view, anchorOf("第一行 第二行"))).toEqual({
      ok: true,
      start: 0,
      end: 6,
    });
    expect(matchAnchorInCollapsed(view, anchorOf("第一行第二行"))).toEqual({
      ok: true,
      start: 0,
      end: 6,
    });
  });

  it("should not let a fused needle skip a plain space — optionality is boundary-only", () => {
    // The " " here is real text, not a boundary: "第一行第二行" must not hit.
    const view = collapsedTextOf("第一行 第二行");

    expect(view.optional).toEqual([false, false, false, false, false, false, false]);
    expect(matchAnchorInCollapsed(view, anchorOf("第一行第二行"))).toEqual({
      ok: false,
      reason: "anchor_lost",
    });
  });

  it("should mark a run that swallowed a break as optional — fused still skips it", () => {
    // "甲 <br> 乙" reads "甲 乙" collapsed; the merged position is both real
    // whitespace AND a boundary, so "" and " " must both match there.
    const view = collapsedTextOf("甲  乙", { breaks: [2] });

    expect(view.optional).toEqual([false, true, false]);
    expect(matchAnchorInCollapsed(view, anchorOf("甲乙"))).toEqual({
      ok: true,
      start: 0,
      end: 4,
    });
    expect(matchAnchorInCollapsed(view, anchorOf("甲 乙"))).toEqual({
      ok: true,
      start: 0,
      end: 4,
    });
  });

  it("should treat `optional` raw offsets as boundary marks on existing runs (the model-side path)", () => {
    // A node.text space marked as a boundary: same matching surface as a break —
    // both spellings hit, and the span keeps covering the real chars.
    const view = collapsedTextOf("第一行 第二行", { optional: [3] });

    expect(view.optional).toEqual([false, false, false, true, false, false, false]);
    expect(matchAnchorInCollapsed(view, anchorOf("第一行第二行"))).toEqual({
      ok: true,
      start: 0,
      end: 7,
    });
    expect(matchAnchorInCollapsed(view, anchorOf("第一行 第二行"))).toEqual({
      ok: true,
      start: 0,
      end: 7,
    });
  });

  it("should ignore an `optional` mark that lands outside whitespace", () => {
    const view = collapsedTextOf("第一行 第二行", { optional: [2, 5] });

    expect(view.optional).toEqual([false, false, false, false, false, false, false]);
  });

  it("should flag every marked run — a later `optional` mark is consumed too", () => {
    const view = collapsedTextOf("a b c", { optional: [1, 3] });

    expect(view.optional).toEqual([false, true, false, true, false]);
    expect(matchAnchorInCollapsed(view, anchorOf("abc"))).toEqual({
      ok: true,
      start: 0,
      end: 5,
    });
  });

  it("should keep a boundary outside the region of the element it precedes", () => {
    const view = collapsedTextOf("甲乙", { breaks: [1] });
    // The separator before "乙" belongs to the preceding text: "乙" alone still
    // lands inside its element's region, but a needle spanning the boundary does not.
    expect(matchAnchorInCollapsed(view, anchorOf("乙"), [{ start: 1, end: 2 }])).toEqual({
      ok: true,
      start: 1,
      end: 2,
    });
    expect(matchAnchorInCollapsed(view, anchorOf("甲 乙"), [{ start: 1, end: 2 }])).toEqual({
      ok: false,
      reason: "anchor_lost",
    });
    expect(matchAnchorInCollapsed(view, anchorOf("甲乙"), [{ start: 1, end: 2 }])).toEqual({
      ok: false,
      reason: "anchor_lost",
    });
    expect(matchAnchorInCollapsed(view, anchorOf("甲乙"), [{ start: 0, end: 2 }])).toEqual({
      ok: true,
      start: 0,
      end: 2,
    });
  });

  it("should map a hit covering a boundary back to the raw span of the real characters", () => {
    const view = collapsedTextOf("AB CD", { breaks: [2] });

    expect(matchAnchorInCollapsed(view, anchorOf("B C"))).toEqual({
      ok: true,
      start: 1,
      end: 4,
    });
    expect(matchAnchorInCollapsed(view, anchorOf("BC"))).toEqual({
      ok: true,
      start: 1,
      end: 4,
    });
  });
});

describe("matchAnchorInCollapsed · closestAt tie-breaking", () => {
  it("should pick the candidate whose raw start is closest to a non-zero recorded start", () => {
    // Two candidates survive context-free disambiguation; the collapsed hits map
    // to raw starts 0 and 4, and the recorded start decides between them.
    const view = collapsedTextOf("ab  ab");

    expect(matchAnchorInCollapsed(view, anchorOf("ab", { start: 3 }))).toEqual({
      ok: true,
      start: 4,
      end: 6,
    });
    expect(matchAnchorInCollapsed(view, anchorOf("ab", { start: 1 }))).toEqual({
      ok: true,
      start: 0,
      end: 2,
    });
  });
});

describe("matchAnchorInCollapsed · region-scoped matching", () => {
  it("should count only occurrences that lie fully inside a region", () => {
    const view = collapsedTextOf("ABxxAB");

    expect(matchAnchorInCollapsed(view, anchorOf("AB"), [{ start: 4, end: 6 }])).toEqual({
      ok: true,
      start: 4,
      end: 6,
    });
    expect(matchAnchorInCollapsed(view, anchorOf("AB"), [{ start: 1, end: 2 }])).toEqual({
      ok: false,
      reason: "anchor_lost",
    });
    expect(matchAnchorInCollapsed(view, anchorOf("AB"), [])).toEqual({
      ok: false,
      reason: "anchor_lost",
    });
  });

  it("should read region bounds in raw offsets even when they straddle a whitespace run", () => {
    // "aa  bb  cc" → collapsed "aa bb cc": region bounds drawn in raw offsets read
    // their collapsed equivalents through the index map — [4,5) is just the first
    // "b", [4,7) adds the whitespace run after it.
    const view = collapsedTextOf("aa  bb  cc");

    expect(matchAnchorInCollapsed(view, anchorOf("b"), [{ start: 4, end: 5 }])).toEqual({
      ok: true,
      start: 4,
      end: 5,
    });
    expect(matchAnchorInCollapsed(view, anchorOf("bb"), [{ start: 4, end: 5 }])).toEqual({
      ok: false,
      reason: "anchor_lost",
    });
    expect(matchAnchorInCollapsed(view, anchorOf("bb"), [{ start: 4, end: 7 }])).toEqual({
      ok: true,
      start: 4,
      end: 6,
    });
    // An interior-space match maps back to every raw run its collapsed chars covered.
    expect(matchAnchorInCollapsed(view, anchorOf("b  c"), [{ start: 4, end: 9 }])).toEqual({
      ok: true,
      start: 5,
      end: 9,
    });
  });
});
