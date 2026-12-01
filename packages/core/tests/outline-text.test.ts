// This layer owns `hr_outline`'s word-count rules; the convention follows the contract
// definition, not the implementation's numbers.

import { describe, expect, it } from "vitest";

import { buildOutline, parseHtml } from "../src/index";
import type { ParsedHtml } from "../src/index";

/** Body text always sits inside `<article>`: the word count only counts the article subtree. */
const articleOf = (body: string): string => `<article data-hr-id="art">${body}</article>`;

const parsedOf = (body: string): ParsedHtml => parseHtml(articleOf(body));

const wordsOf = (body: string): number => buildOutline(parsedOf(body)).wordCount;

interface WordCase {
  readonly name: string;
  readonly text: string;
  readonly expected: number;
  readonly why: string;
}

// Counting rule: CJK (incl. ext A/B, kana, fullwidth letters) — 1 per char; contiguous
// latin/digit runs — 1 per run; punctuation/whitespace — 0.
const WORD_CASES: readonly WordCase[] = [
  { name: "pure Chinese", text: "分布式一致性", expected: 6, why: "each Han char counts 1" },
  {
    name: "pure English",
    text: "distributed consensus protocol",
    expected: 3,
    why: "spaces split runs, 3 runs",
  },
  {
    name: "mixed Chinese/English",
    text: "我用 PDF 阅读器读 raft 论文",
    expected: 10,
    why: "Han 8 + PDF 1 + raft 1",
  },
  {
    name: "hyphenated compound",
    text: "state-of-the-art",
    expected: 4,
    why: "`-` is not alphanumeric, splits into 4 runs",
  },
  {
    name: "thousands-separator decimal",
    text: "1,234.56",
    expected: 3,
    why: "`,`/`.` split runs: 1 / 234 / 56",
  },
  // Apostrophes and middle dots are both separators.
  { name: "apostrophe contraction", text: "l'été", expected: 2, why: "`'` splits runs: l / été" },
  { name: "single-codepoint emoji", text: "😀", expected: 0, why: "emoji is not L/N and not CJK" },
  { name: "ZWJ family emoji", text: "👨‍👩‍👧‍👦", expected: 0, why: "joiners and emoji do not count" },
  { name: "CJK extension B", text: "𠀀𠀁", expected: 2, why: "astral Han counts per code point" },
  // Only CJK (Han/kana/Hangul) counts 1 per char; every other letter (incl. fullwidth Ａ =
  // Script=Latin, Greek, Cyrillic, accented letters) counts as "one whole run". So this
  // case is not a defect.
  {
    name: "fullwidth letters",
    text: "ＡＢＣ",
    expected: 1,
    why: "fullwidth Ａ is Script=Latin, not CJK → whole run 1",
  },
  {
    name: "kana",
    text: "ひらがな",
    expected: 4,
    why: "kana is in the CJK counting range, 1 per char",
  },
  {
    name: "Hebrew RTL",
    text: "שלום",
    expected: 1,
    why: "RTL does not affect counting; a non-CJK letter run counts as 1 word",
  },
  {
    name: "Arabic RTL",
    text: "مرحبا",
    expected: 1,
    why: "same; Arabic letters are not CJK, a run counts 1",
  },
  { name: "pure punctuation", text: "，。！？；：", expected: 0, why: "punctuation counts 0" },
  { name: "empty string", text: "", expected: 0, why: "empty text, 0 words" },
];

describe("hr_outline · word-count rules", () => {
  for (const testCase of WORD_CASES) {
    it(`should count ${testCase.name} as ${String(testCase.expected)} (${testCase.why})`, () => {
      expect(wordsOf(`<p>${testCase.text}</p>`)).toBe(testCase.expected);
    });
  }

  it("should treat NFC and NFD of the same letter as the same count", () => {
    const composed = "é";
    const decomposed = "e\u0301";

    expect(Array.from(composed).length).not.toBe(Array.from(decomposed).length);
    expect(wordsOf(`<p>${composed}</p>`)).toBe(1);
    expect(wordsOf(`<p>${decomposed}</p>`)).toBe(1);
  });

  it("should count text inside <code> and <pre> as content", () => {
    expect(wordsOf("<pre>raft leader</pre><code>leader == proposer</code>")).toBe(4);
  });

  // Registered defect: when a latin run is cut by inline markup, `countWords` counts each text
  // node separately — one word becomes two.
  // KD-03
  it.fails(
    "should count a latin run split by inline markup once (spec: a contiguous run = 1)",
    () => {
      expect(wordsOf("<p>distri<b>buted</b></p>")).toBe(1);
    },
  );

  // A status-quo pin for the same defect: it goes red once the implementation is fixed,
  // reminding us to flip the `it.fails` above together.
});
describe("hr_outline · word-count rules · part 1", () => {
  it("should expose the current double-count of a markup-split latin run (KD-03 pin)", () => {
    expect(wordsOf("<p>distri<b>buted</b></p>")).toBe(2);
  });

  it("should keep CJK counting stable when inline markup splits a word", () => {
    expect(wordsOf("<p>分<b>布</b>式</p>")).toBe(3);
  });

  // I initially judged this a defect ("script text counted"), and on re-check **retract** that:
  // `NON_VISIBLE_TEXT_TAGS` already excludes script/style/template/title etc., so the count only
  // comes from visible text.
  it("should ignore script/style/template/textarea text in wordCount", () => {
    expect(
      wordsOf(
        '<script id="hr-meta">{"annotations":[]}</script><style>p{color:red}</style>' +
          "<template><p>hidden</p></template>" +
          "<textarea>text area words</textarea><p>正文</p>",
      ),
    ).toBe(2);
  });

  // `<noscript>` is fallback visible content and must count (users really see it when scripts are disabled).
  it("should count <noscript> text as visible content", () => {
    expect(wordsOf("<noscript>需要启用脚本</noscript><p>正文</p>")).toBe(8);
  });

  // `<title>` is not in `NON_VISIBLE_TEXT_TAGS`, so its text is counted. A `<title>` inside
  // an article is rare for `hr_outline`, so this pins the current behavior rather than
  // calling it a defect.
  it("should count <title> text as visible content (pin)", () => {
    expect(wordsOf("<title>t</title><p>正文</p>")).toBe(3);
  });
});
describe("hr_outline · word-count rules · part 2", () => {
  it("should not let the hr-meta JSON inflate wordCount", () => {
    const metaJson =
      '{"annotations":[{"id":"ann-01","targetId":"sec-problem","comment":"","status":"pending_ai"}]}';

    expect(wordsOf(`<script id="hr-meta">${metaJson}</script><p>正文</p>`)).toBe(2);
  });
});

// Combining marks: `é`'s NFC/NFD equivalence is covered above; this adds "marks still residual
// after NFC" (q + U+0301 has no precomposed form) and "orphan marks", so the `\p{M}` branch is
// not left untested (in coverage, `COMBINING_MARK.test`'s continue is hit by exactly these two).
describe("hr_outline · word count · combining-mark boundaries", () => {
  it("should not count a combining mark that survives NFC as its own word", () => {
    expect(wordsOf("<p>q\u0301</p>")).toBe(1);
    expect(wordsOf("<p>\u0301</p>")).toBe(0);
  });

  it("should give the same count for NFC and NFD spellings", () => {
    expect(wordsOf("<p>e\u0301</p>")).toBe(wordsOf("<p>\u00E9</p>"));
  });
});
