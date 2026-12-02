// This layer: `style.yaml` → `StyleSpec` (strict mode: unknown keys at any level are reported, messages list legal keys per level); no IO.

import { parseDocument } from "yaml";
import { z } from "zod";

import { HrError } from "../hr-error";
import type { LanguageSpec, StyleSpec } from "./contracts";
import { foldWord } from "./words";

/** `sentence_rhythm` absent defaults to 3 per the "three-sentence visual rule"; "unconstrained" is an empty string. */
const DEFAULT_MAX_SENTENCES = 3;

const DEFAULT_VISUAL = "atelier-editorial";

const STYLE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/u;

const NON_EMPTY = "必须是非空字符串";
const POSITIVE_INT = "必须是正整数";
const MAPPING = "必须是映射（YAML 的 key: value 结构）";

/**
 * Strict mapping: extra keys are reported by zod's `unrecognized_keys`. The issue's `message` is borrowed
 * to carry this level's legal key set — so the message names "that level" rather than the top.
 */
const mapping = <Shape extends z.ZodRawShape>(shape: Shape) =>
  z
    .object(shape, {
      // An object itself only produces these two issue types: wrong type, or extra unknown keys.
      errorMap: (issue) => ({
        message: issue.code === "unrecognized_keys" ? Object.keys(shape).join("、") : MAPPING,
      }),
    })
    .strict();

/** The whole block may be omitted: `sentence_rhythm:` (empty value) equals not writing it — both take the builtin default. */
const optionalMapping = <Schema extends z.ZodTypeAny>(schema: Schema) =>
  z.preprocess((value) => value ?? {}, schema);

const nonEmptyText = z
  .string({ invalid_type_error: NON_EMPTY, required_error: NON_EMPTY })
  .refine((value) => value.trim().length > 0, NON_EMPTY);

/** ids join disk paths, so only kebab-case is allowed: `/` and `..` mustn't escape the style directory. */
const styleId = nonEmptyText.pipe(
  z.string().regex(STYLE_ID, `id 必须匹配 ${STYLE_ID.source}（禁止 / 与 ..：会逃出风格目录）`),
);

/** `{single | list}` both accepted; absent and `[]` are legal (empty list = unconstrained). */
const stringList = z.preprocess(
  (value) => (value === undefined ? [] : typeof value === "string" ? [value] : value),
  z.array(nonEmptyText, { invalid_type_error: "必须是字符串或字符串列表" }),
);

/** Narrative rules are the compiled product's skeleton — an empty list yields a "no rules" husk: at least one is required here. */
const requiredList = stringList.pipe(z.array(z.string()).min(1, "必须至少给一条叙事规则"));

const rhythmSchema = optionalMapping(
  mapping({
    max_paragraph_sentences: z
      .number({ invalid_type_error: POSITIVE_INT })
      .int(POSITIVE_INT)
      .positive(POSITIVE_INT)
      .default(DEFAULT_MAX_SENTENCES),
    // `style: ''` is the "don't constrain sentence form" sentinel: an explicit empty string is legal — only non-strings are refused.
    style: z.string({ invalid_type_error: "必须是字符串" }).default(""),
  }),
);

/**
 * Writing the same forbidden word twice makes lint report every hit twice (the user sees a duplicate, not
 * a stronger warning). Same accounting as matching: dedupe after folding, preserve order, persist values
 * in NFC — `e` + combining accent and `é` are the same word.
 */
const uniqueWordsOf = (words: readonly string[]): readonly string[] => {
  const seen = new Set<string>();
  return words
    .map((word) => word.normalize("NFC"))
    .filter((word) => {
      const folded = foldWord(word);
      const first = !seen.has(folded);
      seen.add(folded);
      return first;
    });
};

const vocabularySchema = optionalMapping(
  mapping({ forbidden: stringList.transform(uniqueWordsOf), recommended: stringList }),
);

const exampleSchema = mapping({ bad: nonEmptyText, good: nonEmptyText });

const languageSchema = mapping({
  persona: nonEmptyText,
  narrative_rules: requiredList,
  sentence_rhythm: rhythmSchema,
  vocabulary: vocabularySchema,
  examples: z.array(exampleSchema, { invalid_type_error: "必须是映射列表" }).default([]),
}).transform((language): LanguageSpec => ({
  persona: language.persona,
  narrativeRules: language.narrative_rules,
  rhythm: {
    maxParagraphSentences: language.sentence_rhythm.max_paragraph_sentences,
    style: language.sentence_rhythm.style,
  },
  vocabulary: language.vocabulary,
  examples: language.examples,
}));

const styleSchema = mapping({
  id: styleId,
  name: nonEmptyText,
  description: nonEmptyText,
  inherits_visual: styleId.default(DEFAULT_VISUAL),
  language_style: languageSchema,
}).transform((spec): StyleSpec => ({
  id: spec.id,
  name: spec.name,
  description: spec.description,
  inheritsVisual: spec.inherits_visual,
  language: spec.language_style,
}));

/** Path spelling matches YAML: `.` between keys, `[i]` for list items. */
const pathText = (path: readonly (string | number)[]): string =>
  path
    .map((segment) => (typeof segment === "number" ? `[${String(segment)}]` : `.${segment}`))
    .join("");

/** List all levels' unknown keys at once: a user renaming a key shouldn't be bounced through fix-one-report-one; other errors report only the first. */
const failureOf = (error: z.ZodError, at: string): HrError => {
  const messageOf = (issue: z.ZodIssue): string => `${at}${pathText(issue.path)}：${issue.message}`;
  const unknown = error.issues.flatMap((issue) =>
    issue.code === "unrecognized_keys"
      ? issue.keys.map(
          (key) => `${at}${pathText(issue.path)}.${key}（这一层的合法键：${issue.message}）`,
        )
      : [],
  );
  if (unknown.length > 0) {
    return new HrError("invalid_style", `${at}：未知键 ${unknown.join("、")}`, { paths: [at] });
  }
  return new HrError("invalid_style", error.issues.slice(0, 1).map(messageOf).join(""), {
    paths: [at],
  });
};

interface Positioned {
  readonly message: string;
  readonly pos?: readonly number[];
}

/** `pos` is a code-unit offset: counting newlines ourselves is cleaner than `prettyErrors` (which splices fragments into the message). */
const lineAt = (text: string, offset: number): number =>
  (text.slice(0, offset).match(/\n/gu)?.length ?? 0) + 1;

/** Internal export for boundary tests only (not public face): yaml's `pos` is optional — the no-`pos` arm can't be triggered by real input.
 *
 * @internal
 */
export const syntaxErrorOf = (error: Positioned, at: string, text: string): HrError => {
  const offset = error.pos?.[0];
  const where = offset === undefined ? "" : `（第 ${String(lineAt(text, offset))} 行）`;
  return new HrError("invalid_style", `${at}：YAML 语法错${where}：${error.message}`, {
    cause: error,
    paths: [at],
  });
};

/** `parseDocument` only back-fills `errors` for any string, never throws: there's exactly one error path. */
const parseYamlOf = (text: string, at: string): unknown => {
  const document = parseDocument(text, { prettyErrors: false });
  const [first] = document.errors;
  if (first !== undefined) throw syntaxErrorOf(first, at, text);
  const value: unknown = document.toJS({ maxAliasCount: 100 });
  return value;
};

export const parseStyleText = (text: string, at: string): StyleSpec => {
  const parsed = styleSchema.safeParse(parseYamlOf(text, at));
  if (!parsed.success) throw failureOf(parsed.error, at);
  return parsed.data;
};
