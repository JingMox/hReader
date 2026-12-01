// This layer: corpus → `style.yaml` pure-statistics path (split → stats → compose → serialize → self-verify); no network, no io.

import { HrError } from "../../hr-error";
import { parseStyleText } from "../spec";

import { styleSpecOf } from "./compose";
import type { ExtractStyleInput, ExtractStyleResult } from "./contracts";
import { mergeSuggestions } from "./llm/merge";
import type { LlmPort } from "./llm/port";
import { promptOf } from "./llm/prompt";
import { llmUsableOf, suggestionsOf } from "./llm/suggest";
import type { Dropped } from "./llm/suggest";
import { paragraphTextsOf } from "./paragraphs";
import { forbiddenPhrasesOf, recommendedWordsOf, statisticsOf } from "./stats";
import { styleYamlOf } from "./yaml";

export type {
  CorpusFormat,
  CorpusText,
  ExtractStats,
  ExtractStyleInput,
  ExtractStyleResult,
} from "./contracts";
export { PROMPT_MAX_CORPUS_BYTES } from "./llm/port";
export type { LlmPort } from "./llm/port";
export { corpusBlockOf, promptOf } from "./llm/prompt";
export type { CorpusBlock, PromptInput } from "./llm/prompt";
export { llmUsableOf, suggestionsOf } from "./llm/suggest";
export type { Dropped, DroppedReason, Suggestions } from "./llm/suggest";
export { mergeSuggestions } from "./llm/merge";

/**
 * The product must pass `parseStyleText`: tests asserting "the extracted YAML can be read back by
 * `loadStyle`" rely on exactly this step — a serialization mistake surfaces here on the spot, not when
 * the user runs `hr style`.
 */
export const extractStyle = (input: ExtractStyleInput): ExtractStyleResult => {
  const paragraphs = paragraphTextsOf(input.corpus);
  if (paragraphs.length === 0) {
    throw new HrError("invalid_input", "语料里没有可统计的正文段落（标题、代码块、表格不算段落）");
  }
  const stats = statisticsOf(paragraphs);
  const corpusText = paragraphs.join("\n");
  const forbidden = forbiddenPhrasesOf(corpusText);
  const recommended = recommendedWordsOf(corpusText);
  const yaml = styleYamlOf(styleSpecOf(input, stats, forbidden, recommended));
  return { spec: parseStyleText(yaml, input.id), yaml, stats };
};

/** The LLM composition layer's input: corpus and meta same as `ExtractStyleInput`; only the transport is extra (implementation belongs to CLI). */
export interface ExtractStyleLlmInput extends ExtractStyleInput {
  readonly llm: LlmPort;
}

/** `spec`/`yaml` already include suggestions; `dropped` is the per-item fact of unadopted model-response items (for `--json` pass-through). */
export interface ExtractStyleLlmResult extends ExtractStyleResult {
  readonly dropped: readonly Dropped[];
}

/** Only the first 3: a whole response's dropped items can number in the dozens — stuffing them all into the message would grow the error line into a log. */
const droppedSummaryOf = (dropped: readonly Dropped[]): string =>
  dropped.length === 0
    ? "响应里没有可用的字段"
    : dropped
        .slice(0, 3)
        .map((item) => `${item.field}: ${item.reason}`)
        .join("；");

/**
 * Pure statistics → prompt → one completion → suggestions → merge → re-serialize → read-back verify.
 * Unusable suggestions fail the whole thing (R23): a half-statistics half-model product is harder to
 * debug than one clear failure. `stats` passes the statistics layer's result through verbatim — the LLM
 * participates in no statistics accounting.
 */
export const extractStyleWithLlm = async (
  input: ExtractStyleLlmInput,
): Promise<ExtractStyleLlmResult> => {
  const stat = extractStyle(input);
  const raw = await input.llm.complete(promptOf({ stats: stat.stats, corpus: input.corpus }));
  const parsed = suggestionsOf(raw);
  if (!llmUsableOf(parsed.suggestions)) {
    throw new HrError(
      "llm_failure",
      `模型没有返回可用的风格建议（${droppedSummaryOf(parsed.dropped)}）`,
    );
  }
  const merged = mergeSuggestions(stat.spec, parsed.suggestions, parsed.dropped);
  const yaml = styleYamlOf(merged.spec);
  return { spec: parseStyleText(yaml, input.id), yaml, stats: stat.stats, dropped: merged.dropped };
};
