// This layer: a style's "source text" (on-disk original for custom styles, serialized product for builtins); no parsing, no priority re-enactment.

import { join } from "node:path";

import { stringify } from "yaml";

import { decodeUtf8 } from "../io/bytes";
import type { StyleDeps, StyleSpec } from "./contracts";
import { resolveStyle } from "./load";
import { projectStylePath, STYLE_FILE, userStyleDir } from "./resource";

/** What the host side (MCP resources, prompt weaving) wants is "a style definition readable to the model", not a parsed object. */
export interface StyleSourceText {
  readonly yaml: string;
  /** `file` = the on-disk `style.yaml` original; `generated` = builtins have no source file — serialized from spec. */
  readonly origin: "file" | "generated";
}

/** A builtin is TS data in `presets/*.ts` and only `theme.css` under `themes/` — so it can only be serialized. */
const yamlDocOf = (spec: StyleSpec): string =>
  stringify({
    id: spec.id,
    name: spec.name,
    description: spec.description,
    inherits_visual: spec.inheritsVisual,
    language_style: {
      persona: spec.language.persona,
      narrative_rules: [...spec.language.narrativeRules],
      sentence_rhythm: {
        max_paragraph_sentences: spec.language.rhythm.maxParagraphSentences,
        style: spec.language.rhythm.style,
      },
      vocabulary: {
        forbidden: [...spec.language.vocabulary.forbidden],
        recommended: [...spec.language.vocabulary.recommended],
      },
      examples: spec.language.examples.map((example) => ({
        bad: example.bad,
        good: example.good,
      })),
    },
  });

/**
 * `resolveStyle` decides the winner (project → user → builtin) and reports unknown ids;
 * this layer only adds "where the text comes from": the path convention still lives in
 * exactly one place, `resource.ts`.
 */
export const readStyleSource = async (id: string, deps: StyleDeps): Promise<StyleSourceText> => {
  const loaded = await resolveStyle({ id }, deps);
  if (loaded.source === "builtin") {
    return { yaml: yamlDocOf(loaded.spec), origin: "generated" };
  }
  const path =
    loaded.source === "project" ? projectStylePath(deps) : join(userStyleDir(id, deps), STYLE_FILE);
  return { yaml: decodeUtf8(await deps.fs.readFile(path), path), origin: "file" };
};
