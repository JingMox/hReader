// This layer: word counting and truncation (the single implementation of the word-split accounting); no normalization, no tag judgment, no DOM traversal.

const WORD_CHARACTER = /[\p{L}\p{N}]/u;
const COMBINING_MARK = /\p{M}/u;
const CJK_CHARACTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * Word-count rule: NFC-normalize first (combining marks don't count separately; NFC/NFD give the same
 * value). A run of `[\p{L}\p{N}]` counts as 1 word; **only** CJK (Han/kana/Hangul, incl. Extension B)
 * counts 1 per character; full-width Latin/Hebrew/Arabic and other non-CJK letters count per run.
 * Hyphens/apostrophes/commas/periods/whitespace are all separators.
 */
export const countWords = (text: string): number => {
  let count = 0;
  let inRun = false;
  for (const character of text.normalize("NFC")) {
    if (COMBINING_MARK.test(character)) {
      continue;
    }
    if (WORD_CHARACTER.test(character)) {
      if (CJK_CHARACTER.test(character)) {
        count += 1;
        inRun = false;
        continue;
      }
      if (!inRun) {
        count += 1;
        inRun = true;
      }
      continue;
    }
    inRun = false;
  }
  return count;
};

/** Code-point length: astral characters (CJK Ext-B, emoji) count as 1, same accounting as the word-count rule. */
const characterCount = (text: string): number => Array.from(text).length;

/** Over the limit, keep the first `limit` code points and end with `…`; whether truncation happened is the caller's statistic. */
export const truncate = (text: string, limit: number): string =>
  characterCount(text) > limit ? `${Array.from(text).slice(0, limit).join("")}…` : text;
