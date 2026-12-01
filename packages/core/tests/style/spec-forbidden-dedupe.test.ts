// This layer: `forbidden` dedup (after folding, equal values keep only the first; the NFC
// form lands on disk) and its effect on lint hit counts.

import { describe, expect, it } from "vitest";

import { lintByStyle } from "../../src/style/lint";
import { parseStyleText } from "../../src/style/spec";

const styleOf = (forbidden: readonly string[]): string =>
  [
    "id: dedupe",
    "description: 去重用。",
    "name: 去重",
    "language_style:",
    "  persona: 只说能核对的话。",
    "  narrative_rules:",
    "    - 一句话只放一个判断。",
    "  vocabulary:",
    "    forbidden:",
    ...forbidden.map((word) => `      - ${word}`),
    "",
  ].join("\n");

const forbiddenOf = (forbidden: readonly string[]): readonly string[] =>
  parseStyleText(styleOf(forbidden), "style.yaml").language.vocabulary.forbidden;

/** The word reported in a hit (not the folded form): that is what the user sees, so after
 * dedup it must still be the original entry from the word table. */
const hitWordsOf = (forbidden: readonly string[], text: string): readonly string[] => {
  const vocabulary = parseStyleText(styleOf(forbidden), "style.yaml").language.vocabulary;
  return lintByStyle([{ id: "p1", tag: "p", text, children: [] }], vocabulary).hits.map(
    (hit) => hit.word,
  );
};

describe("forbidden dedup", () => {
  it("should treat precomposed and decomposed spellings as one word", () => {
    const words = forbiddenOf(["école", "e\u0301cole"]);

    expect(words).toHaveLength(1);
    expect(words[0]).toBe("école");
  });

  it("should keep the first spelling when a word repeats", () => {
    expect(forbiddenOf(["赋能", "赋能", "赋能"])).toHaveLength(1);
  });
});

describe("forbidden dedup · order and hits", () => {
  it("should preserve the original order of distinct words", () => {
    expect(forbiddenOf(["赋能", "助力", "赋能", "一站式解决方案"])).toEqual([
      "赋能",
      "助力",
      "一站式解决方案",
    ]);
  });
});

describe("forbidden dedup · folding rules", () => {
  it("should fold full-width and half-width spellings into one word", () => {
    const words = forbiddenOf(["ＡＢＣ", "abc"]);

    expect(words).toEqual(["ＡＢＣ"]);
    expect(hitWordsOf(words, "abc 是缩写")).toEqual(["ＡＢＣ"]);
  });

  it("should fold case differences into one word", () => {
    const words = forbiddenOf(["Abc", "abc"]);

    expect(words).toEqual(["Abc"]);
    expect(hitWordsOf(words, "ABC 是缩写")).toEqual(["Abc"]);
  });

  it("should fold zero-width characters into one word", () => {
    const words = forbiddenOf(["a\u200Bb", "ab"]);

    expect(words).toEqual(["a\u200Bb"]);
    expect(hitWordsOf(words, "ab 连写")).toEqual(["a\u200Bb"]);
  });
});

describe("forbidden dedup · hit count", () => {
  it("should report one hit per occurrence instead of one per duplicate entry", () => {
    const vocabulary = parseStyleText(styleOf(["赋能", "赋能", "赋能"]), "style.yaml").language
      .vocabulary;
    const report = lintByStyle(
      [{ id: "p1", tag: "p", text: "先赋能再落地。", children: [] }],
      vocabulary,
    );

    expect(report.hits).toHaveLength(1);
  });
});
