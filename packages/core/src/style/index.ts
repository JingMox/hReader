// This layer: the style sub-module facade (load/compile/validate/reskin + types); carries no implementation logic.

export { applyStyle } from "./apply-file";
export { embeddedThemeCssOf, replaceTheme } from "./apply";
export type { ReplaceThemeResult } from "./apply";
export { assertThemeSafe } from "./css";
export { extractStyle, extractStyleWithLlm } from "./extract";
export type {
  CorpusFormat,
  CorpusText,
  ExtractStats,
  ExtractStyleInput,
  ExtractStyleLlmInput,
  ExtractStyleLlmResult,
  ExtractStyleResult,
} from "./extract";
export { compileTone } from "./tone";
export { LINT_HIT_LIMIT, lintByStyle } from "./lint";
export { discoverStyles, loadStyle } from "./load";
export { nodeStyleDeps } from "./node";
export { BUILTIN_STYLES, DEFAULT_STYLE_ID, findBuiltinStyle } from "./presets";
export { readStyleSource } from "./source";
export type { StyleSourceText } from "./source";
export { loadThemeCss, resolveThemePath } from "./theme";
export { projectStylePath, STYLE_FILE, userStyleDir } from "./resource";
export { saveStyleText } from "./save";
export type { SavedStyle, SaveStyleTextInput } from "./save";
export type {
  ApplyStyleInput,
  ApplyStyleResult,
  ExampleSpec,
  LanguageSpec,
  LintHit,
  LintReport,
  LoadedStyle,
  LoadStyleInput,
  SentenceRhythmSpec,
  StyleDeps,
  StyleDiagnostic,
  StyleDiscovery,
  StyleSource,
  StyleSpec,
  VocabularySpec,
} from "./contracts";
