// This layer: corpus → style-product input/output types and this card's cap constants; no logic, no IO.

import type { StyleSpec } from "../contracts";

/** Only affects paragraph splitting (Markdown line blocks vs HTML block elements), not the statistics accounting. */
export type CorpusFormat = "markdown" | "html";

export interface CorpusText {
  readonly format: CorpusFormat;
  readonly text: string;
}

export interface ExtractStyleInput {
  readonly corpus: readonly CorpusText[];
  readonly id: string;
  readonly name: string;
  readonly inheritsVisual: string;
}

/** Statistics return with the product: `--json` passes them through, callers don't recompute (the P75 value is this field). */
export interface ExtractStats {
  readonly paragraphs: number;
  readonly sentences: number;
  readonly averageSentenceChars: number;
  readonly maxParagraphSentences: number;
}

export interface ExtractStyleResult {
  readonly spec: StyleSpec;
  readonly yaml: string;
  readonly stats: ExtractStats;
}

/**
 * Hard caps: `forbidden` 24 entries, `recommended` 16.
 * The statistics layer is backstopped by the filler-table length (exactly 24), so this cap isn't binding
 * yet; the LLM post-process is what really hits it.
 */
export const MAX_FORBIDDEN = 24;

export const MAX_RECOMMENDED = 16;

/** The soft "at most how many sentences" interval: a P75 landing outside clamps to the nearer endpoint. */
export const MIN_PARAGRAPH_SENTENCES = 2;

export const MAX_PARAGRAPH_SENTENCES = 5;
