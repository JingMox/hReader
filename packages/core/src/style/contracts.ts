// This layer: the style engine's pure data types (spec, hits, diagnostics, load results); no logic, no IO.

import type { ErrorPath } from "../hr-error";
import type { PatchDeps } from "../io/ports";

export interface SentenceRhythmSpec {
  /** Sentence cap allowed in a run of plain-text paragraphs: over it triggers the "three-sentence visual rule" rewrite hint. */
  readonly maxParagraphSentences: number;
  /** An empty string means "don't constrain sentence form": the whole line is skipped at compile time. */
  readonly style: string;
}

export interface VocabularySpec {
  readonly forbidden: readonly string[];
  readonly recommended: readonly string[];
}

export interface ExampleSpec {
  readonly bad: string;
  readonly good: string;
}

export interface LanguageSpec {
  readonly persona: string;
  readonly narrativeRules: readonly string[];
  readonly rhythm: SentenceRhythmSpec;
  readonly vocabulary: VocabularySpec;
  readonly examples: readonly ExampleSpec[];
}

/** `style.yaml`'s model: keys are camelCase; the mapping happens in `spec.ts` (YAML side stays snake_case). */
export interface StyleSpec {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Visual dimension: points at the theme directory name (decides `theme.css`); the language dimension doesn't inherit with it. */
  readonly inheritsVisual: string;
  readonly language: LanguageSpec;
}

export interface LintHit {
  /** Block ID (`DocumentModel.id`): offsets only make sense within block text. */
  readonly path: string;
  readonly word: string;
  /** The in-block text window around the hit, carrying `…` when truncated at either end. */
  readonly excerpt: string;
  /** The UTF-16 code-unit offset of the hit word's first character in block text (same domain as JS string indexes).
   *
   * Normalization may change lengths (`ﬁ` → `fi`, zero-width folded), so
   * `slice(offset, offset + word.length)` is **not guaranteed** to cut out the hit word — use `excerpt`
   * when the original text is needed.
   */
  readonly offset: number;
}

export interface LintReport {
  readonly hits: readonly LintHit[];
  /** At least one block's hits were truncated past the cap: `hits` isn't the full set then. */
  readonly truncated: boolean;
}

/** Bad files skipped by discovery: one bad file mustn't take down all. */
export interface StyleDiagnostic {
  readonly path: string;
  readonly reason: string;
  /** Same contract as `HrError.paths`: declarations for any path `reason` embeds — non-enumerable at
   * runtime so JSON surfaces never see it; the presentation boundary substitutes them on display. */
  readonly paths?: readonly ErrorPath[] | undefined;
}

export type StyleSource = "explicit" | "project" | "user" | "builtin";

export interface LoadedStyle {
  readonly spec: StyleSpec;
  readonly source: StyleSource;
  /** Absolute path of `theme.css`: `applyStyle` reads exactly this one from disk. */
  readonly themePath: string;
}

export interface LoadStyleInput {
  readonly id?: string;
  /** Explicit `style.yaml` path: highest priority — when given together with `id`, the two must agree. */
  readonly path?: string;
}

export interface StyleDiscovery {
  /** Custom styles (project-level first, user-level after); builtin presets aren't listed here. */
  readonly styles: readonly StyleSpec[];
  readonly diagnostics: readonly StyleDiagnostic[];
}

export interface StyleDeps extends PatchDeps {
  readonly home: string;
  readonly projectRoot: string;
  /** Builtin `themes/` directory (`packages/core/themes/`): static-resource root for themes and presets. */
  readonly stylesRoot: string;
}

export interface ApplyStyleInput {
  readonly workspace: string;
  readonly file: string;
  readonly visualId: string;
}

export interface ApplyStyleResult {
  readonly path: string;
  readonly bytes: number;
  /** Re-applying the same `visualId` gives `false`: no write then (idempotent). */
  readonly changed: boolean;
}
