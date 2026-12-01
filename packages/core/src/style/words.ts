// This layer: the single job "text → folded string" (NFKC + lowercase + zero-width strip, with code-unit offset mapping); doesn't parse HTML, doesn't match.
// The parse layer (spec.ts's forbidden-word dedup) and the match layer (lint.ts) must share one accounting, so the folding primitive may exist only once:
// written twice, `école`'s two spellings would count as one word on one side and two on the other.

/** Zero-width characters (Cf, incl. U+200B) don't participate in matching: paste pollution shouldn't let a forbidden word slip through. */
const ZERO_WIDTH = /\p{Cf}/u;

export interface Folded {
  /** The normalized text (NFKC + lowercase + zero-width strip): used internally for lookup only. */
  readonly text: string;
  /** The source-code-unit offset for the i-th normalized code unit: hit points map back to source through it. */
  readonly source: readonly number[];
}

/**
 * Fold **code-unit by code-unit** (NFKC may lengthen: `ﬁ` → `fi`): `indexOf` returns code-unit indexes,
 * so source must also be recorded per code unit — otherwise hits before a surrogate pair like emoji
 * shift +1 wholesale.
 */
export const foldOf = (text: string): Folded => {
  const chars: string[] = [];
  const source: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === undefined || ZERO_WIDTH.test(char)) continue;
    for (const folded of char.normalize("NFKC").toLowerCase()) {
      chars.push(folded);
      source.push(index);
    }
  }
  return { text: chars.join(""), source };
};

/** Vocabulary dedup (spec.ts) must share the match accounting, otherwise `école`'s two spellings count as two words and the same hit reports twice. */
export const foldWord = (word: string): string => foldOf(word).text;
