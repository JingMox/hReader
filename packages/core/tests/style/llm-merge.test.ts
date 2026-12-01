// This layer: the merge boundary between statistical authority and model suggestions (numbers
// stay deterministic, forbidden dedup keeps order under the cap, empty arrays do not erase);
// parsing see llm-suggest.

import { describe, expect, it } from "vitest";

import type { StyleSpec } from "../../src/style/contracts";
import { MAX_FORBIDDEN } from "../../src/style/extract/contracts";
import { mergeSuggestions } from "../../src/style/extract";
import type { Suggestions } from "../../src/style/extract";

const FILLERS = ["其实", "显而易见"];

const statOf = (overrides?: Partial<StyleSpec["language"]>): StyleSpec => ({
  id: "corpus",
  name: "语料",
  description: "统计版",
  inheritsVisual: "atelier-editorial",
  language: {
    persona: "统计版人格",
    narrativeRules: ["每段控制在 3 句以内"],
    rhythm: { maxParagraphSentences: 3, style: "平均句长约 24 字" },
    vocabulary: { forbidden: FILLERS, recommended: ["要紧"] },
    examples: [{ bad: "非常重要", good: "要紧" }],
    ...overrides,
  },
});

const suggestionsOf = (extra: Partial<Suggestions>): Suggestions => ({ forbidden: [], ...extra });

describe("mergeSuggestions · numeric authority", () => {
  it("should keep the statistical sentence ceiling even when the model disagrees", () => {
    const merged = mergeSuggestions(statOf(), suggestionsOf({ narrativeRules: ["先结论后解释"] }), [
      { field: "rhythm.max_paragraph_sentences", reason: "not_owned" },
    ]);

    expect(merged.spec.language.rhythm.maxParagraphSentences).toBe(3);
    expect(merged.spec.language.narrativeRules).toEqual(["先结论后解释"]);
    expect(merged.dropped).toEqual([
      { field: "rhythm.max_paragraph_sentences", reason: "not_owned" },
    ]);
  });

  it("should never touch recommended words nor the identity fields", () => {
    const merged = mergeSuggestions(statOf(), suggestionsOf({ persona: "冷峻。" }), []);

    expect(merged.spec.language.vocabulary.recommended).toEqual(["要紧"]);
    expect(merged.spec.id).toBe("corpus");
    expect(merged.spec.inheritsVisual).toBe("atelier-editorial");
  });
});

describe("mergeSuggestions · forbidden union", () => {
  it("should dedupe with the statistical table first and keep response order", () => {
    const merged = mergeSuggestions(
      statOf(),
      suggestionsOf({ forbidden: ["显而易见", "话说", "其实", "说白了"] }),
      [],
    );

    expect(merged.spec.language.vocabulary.forbidden).toEqual([
      "其实",
      "显而易见",
      "话说",
      "说白了",
    ]);
    expect(merged.dropped).toEqual([]);
  });
});

describe("mergeSuggestions · forbidden NFC normalization", () => {
  it("should fold the two encodings of the same word into one and store NFC", () => {
    const composed = "caf\u00e9";
    const decomposed = "cafe\u0301";
    // Stats side gives NFC, the model gives the decomposed form (NFC repeated once more):
    // if either side skipped normalization, the result would gain an extra entry or store
    // the decomposed form.
    const merged = mergeSuggestions(
      statOf({ vocabulary: { forbidden: [composed], recommended: [] } }),
      suggestionsOf({ forbidden: [decomposed, composed, "话说"] }),
      [],
    );

    expect(merged.spec.language.vocabulary.forbidden).toEqual([composed, "话说"]);
    expect(merged.dropped).toEqual([]);
  });

  it("should fold when only the statistical side is decomposed", () => {
    const composed = "caf\u00e9";
    const decomposed = "cafe\u0301";
    const merged = mergeSuggestions(
      statOf({ vocabulary: { forbidden: [decomposed], recommended: [] } }),
      suggestionsOf({ forbidden: [composed, "话说"] }),
      [],
    );

    expect(merged.spec.language.vocabulary.forbidden).toEqual([composed, "话说"]);
    expect(merged.dropped).toEqual([]);
  });
});

describe("mergeSuggestions · forbidden literal match and cap", () => {
  it("should not fold a full-width comma onto an ASCII comma", () => {
    const merged = mergeSuggestions(
      statOf({ vocabulary: { forbidden: ["随便，说说"], recommended: [] } }),
      suggestionsOf({ forbidden: ["随便,说说"] }),
      [],
    );

    expect(merged.spec.language.vocabulary.forbidden).toEqual(["随便，说说", "随便,说说"]);
  });

  it("should cap the union at 24 and report the overflow", () => {
    const full = Array.from({ length: MAX_FORBIDDEN }, (_, index) => `套话${String(index)}`);
    const merged = mergeSuggestions(
      statOf({ vocabulary: { forbidden: full, recommended: [] } }),
      suggestionsOf({ forbidden: ["第25条"] }),
      [],
    );

    expect(merged.spec.language.vocabulary.forbidden).toHaveLength(MAX_FORBIDDEN);
    expect(merged.spec.language.vocabulary.forbidden).not.toContain("第25条");
    expect(merged.dropped).toEqual([{ field: "forbidden", reason: "too_long" }]);
  });
});

describe("mergeSuggestions · empty arrays do not erase the stats version", () => {
  it("should keep the statistical examples when the model sends an empty array", () => {
    const merged = mergeSuggestions(
      statOf(),
      suggestionsOf({ examples: [], narrativeRules: [] }),
      [],
    );

    expect(merged.spec.language.examples).toEqual([{ bad: "非常重要", good: "要紧" }]);
    expect(merged.spec.language.narrativeRules).toEqual(["每段控制在 3 句以内"]);
  });

  it("should take the model examples when it does send some", () => {
    const merged = mergeSuggestions(
      statOf(),
      suggestionsOf({ examples: [{ bad: "极大", good: "大" }] }),
      [],
    );

    expect(merged.spec.language.examples).toEqual([{ bad: "极大", good: "大" }]);
  });
});
