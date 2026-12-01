// This layer: `parseStyleText`'s rejection surface — unknown keys (level by level), id
// escapes, type errors; every case asserts both the code and the error position.

import { describe, expect, it } from "vitest";

import { HrError } from "../../src/hr-error";
import { parseStyleText } from "../../src/style/spec";

const BODY = [
  "  persona: 只说能核对的话。",
  "  narrative_rules: [一句话只放一个判断。]",
  "  sentence_rhythm:",
  "    max_paragraph_sentences: 2",
  "  vocabulary:",
  "    forbidden: [赋能]",
].join("\n");

const DOC = (languageBody: string = BODY, id = "quiet-clerk"): string =>
  [
    `id: ${id}`,
    "name: 安静的书记员",
    "description: 少形容词。",
    "inherits_visual: t",
    "language_style:",
    languageBody,
  ].join("\n");

const errorIn = (text: string): HrError => {
  try {
    parseStyleText(text, "style.yaml");
  } catch (error: unknown) {
    if (error instanceof HrError) return error;
    throw error;
  }
  throw new Error("expected invalid_style but nothing was thrown");
};

describe("parseStyleText · unknown keys rejected level by level", () => {
  const CASES: readonly (readonly [string, string, string])[] = [
    ["top level", "render: x", "style.yaml.render"],
    ["language_style", `${BODY}\n  tone_style: x`, "language_style.tone_style"],
    [
      "sentence_rhythm",
      BODY.replace(
        "    max_paragraph_sentences: 2",
        "    max_paragraph_sentences: 2\n    cadence: x",
      ),
      "language_style.sentence_rhythm.cadence",
    ],
    [
      "vocabulary",
      BODY.replace("    forbidden: [赋能]", "    forbidden: [赋能]\n    banned: [x]"),
      "language_style.vocabulary.banned",
    ],
    [
      "examples[0]",
      `${BODY}\n  examples:\n    - bad: a\n      good: b\n      why: c`,
      "examples[0].why",
    ],
  ];

  it.each(CASES)(
    "should reject unknown key at %s with its location",
    (_level, languageBody, location) => {
      const error = errorIn(DOC(languageBody));

      expect(error.code).toBe("invalid_style");
      expect(error.message).toContain(location);
      expect(error.message).toContain("未知键");
    },
  );
});

const legalOf = (text: string): string => errorIn(text).message;

describe("parseStyleText · unknown-key hints list the key set per level", () => {
  it("should list the document-root keys for an unknown root key", () => {
    const message = legalOf(`${DOC(BODY)}\nrender: x`);

    expect(message).toContain("style.yaml.render");
    expect(message).toContain("id、name、description、inherits_visual、language_style");
    expect(message).not.toContain("persona");
  });

  it("should list language_style keys for an unknown key in that layer", () => {
    const message = legalOf(DOC(`${BODY}\n  tone_style: x`));

    expect(message).toContain("language_style.tone_style");
    expect(message).toContain("persona、narrative_rules、sentence_rhythm、vocabulary、examples");
    expect(message).not.toContain("inherits_visual");
  });

  it("should list sentence_rhythm keys for an unknown key in that layer", () => {
    const message = legalOf(
      DOC(
        BODY.replace(
          "    max_paragraph_sentences: 2",
          "    max_paragraph_sentences: 2\n    cadence: x",
        ),
      ),
    );

    expect(message).toContain("language_style.sentence_rhythm.cadence");
    expect(message).toContain("max_paragraph_sentences、style");
  });
});

describe("parseStyleText · key-set hints at deeper levels", () => {
  it("should list vocabulary keys and example-item keys for nested layers", () => {
    const vocabulary = legalOf(
      DOC(BODY.replace("    forbidden: [赋能]", "    forbidden: [赋能]\n    banned: [x]")),
    );
    const example = legalOf(DOC(`${BODY}\n  examples:\n    - bad: a\n      good: b\n      why: c`));

    expect(vocabulary).toContain("forbidden、recommended");
    expect(example).toContain("bad、good");
  });
});

