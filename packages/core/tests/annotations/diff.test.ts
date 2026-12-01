// Covers `annotations/diff.ts`: the character-level diff and both sides of the
// 20 000 limit. The absolute cost bound of the degraded path lives in
// tests/perf/annotations-diff.perf.test.ts (it false-reds under coverage
// instrumentation). `degraded` alone exposes which algorithm ran — the chunks
// cannot tell.

import { describe, expect, it } from "vitest";

import { diffText, DIFF_CHAR_LIMIT, type TextChunk } from "../../src/annotations/diff";

const kindsOf = (chunks: readonly TextChunk[]): string[] =>
  chunks.map((chunk) => `${chunk.kind}:${chunk.text}`);

describe("diffText · seven shapes", () => {
  it("should yield one same chunk for identical input", () => {
    expect(diffText("同一段文字", "同一段文字")).toEqual({
      chunks: [{ kind: "same", text: "同一段文字" }],
      degraded: false,
    });
  });

  it("should mark a pure insertion in the middle", () => {
    expect(kindsOf(diffText("abcd", "abXYcd").chunks)).toEqual(["same:ab", "ins:XY", "same:cd"]);
  });

  it("should mark a pure deletion in the middle", () => {
    expect(kindsOf(diffText("abXYcd", "abcd").chunks)).toEqual(["same:ab", "del:XY", "same:cd"]);
  });

  it("should emit a del/ins pair for a replacement", () => {
    const result = diffText("旧句子", "新句子");

    expect(kindsOf(result.chunks)).toEqual(["del:旧", "ins:新", "same:句子"]);
    expect(result.degraded).toBe(false);
  });

  it("should handle an empty side without emitting zero-length chunks", () => {
    expect(kindsOf(diffText("", "新增").chunks)).toEqual(["ins:新增"]);
    expect(kindsOf(diffText("删除", "").chunks)).toEqual(["del:删除"]);
  });

  it("should keep newlines inside chunks across lines", () => {
    const result = diffText("alpha\nbeta", "alpha\nBETA");

    expect(kindsOf(result.chunks)).toEqual(["same:alpha\n", "del:beta", "ins:BETA"]);
    expect(result.chunks.every((chunk) => chunk.text !== "")).toBe(true);
  });

  it("should diff non-ASCII text by code unit without mangling it", () => {
    expect(kindsOf(diffText("café", "cafè").chunks)).toEqual(["same:caf", "del:é", "ins:è"]);
  });
});

const long = "a".repeat(DIFF_CHAR_LIMIT);
const longer = "a".repeat(DIFF_CHAR_LIMIT + 1);

describe("diffText · 20 000 character limit", () => {
  it("should pin the limit at exactly 20 000", () => {
    expect(DIFF_CHAR_LIMIT).toBe(20_000);
  });

  it("should still run the character-level algorithm at 19 999", () => {
    const result = diffText(long.slice(0, DIFF_CHAR_LIMIT - 1), "b");

    expect(result.degraded).toBe(false);
    expect(result.chunks).toEqual([
      { kind: "del", text: long.slice(0, DIFF_CHAR_LIMIT - 1) },
      { kind: "ins", text: "b" },
    ]);
  });

  it("should not degrade at exactly 20 000", () => {
    expect(diffText(long, "b").degraded).toBe(false);
  });
});

describe("diffText · degradation past the limits", () => {
  it("should degrade a single-sided 20k edit (char gate is per side)", () => {
    // One side past 20 000 degrades: `tooLong` looks at each side's own length, not the sum.
    const result = diffText(longer, "b");

    expect(result.degraded).toBe(true);
    expect(result.chunks.map((chunk) => chunk.kind)).toEqual(["del", "ins"]);
  });

  it("should degrade on the cell budget while both sides stay under 20 000", () => {
    // 3 000 × 3 000 → (3001)² = 9 006 001 > 8M; both sides stay far below the char gate, so
    // only the cell gate can trip.
    const result = diffText("x".repeat(3_000), "y".repeat(3_000));

    expect(result.degraded).toBe(true);
    expect(result.chunks.map((chunk) => chunk.kind)).toEqual(["del", "ins"]);
  });

  it("should degrade once (n+1)*(m+1) crosses 8M cells", () => {
    const wide = "x".repeat(4_000_000);
    const result = diffText(wide, "y");

    expect(result.degraded).toBe(true);
    expect(result.chunks.map((chunk) => chunk.kind)).toEqual(["del", "ins"]);
  });
});

describe("diffText · backfill branches", () => {
  it("should prefer a pure insertion when it keeps more characters", () => {
    expect(diffText("b", "ab")).toEqual({
      chunks: [
        { kind: "ins", text: "a" },
        { kind: "same", text: "b" },
      ],
      degraded: false,
    });
  });

  it("should keep equal paragraphs as same in the degraded path", () => {
    const line = "重复行\n";
    const before = `${line}${"a".repeat(20_001)}`;
    const after = `${line}${"b".repeat(20_001)}`;
    const result = diffText(before, after);

    expect(result.degraded).toBe(true);
    expect(result.chunks[0]).toEqual({ kind: "same", text: line });
    expect(kindsOf(result.chunks)).toContain("del:" + "a".repeat(20_001));
  });
});
