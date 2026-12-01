// This layer: statistics-authoritative `StyleSpec` + model suggestions → merged `StyleSpec` (numbers and recommended words never touched); doesn't validate, doesn't serialize.

import type { LanguageSpec, StyleSpec } from "../../contracts";
import { MAX_FORBIDDEN } from "../contracts";
import type { Dropped, Suggestions } from "./suggest";

/** Compare and store in NFC uniformly, otherwise `é`'s two encodings stand side by side and "deduped" wasn't; full-width `，` and ASCII `,` are not unified (different semantics). */
const nfcOf = (text: string): string => text.normalize("NFC");

/**
 * Statistics-hit entries first, appends in response order, first occurrence wins. The total shares the
 * statistics layer's 24 entries; once full, no more appends and one aggregated `too_long` is recorded —
 * no silent truncation, the user can see squeezed-out suggestions in `--json`.
 */
const forbiddenOf = (
  stat: readonly string[],
  extra: readonly string[],
  dropped: Dropped[],
): readonly string[] => {
  const seen = new Set(stat.map(nfcOf));
  const merged = stat.map(nfcOf);
  let overflowed = false;
  for (const candidate of extra) {
    const word = nfcOf(candidate);
    if (seen.has(word)) continue;
    seen.add(word);
    if (merged.length >= MAX_FORBIDDEN) {
      overflowed = true;
      continue;
    }
    merged.push(word);
  }
  if (overflowed) dropped.push({ field: "forbidden", reason: "too_long" });
  return merged;
};

/** Empty arrays/absent fields all fall back to the statistics version: an empty `narrative_rules` would be refused by strict validation (R7), and wiping `examples` is a pure loss. */
const firstNonEmpty = <T>(
  candidate: readonly T[] | undefined,
  fallback: readonly T[],
): readonly T[] => (candidate === undefined || candidate.length === 0 ? fallback : candidate);

const languageOf = (
  stat: LanguageSpec,
  suggestions: Suggestions,
  dropped: Dropped[],
): LanguageSpec => ({
  persona: suggestions.persona ?? stat.persona,
  narrativeRules: firstNonEmpty(suggestions.narrativeRules, stat.narrativeRules),
  rhythm: {
    // The sentence cap only takes the statistics value; the model's same-named field was already dropped as `not_owned` in `suggestionsOf`.
    maxParagraphSentences: stat.rhythm.maxParagraphSentences,
    style: suggestions.rhythmStyle ?? stat.rhythm.style,
  },
  vocabulary: {
    forbidden: forbiddenOf(stat.vocabulary.forbidden, suggestions.forbidden, dropped),
    recommended: stat.vocabulary.recommended,
  },
  examples: firstNonEmpty(suggestions.examples, stat.examples),
});

/**
 * Merge never throws: however wild the model suggestions get, the worst outcome is "still the statistics
 * version". Whether the product is salvageable is judged by the caller via `parseStyleText` before
 * writing — no second validation built here.
 */
export const mergeSuggestions = (
  stat: StyleSpec,
  suggestions: Suggestions,
  dropped: readonly Dropped[],
): { readonly spec: StyleSpec; readonly dropped: readonly Dropped[] } => {
  const extra: Dropped[] = [];
  const language = languageOf(stat.language, suggestions, extra);
  return { spec: { ...stat, language }, dropped: [...dropped, ...extra] };
};