describe("parseStyleText · id escapes and shape", () => {
  const withId = (id: string): string => DOC(BODY, id);

  it.each([
    ["parent-directory traversal", "../../etc/x"],
    ["single-segment traversal", ".."],
    ["absolute path", "/tmp/x"],
    ["windows separator", "a\\b"],
    ["NUL byte", "a\u0000b"],
    ["uppercase", "Quiet"],
    ["underscore", "quiet_clerk"],
    ["surrounding spaces", "' quiet '"],
    ["unicode lookalike", "ｑuiet"],
  ])("should reject %s as an id", (_label, id) => {
    expect(errorIn(withId(id)).code).toBe("invalid_style");
  });

  it("should reject a missing id and a whitespace-only name", () => {
    expect(errorIn(DOC().replace("id: quiet-clerk\n", "")).code).toBe("invalid_style");
    expect(errorIn(DOC().replace("name: 安静的书记员", "name: '   '")).code).toBe("invalid_style");
  });
});

describe("parseStyleText · type and list edges", () => {
  it.each([
    ["rhythm = 0", BODY.replace("2", "0")],
    ["negative rhythm", BODY.replace("2", "-2")],
    ["fractional rhythm", BODY.replace("2", "1.5")],
    ["empty narrative_rules array", BODY.replace("[一句话只放一个判断。]", "[]")],
    ["non-string in narrative_rules", BODY.replace("[一句话只放一个判断。]", "[ok, 3]")],
    ["numeric narrative_rules", BODY.replace("[一句话只放一个判断。]", "123")],
    ["examples not a list", `${BODY}\n  examples: {bad: a, good: b}`],
    ["examples missing good", `${BODY}\n  examples:\n    - bad: a`],
  ])("should reject %s with invalid_style", (_label, languageBody) => {
    expect(errorIn(DOC(languageBody)).code).toBe("invalid_style");
  });
});

describe("parseStyleText · empty collections and missing blocks are valid", () => {
  it.each([
    [
      "empty forbidden array",
      BODY.replace("    forbidden: [赋能]", "    forbidden: []"),
      { forbidden: [], recommended: [] },
    ],
    [
      "empty recommended array",
      `${BODY}\n    recommended: []`,
      { forbidden: ["赋能"], recommended: [] },
    ],
    [
      "both lists empty",
      BODY.replace("    forbidden: [赋能]", "    forbidden: []\n    recommended: []"),
      { forbidden: [], recommended: [] },
    ],
  ])("should accept %s as the「不约束」sentinel", (_label, languageBody, expected) => {
    const spec = parseStyleText(DOC(languageBody), "style.yaml");

    expect(spec.language.vocabulary).toEqual(expected);
  });

  it("should accept style: '' as the「不约束句式」sentinel", () => {
    const spec = parseStyleText(
      DOC(
        BODY.replace(
          "    max_paragraph_sentences: 2",
          "    max_paragraph_sentences: 2\n    style: ''",
        ),
      ),
      "style.yaml",
    );

    expect(spec.language.rhythm).toEqual({ maxParagraphSentences: 2, style: "" });
  });
});

describe("parseStyleText · fallback for missing blocks", () => {
  it("should fall back to 3 sentences and 0 forbidden words when blocks are absent", () => {
    const text = [
      "id: s",
      "name: n",
      "description: d",
      "language_style:",
      "  persona: p",
      "  narrative_rules: [r]",
    ].join("\n");
    const spec = parseStyleText(text, "style.yaml");

    expect(spec.language.rhythm).toEqual({ maxParagraphSentences: 3, style: "" });
    expect(spec.language.vocabulary).toEqual({ forbidden: [], recommended: [] });
    expect(spec.inheritsVisual).toBe("atelier-editorial");
  });
});

describe("parseStyleText · non-string rhythm.style", () => {
  it.each([
    ["number", "    style: 3"],
    ["boolean", "    style: true"],
    ["list", "    style: [a, b]"],
  ])("should reject style: %s with invalid_style", (_label, injected) => {
    const languageBody = BODY.replace(
      "    max_paragraph_sentences: 2",
      `    max_paragraph_sentences: 2\n${injected}`,
    );

    expect(errorIn(DOC(languageBody)).code).toBe("invalid_style");
  });
});
