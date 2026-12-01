// This layer: every rule of the stats layer (paragraph splitting, sentence count, P75,
// forbidden/recommended words, YAML shape); the real corpus lives in extract-fixtures.

import { describe, expect, it } from "vitest";

import { extractStyle } from "../../src/style/extract";
import { MAX_FORBIDDEN, MAX_RECOMMENDED } from "../../src/style/extract/contracts";
import { markdownParagraphsOf, sentenceCountOf } from "../../src/style/extract/paragraphs";
import {
  averageSentenceCharsOf,
  byFrequencyThenCodepoint,
  forbiddenPhrasesOf,
  maxParagraphSentencesOf,
  percentileOf,
  recommendedWordsOf,
} from "../../src/style/extract/stats";
import { styleYamlOf } from "../../src/style/extract/yaml";

const STRUCTURAL = [
  "# 标题",
  "",
  "正文一段。",
  "",
  "| a | b |",
  "|---|---|",
  "",
  "---",
  "",
  "```",
  "code()",
  "```",
  "",
  "[ref]: https://example.com",
  "",
  "正文二段。",
].join("\n");

describe("markdownParagraphsOf · structural lines excluded", () => {
  it("should drop headings, tables, rules, fences and reference definitions", () => {
    expect(markdownParagraphsOf(STRUCTURAL)).toEqual(["正文一段。", "正文二段。"]);
  });

  it("should drop lines that are nothing but an html tag", () => {
    // The regex requires the whole line to be just a tag, so the corpus uses "a whole-line
    // tag + text around it": a one-line `<div>noise</div>` next to text does not qualify and
    // cannot hit this branch.
    const text = ['<div class="note">', "", "正文一段。", "", "</div>"].join("\n");

    expect(markdownParagraphsOf(text)).toEqual(["正文一段。"]);
  });

  it("should skip front matter only when it opens the file", () => {
    expect(markdownParagraphsOf("---\ntitle: x\n---\n正文。")).toEqual(["正文。"]);
    expect(markdownParagraphsOf("正文。\n---\n后文。")).toEqual(["正文。", "后文。"]);
  });
});

describe("markdownParagraphsOf · paragraph boundaries", () => {
  it("should split list items into their own paragraphs and strip the markers", () => {
    expect(markdownParagraphsOf("- 第一条\n- 第二条\n1. 第三条")).toEqual([
      "第一条",
      "第二条",
      "第三条",
    ]);
  });

  it("should join soft-wrapped CJK lines without inserting a space", () => {
    expect(markdownParagraphsOf("中文换行\n接得下去")).toEqual(["中文换行接得下去"]);
  });

  it("should keep one space when joining soft-wrapped ASCII words", () => {
    expect(markdownParagraphsOf("hello\nworld")).toEqual(["hello world"]);
  });
});

describe("sentenceCountOf · sentence-end rules", () => {
  it("should count CJK terminators and collapse runs of them", () => {
    expect(sentenceCountOf("一。二！三？！四……")).toBe(4);
  });

  it("should not treat a semicolon as a sentence end", () => {
    expect(sentenceCountOf("先说结论；再说理由。")).toBe(1);
  });

  it("should require whitespace or end-of-line after an ASCII period", () => {
    expect(sentenceCountOf("v1.0.1 发布了。")).toBe(1);
    expect(sentenceCountOf("One. Two.")).toBe(2);
  });

  it("should count a question mark as a sentence end on its own", () => {
    // Regardless of "？" written adjacent to text: a lone "？" must also end a sentence,
    // otherwise the whole paragraph reads as one.
    expect(sentenceCountOf("是？否。")).toBe(2);
  });

  it("should count an exclamation mark as a sentence end on its own", () => {
    expect(sentenceCountOf("走！停。")).toBe(2);
  });

  it("should count an unpunctuated paragraph as one sentence", () => {
    expect(sentenceCountOf("没有句号的一段")).toBe(1);
    expect(sentenceCountOf("   ")).toBe(0);
  });
});

describe("percentileOf · interpolation", () => {
  it("should interpolate between neighbours", () => {
    expect(percentileOf([1, 2, 3, 4], 0.75)).toBe(3.25);
    expect(percentileOf([2], 0.75)).toBe(2);
  });
});

describe("maxParagraphSentencesOf · P75 and clamping", () => {
  it("should take P75, floor it, and clamp into [2,5]", () => {
    // P75 = 3.25 → floor 3 (taking P25 would give 1, the opposite of the "upper bound" meaning).
    expect(maxParagraphSentencesOf(["一。", "一。二。", "一。二。三。", "一。二。三。四。"])).toBe(
      3,
    );
  });

  it("should floor an interpolated P75 that lands on .5", () => {
    // Sentence counts [1,2,5] → position 1.5 → 2 + (5-2)*0.5 = 3.5: floor gives 3, round
    // would give 4.
    expect(maxParagraphSentencesOf(["一。", "一。二。", "一。二。三。四。五。"])).toBe(3);
  });

  it("should clamp a corpus of very short paragraphs up to 2", () => {
    expect(maxParagraphSentencesOf(["一。", "二。"])).toBe(2);
  });

  it("should clamp a corpus of very long paragraphs down to 5", () => {
    const long = "一。二。三。四。五。六。七。八。";
    expect(maxParagraphSentencesOf([long, long])).toBe(5);
  });
});

