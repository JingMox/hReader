// This layer: paragraphs → statistics (sentence-count P75, sentence-length mean, forbidden candidates, content-word top16); doesn't split paragraphs, doesn't assemble styles.

import {
  MAX_FORBIDDEN,
  MAX_PARAGRAPH_SENTENCES,
  MAX_RECOMMENDED,
  MIN_PARAGRAPH_SENTENCES,
} from "./contracts";
import type { ExtractStats } from "./contracts";
import { FILLER_PHRASES, STOPWORD_BIGRAMS } from "./fillers";
import { sentenceCountOf } from "./paragraphs";

const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff]/u;

const P75 = 0.75;

/** Linearly interpolated quantile (not rounded): the caller floors and clamps.
 *
 * @internal Only for the statistics layer and boundary tests (`[]` and single-element arms are unreachable by real input).
 */
export const percentileOf = (sorted: readonly number[], fraction: number): number => {
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lowValue = sorted[lower] ?? 0;
  const highValue = sorted[upper] ?? lowValue;
  return lowValue + (highValue - lowValue) * (position - lower);
};

const totalSentencesOf = (paragraphs: readonly string[]): number =>
  paragraphs.reduce((sum, paragraph) => sum + sentenceCountOf(paragraph), 0);

/**
 * P75 rather than P25 — "max sentences per paragraph" is an upper-bound semantics; the lower quartile
 * would make generated text more fragmented than the corpus. floor after interpolation, then clamp to
 * [2,5] (`spec.ts` only requires a positive integer; the interval is this card's soft constraint).
 */
export const maxParagraphSentencesOf = (paragraphs: readonly string[]): number => {
  const sorted = paragraphs.map(sentenceCountOf).sort((left, right) => left - right);
  const raw = Math.floor(percentileOf(sorted, P75));
  return Math.min(MAX_PARAGRAPH_SENTENCES, Math.max(MIN_PARAGRAPH_SENTENCES, raw));
};

export const averageSentenceCharsOf = (paragraphs: readonly string[]): number => {
  const sentences = totalSentencesOf(paragraphs);
  if (sentences === 0) return 0;
  const chars = paragraphs.reduce((sum, paragraph) => sum + paragraph.length, 0);
  return Math.round(chars / sentences);
};

export const statisticsOf = (paragraphs: readonly string[]): ExtractStats => ({
  paragraphs: paragraphs.length,
  sentences: totalSentencesOf(paragraphs),
  averageSentenceChars: averageSentenceCharsOf(paragraphs),
  maxParagraphSentences: maxParagraphSentencesOf(paragraphs),
});

/** A word the author really used doesn't enter `forbidden` — that would be asking the author to stop writing their own words. */
export const forbiddenPhrasesOf = (corpusText: string): readonly string[] =>
  FILLER_PHRASES.filter((phrase) => !corpusText.includes(phrase)).slice(0, MAX_FORBIDDEN);

const isCjk = (char: string): boolean => CJK_CHAR.test(char);

/** Chinese has no tokenizer: only CJK bigrams are taken; combinations crossing punctuation/scripts are naturally skipped. */
const bigramsOf = (corpusText: string): readonly string[] => {
  const bigrams: string[] = [];
  for (let index = 0; index + 1 < corpusText.length; index += 1) {
    const pair = corpusText.slice(index, index + 2);
    if (isCjk(pair.charAt(0)) && isCjk(pair.charAt(1))) bigrams.push(pair);
  }
  return bigrams;
};

/**
 * Output contract: frequency descending, ties by Unicode code point ascending.
 *
 * @internal Only for unit tests: `sort` only ever compares two different entries — the `left === right`
 * arm is unreachable in real sorting, but "same key → 0" is part of the contract, so it's asserted
 * directly after export.
 */
export const byFrequencyThenCodepoint = (
  left: readonly [string, number],
  right: readonly [string, number],
): number => {
  if (left[1] !== right[1]) return right[1] - left[1];
  if (left[0] === right[0]) return 0;
  return left[0] < right[0] ? -1 : 1;
};

/** Frequency descending, ties by Unicode code point ascending — must produce the same 16 entries on any machine. */
export const recommendedWordsOf = (corpusText: string): readonly string[] => {
  const counts = new Map<string, number>();
  for (const bigram of bigramsOf(corpusText)) {
    if (STOPWORD_BIGRAMS.includes(bigram)) continue;
    counts.set(bigram, (counts.get(bigram) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(byFrequencyThenCodepoint)
    .slice(0, MAX_RECOMMENDED)
    .map(([word]) => word);
};
