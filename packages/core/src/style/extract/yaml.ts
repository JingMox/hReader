// This layer: `StyleSpec` → YAML text (fixed key order, scalars always double-quoted); no semantic validation, doesn't land on disk.

import { stringify } from "yaml";

import type { StyleSpec } from "../contracts";

/**
 * An empty list emits `[]` (a key with nothing after it is null in YAML — strict parsers would call it a
 * type error); `lineWidth: 0` disables line folding; `aliasDuplicateObjects: false` keeps shared arrays
 * from being written as `&a1` / `*a1`.
 *
 * @internal Only for extract itself and serialization-boundary tests; the public entry is `extractStyle`.
 */
export const styleYamlOf = (spec: StyleSpec): string => {
  const { language } = spec;
  return stringify(
    {
      id: spec.id,
      name: spec.name,
      description: spec.description,
      inherits_visual: spec.inheritsVisual,
      language_style: {
        persona: language.persona,
        narrative_rules: language.narrativeRules,
        sentence_rhythm: {
          max_paragraph_sentences: language.rhythm.maxParagraphSentences,
          style: language.rhythm.style,
        },
        vocabulary: {
          forbidden: language.vocabulary.forbidden,
          recommended: language.vocabulary.recommended,
        },
        examples: language.examples,
      },
    },
    {
      defaultStringType: "QUOTE_DOUBLE",
      defaultKeyType: "PLAIN",
      lineWidth: 0,
      aliasDuplicateObjects: false,
    },
  );
};
