// This layer: statistics → `StyleSpec` (the deterministic template of the pure-statistics version); doesn't compute statistics, doesn't serialize YAML.

import type { StyleSpec } from "../contracts";
import type { ExtractStats, ExtractStyleInput } from "./contracts";

/** At most three common words are named in the template: more would break `persona`'s 200-char cap. */
const TOP_WORDS = 3;

/** At most five forbidden words named in `narrative_rules`: a single rule must stay within 120 chars. */
const RULE_WORDS = 5;

const wordsOf = (words: readonly string[]): string => words.slice(0, TOP_WORDS).join("、");

/** Every section is a fixed-length template, at most 100 chars (the 200-char cap holds structurally — no truncation needed). */
const personaOf = (stats: ExtractStats, recommended: readonly string[]): string => {
  const head = `以 ${String(stats.averageSentenceChars)} 字左右的句子写作，每段不超过 ${String(stats.maxParagraphSentences)} 句`;
  const tail = recommended.length === 0 ? "" : `，常用词：${wordsOf(recommended)}`;
  return `${head}${tail}。`;
};

const narrativeRulesOf = (stats: ExtractStats, forbidden: readonly string[]): readonly string[] => {
  const rules = [`每段控制在 ${String(stats.maxParagraphSentences)} 句以内`];
  if (forbidden.length > 0) rules.push(`避免使用：${forbidden.slice(0, RULE_WORDS).join("、")}`);
  rules.push(`单句控制在 ${String(stats.averageSentenceChars)} 字左右`);
  return rules;
};

const descriptionOf = (input: ExtractStyleInput, stats: ExtractStats): string =>
  `由 ${String(input.corpus.length)} 篇语料统计生成：${String(stats.paragraphs)} 个段落、` +
  `${String(stats.sentences)} 句，平均句长 ${String(stats.averageSentenceChars)} 字。`;

/** @internal Only for extract itself and compose-boundary tests; the public entry is `extractStyle`. */
export const styleSpecOf = (
  input: ExtractStyleInput,
  stats: ExtractStats,
  forbidden: readonly string[],
  recommended: readonly string[],
): StyleSpec => ({
  id: input.id,
  name: input.name,
  description: descriptionOf(input, stats),
  inheritsVisual: input.inheritsVisual,
  language: {
    persona: personaOf(stats, recommended),
    narrativeRules: narrativeRulesOf(stats, forbidden),
    rhythm: {
      maxParagraphSentences: stats.maxParagraphSentences,
      style: `平均句长约 ${String(stats.averageSentenceChars)} 字`,
    },
    vocabulary: { forbidden, recommended },
    // The pure-statistics version can't produce positive/negative examples: the LLM path fills `examples`.
    examples: [],
  },
});
