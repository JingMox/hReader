// This layer: model response text → `Suggestions` (per-field validation, evidence-based dropping, never throws) + the "is it usable" criterion; doesn't merge.

import { z } from "zod";

import { jsonArray, jsonObject } from "../../../schema";
import type { ExampleSpec } from "../../contracts";

/** Character cap: over-limit drops the whole entry rather than truncating — half a persona is worse than no persona. */
const MAX_PERSONA_CHARS = 200;
const MAX_RULE_CHARS = 120;
const MAX_RULES = 6;
const MAX_EXAMPLES = 2;

/** One response contributes at most 24 `forbidden` candidates (candidate cap, not product total); the merge stage shares `MAX_FORBIDDEN=24`
 * total with the statistics layer (k statistical entries → actually gets `24-k`), overflow aggregates as one `too_long`. */
const MAX_APPENDED_FORBIDDEN = 24;

/** Byte cap for the response `content`: over it the whole thing counts as unparsable — don't per-field-read a tens-of-MB string. */
const SUGGESTION_MAX_BYTES = 64 * 1024;

/** Known top-level keys; everything else is `not_owned`. */
const KNOWN_KEYS: readonly string[] = [
  "persona",
  "narrative_rules",
  "rhythm_style",
  "rhythm",
  "examples",
  "forbidden",
];

const KNOWN_RHYTHM_KEYS: readonly string[] = ["style"]; // max_paragraph_sentences belongs to the statistics layer — occurrence means not_owned

export type DroppedReason = "not_owned" | "wrong_type" | "too_long" | "unparsable";

/** Every dropped suggestion must leave a record: `--json`'s `dropped` passes them through, so the user knows which model lines weren't adopted. */
export interface Dropped {
  readonly field: string;
  readonly reason: DroppedReason;
}

/** Contains only "suggestion"-side fields: `forbidden` is always present (empty array = no appends); others absent means "model didn't give / gave unusable". */
export interface Suggestions {
  readonly persona?: string;
  readonly narrativeRules?: readonly string[];
  readonly rhythmStyle?: string;
  readonly examples?: readonly ExampleSpec[];
  readonly forbidden: readonly string[];
}

/** Only recognizes the OpenAI-compatible shape `choices[0].message.content`; extra entries in `choices` aren't read. */
const completionSchema = z.object({
  choices: z.tuple([z.object({ message: z.object({ content: z.string() }) })]).rest(z.unknown()),
});

/** Uniform spec for suggestion text: trim first, then judge emptiness and length; empty strings and wrong types are both `wrong_type`, over-long is `too_long`. */
const trimmedText = z.string().trim().min(1);

const textSchema = (maxChars: number) => trimmedText.max(maxChars);

const exampleSchema = z.object({ bad: trimmedText, good: trimmedText });

/** Only two failure reasons: too long, or "not usable text" (wrong type / blank). */
const reasonOf = (error: z.ZodError): DroppedReason =>
  error.issues.some((issue) => issue.code === "too_big") ? "too_long" : "wrong_type";

/**
 * Real models often wrap JSON in ``` / ```json fences — BOMs have been seen too: strip before parsing;
 * still illegal after stripping counts as unparsable — otherwise this common form would be misreported
 * as `llm_failure` (a phantom failure).
 */
