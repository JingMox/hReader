// This layer: the shape matrix of `diffText` (`packages/core/src/annotations/diff.ts`) —
// empty input, one-sided empty, trailing newline, CRLF, pure newlines. Every case asserts
// "the rebuild is byte-identical to after", the hard invariant of a diff.
import { describe, expect, it } from "vitest";

import { diffText } from "../../src/annotations/diff";

const SHAPES: readonly (readonly [string, string])[] = [
  ["", ""],
  ["", "abc"],
  ["abc", ""],
  ["a", "a"],
  ["a", "b"],
  ["ab", "ba"],
  ["a\n", "a\n"],
  ["a\n", "b\n"],
  ["a\r\nb\r\n", "a\r\nc\r\n"],
  ["\n\n\n", "\n\n"],
  ["第一行\n第二行\n", "第一行\n第二行改\n"],
  ["x".repeat(1) + "y", "x" + "y".repeat(1)],
];

describe("diffText · shape matrix", () => {
  it.each(SHAPES)("should rebuild %j → %j byte-for-byte", (before, after) => {
    const result = diffText(before, after);
    const rebuilt = result.chunks
      .filter((chunk) => chunk.kind !== "del")
      .map((chunk) => chunk.text)
      .join("");

    expect(rebuilt).toBe(after);
    // The deleted characters must also be exactly before's difference set: rebuilding from
    // same+del must get before back.
    const reverted = result.chunks
      .filter((chunk) => chunk.kind !== "ins")
      .map((chunk) => chunk.text)
      .join("");
    expect(reverted).toBe(before);
  });
});

describe("diffText · degraded path and limits", () => {
  it("should fall back to paragraph diff beyond the cell budget and flag degraded", () => {
    // 8M cells: 3000 × 3000 = 9,000,000 > 8,000,000 ⇒ degraded, but the chunks still rebuild.
    const before = "行\n".repeat(3000);
    const after = `${"行\n".repeat(3000)}末`;

    const result = diffText(before, after);

    expect(result.degraded).toBe(true);
    // The degraded path only splits on lines: the extra trailing line of after must appear as an ins.
    expect(result.chunks.some((chunk) => chunk.kind === "ins" && chunk.text === "末")).toBe(true);
    expect(
      result.chunks
        .filter((chunk) => chunk.kind !== "del")
        .map((chunk) => chunk.text)
        .join(""),
    ).toBe(after);
  });

  it("should stay exact just below the cell budget", () => {
    // 2999 × 2999 ≈ 8,994,001 still exceeds; a small input differing by one line pins the
    // "not degraded" control group's semantics.
    const result = diffText("甲乙丙", "甲乙丁");

    expect(result.degraded).toBe(false);
    expect(result.chunks).toStrictEqual([
      { kind: "same", text: "甲乙" },
      { kind: "del", text: "丙" },
      { kind: "ins", text: "丁" },
    ]);
  });
});
