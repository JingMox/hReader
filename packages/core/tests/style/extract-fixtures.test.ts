// This layer: the three real corpora in `fixtures/extract/` run through the stats layer
// (bytes, ground truth, self-consistent artifacts); the rules themselves live in extract-stats.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { extractStyle } from "../../src/style/extract";
import type { CorpusText } from "../../src/style/extract";
import { parseStyleText } from "../../src/style/spec";

const REPO_ROOT = decodeURIComponent(new URL("../../../../", import.meta.url).pathname);

const pathOf = (name: string): string => `${REPO_ROOT}fixtures/extract/${name}`;

/** The corpora are independent neutral texts that depend on no repo document — so what is
 * pinned here is the corpora's own bytes. */
const CORPUS_FILES = [
  "engineering-playbook.md",
  "plugin-usage-notes.md",
  "style-authoring.md",
] as const;

/** Ground truth is pinned to bytes: once a corpus changes, the stats have no "ground truth"
 * left to speak of. */
const SHA256: Readonly<Record<string, string>> = {
  "engineering-playbook.md": "bdd2b964bb09c4cd380643efece3b270889ab04f9847f5eacc97847ec34222cd",
  "plugin-usage-notes.md": "02b98afc10f659f3f0adf7b3c300d24ebe3e6e26cee279d6de831df95f569cf0",
  "style-authoring.md": "9a45eac503e9bc96cf155593aad46fcc95f203311e3157cbbc7d54f231348690",
};

const corpusOf = (): readonly CorpusText[] =>
  CORPUS_FILES.map((name) => ({ format: "markdown", text: readFileSync(pathOf(name), "utf8") }));

const CORPUS_TEXT = corpusOf()
  .map((one) => one.text)
  .join("\n");

const EXTRACTED = extractStyle({
  corpus: corpusOf(),
  id: "fixture-style",
  name: "语料风格",
  inheritsVisual: "atelier-editorial",
});

describe("fixtures/extract · corpus bytes", () => {
  it("should keep the three corpora byte-identical to their pinned bytes", () => {
    for (const name of CORPUS_FILES) {
      const digest = createHash("sha256")
        .update(readFileSync(pathOf(name)))
        .digest("hex");
      expect({ name, digest }).toEqual({ name, digest: SHA256[name] });
    }
  });
});

describe("extractStyle · stats over the real corpus", () => {
  it("should report exactly the pinned stats", () => {
    expect(EXTRACTED.stats).toEqual({
      paragraphs: 55,
      sentences: 83,
      averageSentenceChars: 61,
      maxParagraphSentences: 2,
    });
  });

  it("should carry max_paragraph_sentences into the spec it emits", () => {
    expect(EXTRACTED.spec.language.rhythm.maxParagraphSentences).toBe(
      EXTRACTED.stats.maxParagraphSentences,
    );
  });

  it("should report the corpus size it was given", () => {
    expect(EXTRACTED.spec.description).toContain("3 篇语料");
    expect(EXTRACTED.spec.description).toContain(`${String(EXTRACTED.stats.paragraphs)} 个段落`);
  });
});

describe("extractStyle · artifacts over the real corpus", () => {
  it("should emit yaml that the strict parser reads back unchanged", () => {
    const spec = parseStyleText(EXTRACTED.yaml, "提取产物");
    expect(spec.id).toBe("fixture-style");
    expect(spec.language).toEqual(EXTRACTED.spec.language);
  });

  it("should keep every filler phrase the corpus never uses, up to the cap", () => {
    const { forbidden } = EXTRACTED.spec.language.vocabulary;
    expect(forbidden.length).toBe(23);
    for (const phrase of forbidden) expect(CORPUS_TEXT.includes(phrase)).toBe(false);
  });

  it("should cap recommended at 16 entries and keep only phrases the corpus actually uses", () => {
    const { recommended } = EXTRACTED.spec.language.vocabulary;
    expect(recommended.length).toBe(16);
    for (const word of recommended) expect(CORPUS_TEXT.includes(word)).toBe(true);
  });
});