const tryJson = (text: string): unknown => {
  const stripped = text.trim().replace(/^\uFEFF/, "");
  const fence = /^```[A-Za-z]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(stripped);
  try {
    return JSON.parse((fence?.[1] ?? stripped).replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
};

/** Whole thing unparsable: empty suggestions + one `unparsable` — the caller judges "the LLM extraction the user asked for didn't arrive". */
const unparsableOf = (
  field: string,
): { readonly suggestions: Suggestions; readonly dropped: readonly Dropped[] } => ({
  suggestions: { forbidden: [] },
  dropped: [{ field, reason: "unparsable" }],
});

/** Any level not having the expected shape lands in "whole thing unparsable". */
const contentTextOf = (raw: string): string | undefined => {
  const completion = completionSchema.safeParse(tryJson(raw));
  return completion.success ? completion.data.choices[0].message.content : undefined;
};

const reportUnknown = (
  body: Readonly<Record<string, unknown>>,
  known: readonly string[],
  prefix: string,
  dropped: Dropped[],
): void => {
  for (const key of Object.keys(body)) {
    if (!known.includes(key)) dropped.push({ field: `${prefix}${key}`, reason: "not_owned" });
  }
};

/** `field` is the field name going into `dropped`: keys inside sub-objects carry a prefix (`rhythm.style`); list fields recognize it too. */
interface FieldSpec {
  readonly key: string;
  readonly field: string;
  readonly maxChars: number;
}

/** Single-value text fields: wrong type → `wrong_type`, over-long → `too_long`; never throws. */
const textFieldOf = (
  body: Readonly<Record<string, unknown>>,
  spec: FieldSpec,
  dropped: Dropped[],
): string | undefined => {
  const value = body[spec.key];
  if (value === undefined) return undefined;
  const text = textSchema(spec.maxChars).safeParse(value);
  if (text.success) return text.data;
  dropped.push({ field: spec.field, reason: reasonOf(text.error) });
  return undefined;
};

/**
 * Filter a string list item by item: a bad item records `name[index]` and is skipped — one bad item
 * doesn't drop the whole field. An array item is either a string or not (the latter = `wrong_type`);
 * there's no "keys hidden inside a leaf" shape.
 */
const itemsOf = (
  value: readonly unknown[],
  field: string,
  maxChars: number,
  dropped: Dropped[],
): readonly string[] => {
  const items: string[] = [];
  value.forEach((item, index) => {
    const text = textSchema(maxChars).safeParse(item);
    if (text.success) {
      items.push(text.data);
    } else {
      dropped.push({ field: `${field}[${String(index)}]`, reason: reasonOf(text.error) });
    }
  });
  return items;
};

const listFieldOf = (
  body: Readonly<Record<string, unknown>>,
  spec: FieldSpec,
  maxItems: number,
  dropped: Dropped[],
): readonly string[] | undefined => {
  const value = body[spec.key];
  if (value === undefined) return undefined;
  const list = jsonArray.safeParse(value);
  if (!list.success) {
    dropped.push({ field: spec.field, reason: "wrong_type" });
    return undefined;
  }
  const items = itemsOf(list.data, spec.field, spec.maxChars, dropped);
  if (items.length <= maxItems) return items;
  dropped.push({ field: spec.field, reason: "too_long" });
  return items.slice(0, maxItems);
};

const pairOf = (item: unknown, at: string, dropped: Dropped[]): ExampleSpec | undefined => {
  const record = jsonObject.safeParse(item);
  if (!record.success) {
    dropped.push({ field: at, reason: "wrong_type" });
    return undefined;
  }
  if (Object.keys(record.data).some((key) => !Object.hasOwn(exampleSchema.shape, key))) {
    dropped.push({ field: at, reason: "not_owned" });
  }
  const pair = exampleSchema.safeParse(record.data);
  if (!pair.success) {
    dropped.push({ field: at, reason: "wrong_type" });
    return undefined;
  }
  return pair.data;
};

const examplesOf = (
  body: Readonly<Record<string, unknown>>,
  dropped: Dropped[],
): readonly ExampleSpec[] | undefined => {
  const value = body["examples"];
  if (value === undefined) return undefined;
  const list = jsonArray.safeParse(value);
  if (!list.success) {
    dropped.push({ field: "examples", reason: "wrong_type" });
    return undefined;
  }
  const examples = list.data
    .map((item, index) => pairOf(item, `examples[${String(index)}]`, dropped))
    .filter((example): example is ExampleSpec => example !== undefined);
  if (examples.length <= MAX_EXAMPLES) return examples;
  dropped.push({ field: "examples", reason: "too_long" });
  return examples.slice(0, MAX_EXAMPLES);
};

/**
 * Rhythm description: the flat `rhythm_style` is the key the prompt asks for, **and it's authoritative**
 * — when usable, the `rhythm` object as a whole is recorded `not_owned` and not parsed; when the flat key
 * is **absent or unusable**, `rhythm.style` is the fallback — `max_paragraph_sentences` inside it belongs
 * to the statistics layer.
 */
const rhythmStyleOf = (
  body: Readonly<Record<string, unknown>>,
  dropped: Dropped[],
): string | undefined => {
  const rhythm = body["rhythm"];
  const flat = textFieldOf(
    body,
    { key: "rhythm_style", field: "rhythm_style", maxChars: MAX_RULE_CHARS },
    dropped,
  );
  if (flat !== undefined) {
    if (rhythm !== undefined) dropped.push({ field: "rhythm", reason: "not_owned" });
    return flat;
  }
  if (rhythm === undefined) return undefined;
  const rhythmRecord = jsonObject.safeParse(rhythm);
  if (!rhythmRecord.success) {
    dropped.push({ field: "rhythm", reason: "wrong_type" });
    return undefined;
  }
  reportUnknown(rhythmRecord.data, KNOWN_RHYTHM_KEYS, "rhythm.", dropped);
  return textFieldOf(
    rhythmRecord.data,
    { key: "style", field: "rhythm.style", maxChars: MAX_RULE_CHARS },
    dropped,
  );
};

const nonBlankOf = (text: string | undefined): boolean => (text ?? "").trim().length > 0;
/**
 * "Is this suggestion usable": any non-blank among the four "model-only" fields makes it usable; when the
 * whole thing is unparsable they're necessarily all empty — no need to look at `dropped`; `forbidden` is
 * only an append and doesn't participate. This predicate is exported; callers may pass untrimmed objects,
 * so trimming happens here — don't assume normalized input.
 */
export const llmUsableOf = (suggestions: Suggestions): boolean =>
  nonBlankOf(suggestions.persona) ||
  (suggestions.narrativeRules ?? []).some(nonBlankOf) ||
  nonBlankOf(suggestions.rhythmStyle) ||
  (suggestions.examples ?? []).length > 0;

/** Read field by field; each field's failure drops only itself and records one `dropped` — other fields unaffected. */
const fieldsOf = (body: Readonly<Record<string, unknown>>, dropped: Dropped[]): Suggestions => {
  reportUnknown(body, KNOWN_KEYS, "", dropped);
  const persona = textFieldOf(
    body,
    { key: "persona", field: "persona", maxChars: MAX_PERSONA_CHARS },
    dropped,
  );
  const narrativeRules = listFieldOf(
    body,
    { key: "narrative_rules", field: "narrative_rules", maxChars: MAX_RULE_CHARS },
    MAX_RULES,
    dropped,
  );
  const rhythmStyle = rhythmStyleOf(body, dropped);
  const examples = examplesOf(body, dropped);
  const forbidden =
    listFieldOf(
      body,
      { key: "forbidden", field: "forbidden", maxChars: MAX_RULE_CHARS },
      MAX_APPENDED_FORBIDDEN,
      dropped,
    ) ?? [];
  // `exactOptionalPropertyTypes`: absent must mean "key doesn't exist", not "key is undefined".
  return {
    forbidden,
    ...(persona === undefined ? {} : { persona }),
    ...(narrativeRules === undefined ? {} : { narrativeRules }),
    ...(rhythmStyle === undefined ? {} : { rhythmStyle }),
    ...(examples === undefined ? {} : { examples }),
  };
};

/**
 * Model response → suggestions. **Never throws**: bad JSON, wrong shape, over-long all degrade to empty
 * suggestions + `dropped`; usability is judged by `llmUsableOf` — this function doesn't build a second
 * validation.
 */
export const suggestionsOf = (
  raw: string,
): { readonly suggestions: Suggestions; readonly dropped: readonly Dropped[] } => {
  const content = contentTextOf(raw);
  if (content === undefined) return unparsableOf("choices[0].message.content");
  if (new TextEncoder().encode(content).length > SUGGESTION_MAX_BYTES) {
    return { suggestions: { forbidden: [] }, dropped: [{ field: "content", reason: "too_long" }] };
  }
  // `content` itself must still be a JSON object: models habitually wrap another structure inside it.
  const body = jsonObject.safeParse(tryJson(content));
  if (!body.success) return unparsableOf("content");
  const dropped: Dropped[] = [];

  return { suggestions: fieldsOf(body.data, dropped), dropped };
};
