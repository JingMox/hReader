// This layer: `PromptInput` → prompt text (fixed key order and concatenation order, no clock/env/random reads); doesn't parse responses, doesn't touch the network.

import { MAX_FORBIDDEN } from "../contracts";
import type { CorpusText, ExtractStats } from "../contracts";
import { PROMPT_MAX_CORPUS_BYTES } from "./port";
import type { Dropped } from "./suggest";

export interface PromptInput {
  readonly stats: ExtractStats;
  readonly corpus: readonly CorpusText[];
}

/** A corpus block and its truncation record: truncation must be visible — otherwise the model gets half an article believing it read the whole. */
export interface CorpusBlock {
  readonly text: string;
  readonly dropped: readonly Dropped[];
}

const textBytesOf = (text: string): number => new TextEncoder().encode(text).length;

/** Truncate by code point (not UTF-16 code units: cutting inside a surrogate pair produces half a character). */
const truncateToBytes = (text: string, limit: number): string => {
  if (textBytesOf(text) <= limit) return text;
  let kept = "";
  let used = 0;
  for (const char of text) {
    const size = textBytesOf(char);
    if (used + size > limit) break;
    kept += char;
    used += size;
  }
  return kept;
};

/**
 * Corpus concatenates in document order (blank line between documents), truncates past
 * `PROMPT_MAX_CORPUS_BYTES` with one `too_long` recorded. Truncation means "tail dropped", not "a slice
 * of each": the model writes a persona from it — a complete first half is more accurate than a pile of
 * fragments.
 */
export const corpusBlockOf = (corpus: readonly CorpusText[]): CorpusBlock => {
  const joined = corpus.map((doc) => doc.text).join("\n\n");
  const text = truncateToBytes(joined, PROMPT_MAX_CORPUS_BYTES);
  return text === joined
    ? { text, dropped: [] }
    : { text, dropped: [{ field: "corpus", reason: "too_long" }] };
};

const statLinesOf = (stats: ExtractStats): readonly string[] => [
  `- 段落数：${String(stats.paragraphs)}`,
  `- 句数：${String(stats.sentences)}`,
  `- 平均句长：${String(stats.averageSentenceChars)} 字`,
  `- 每段句数上限：${String(stats.maxParagraphSentences)} 句（统计值，权威，不要在你的响应里给这个字段）`,
];

const SPEC_LINES = [
  "只输出一个 JSON 对象，不要 markdown 代码块，不要解释。允许的键：",
  '- "persona"：字符串，≤200 字，描述这位作者怎么说话。',
  '- "narrative_rules"：字符串数组，1..6 条，每条 ≤120 字，写成可执行的规则。',
  '- "rhythm_style"：字符串，≤120 字，描述句子节奏。',
  '- "examples"：数组，≤2 组，每项 {"bad": 字符串, "good": 字符串}。',
  `- "forbidden"：字符串数组，≤${String(MAX_FORBIDDEN)} 条，只放"这位作者不说的套话"，不要放他常用的词。`,
];

/**
 * The same `PromptInput` must give the same byte string: pure string concatenation — no time, no
 * randomness, no env vars; array order is corpus order; statistics land via `String()`.
 */
export const promptOf = (input: PromptInput): string => {
  const { text } = corpusBlockOf(input.corpus);
  return [
    "你是中文写作风格分析器。下面给出一份统计结果和对应的语料，请归纳这位作者的写作风格。",
    "",
    "【统计结果】",
    ...statLinesOf(input.stats),
    "",
    "【语料】",
    "<<<",
    text,
    ">>>",
    "",
    ...SPEC_LINES,
  ].join("\n");
};