describe("averageSentenceCharsOf · the mean", () => {
  it("should divide characters by sentence count and round", () => {
    // 8 chars / 2 sentences = 4 (punctuation counts toward sentence length: it takes width
    // on the page).
    expect(averageSentenceCharsOf(["一二。三四五六。"])).toBe(4);
  });

  it("should round an average that lands on .5 up", () => {
    // 5 chars / 1 sentence + 4 chars / 1 sentence = 9 chars over 2 sentences = 4.5: round
    // gives 5, floor would give 4.
    expect(averageSentenceCharsOf(["一二三四。", "一二三。"])).toBe(5);
  });

  it("should return 0 when there is nothing to average", () => {
    expect(averageSentenceCharsOf(["  "])).toBe(0);
  });
});

describe("forbiddenPhrasesOf · zero corpus hits", () => {
  it("should drop phrases the corpus actually uses and keep the table order", () => {
    const phrases = forbiddenPhrasesOf("其实这事儿很简单");
    expect(phrases).not.toContain("其实");
    expect(phrases[0]).toBe("说实话");
  });

  it("should fill exactly the pinned cap when the corpus uses no filler at all", () => {
    // The stats layer is bounded by the filler-phrase table's own length; the LLM append is
    // what really exercises this cap.
    expect(forbiddenPhrasesOf("").length).toBe(MAX_FORBIDDEN);
  });
});

describe("recommendedWordsOf · content-word top16", () => {
  it("should rank by frequency, then by codepoint", () => {
    expect(recommendedWordsOf("必须 必须 文件")).toEqual(["必须", "文件"]);
  });

  it("should order ties by codepoint so every machine agrees", () => {
    // Equal frequency sorts ascending by codepoint: 文 U+6587 < 断 U+65AD, so "文件" comes
    // first regardless of appearance order.
    expect(recommendedWordsOf("文件 断言")).toEqual(["文件", "断言"]);
  });

  it("should order equal-frequency ties by code unit, not by locale collation", () => {
    // "是" (U+662F) has a smaller codepoint than "最" (U+6700), yet ICU collation puts "最"
    // first: the two orderings diverge right here.
    expect(recommendedWordsOf("是最，最是。")).toEqual(["是最", "最是"]);
  });

  it("should drop stopword bigrams and non-CJK pairs", () => {
    expect(recommendedWordsOf("因为 所以 必须 hello")).toEqual(["必须"]);
  });

  it("should cap at 16 entries", () => {
    const wide = Array.from({ length: 30 }, (_, index) =>
      String.fromCharCode(0x4e00 + index * 2),
    ).join("");
    expect(recommendedWordsOf(wide).length).toBe(MAX_RECOMMENDED);
  });
});

const RESULT = extractStyle({
  corpus: [{ format: "markdown", text: "第一段。测试测试。\n\n第二段，换句话说是这样。" }],
  id: "unit-style",
  name: "单测风格",
  inheritsVisual: "atelier-editorial",
});

describe("styleYamlOf · shape", () => {
  it("should quote every scalar and keep a fixed key order", () => {
    const keys = RESULT.yaml
      .split("\n")
      .filter((line) => /^[a-z_]+:/u.test(line))
      .map((line) => line.slice(0, line.indexOf(":")));
    expect(keys).toEqual(["id", "name", "description", "inherits_visual", "language_style"]);
    expect(RESULT.yaml).toContain('id: "unit-style"');
  });

  it("should write an empty examples list explicitly instead of a bare key", () => {
    expect(RESULT.yaml).toContain("  examples: []");
  });

  it("should always produce the deterministic narrative rules template", () => {
    expect(RESULT.spec.language.narrativeRules.length).toBeGreaterThan(0);
    expect(RESULT.spec.language.narrativeRules[0]).toContain("每段控制在");
  });

  it("should keep persona within the 200 character budget", () => {
    expect(RESULT.spec.language.persona.length).toBeLessThanOrEqual(200);
  });
});

describe("byFrequencyThenCodepoint · ordering contract", () => {
  type Entry = readonly [string, number];

  const pair = (left: Entry, right: Entry): readonly [number, number] => [
    byFrequencyThenCodepoint(left, right),
    byFrequencyThenCodepoint(right, left),
  ];

  it("should put the more frequent entry first regardless of codepoint", () => {
    // The comparator returns a difference (`sort` only needs the sign), landing exactly on
    // a frequency gap of 1 between neighbours.
    expect(pair(["最是", 2], ["是最", 3])).toEqual([1, -1]);
  });

  it("should order equal-frequency entries by codepoint", () => {
    // "是" U+662F < "最" U+6700: the opposite of what `localeCompare` yields in some locales.
    expect(pair(["最是", 3], ["是最", 3])).toEqual([1, -1]);
  });

  it("should return 0 for the same entry, so a stable sort keeps it in place", () => {
    expect(byFrequencyThenCodepoint(["同一", 3], ["同一", 3])).toBe(0);
  });
});

describe("styleYamlOf · examples and determinism", () => {
  it("should reject a corpus with no prose at all", () => {
    expect(() =>
      extractStyle({
        corpus: [{ format: "markdown", text: "# 只有标题\n\n```\ncode\n```" }],
        id: "empty-style",
        name: "空",
        inheritsVisual: "atelier-editorial",
      }),
    ).toThrowError(/没有可统计的正文段落/u);
  });

  it("should be stable across runs (same corpus, same bytes)", () => {
    expect(styleYamlOf(RESULT.spec)).toBe(RESULT.yaml);
  });
});
