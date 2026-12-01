// This layer: the static defense line for theme CSS (offline, non-executable); doesn't write files, doesn't parse CSS structure.

import { HrError } from "../hr-error";

const invalidTheme = (reason: string): HrError => new HrError("invalid_theme", reason);

/** Cap on backslash escapes: `String.fromCodePoint` throws `RangeError` on out-of-range input. */
const MAX_CODE_POINT = 0x10ffff;

const FORBIDDEN: readonly { readonly pattern: RegExp; readonly reason: string }[] = [
  { pattern: /@import/iu, reason: "禁止 @import（主题必须离线自足）" },
  { pattern: /</u, reason: "禁止出现 `<`（防止 </style> 逃出样式块）" },
  { pattern: /javascript:/iu, reason: "禁止 javascript: 伪协议" },
];

/** A `url(` whose arguments can't be closed gets no arguments — covered by a separate scheme probe fallback. */
// Stryker disable next-line Regex: a `\S*` variant missing `url (` is still caught by urlArgumentsOf + isLocalUrl downstream — same judgment.
const EXTERNAL_URL = /url\s*\(\s*["']*\s*(?:https?:)?\/\//iu;

const URL_ARGUMENT = /url\s*\(\s*([^)]*?)\s*\)/giu;

const SCHEME = /^[a-z][a-z0-9+.-]*:/iu;

/**
 * Hex escapes (`\68 ttp` = `http`): the browser decodes first, then judges — the defense line must judge
 * on the decoded text too. `Math.min` covers out-of-range code points, saving an always-false branch.
 */
const decodeHexEscapes = (css: string): string =>
  css.replaceAll(/\\[0-9a-f]{1,6}\s?/giu, (match) =>
    // Stryker disable next-line MethodExpression: parseInt tolerates trailing whitespace itself — trimStart/trimEnd give the same value.
    String.fromCodePoint(Math.min(Number.parseInt(match.slice(1).trimEnd(), 16), MAX_CODE_POINT)),
  );

/** Single-char escapes (`\.` / `\\`): the backslash exists only for escaping — the decoded result is the following character. */
const decodeCharEscapes = (css: string): string =>
  // Stryker disable next-line Regex: a `\S\S` variant only skips decoding when escaping whitespace — and decoded whitespace is whitespace anyway, same judgment.
  css.replaceAll(/\\[\s\S]/gu, (match) => match.slice(1));

/** Comments are stripped first: a commented-out `@import` isn't a threat, while `/*x*\/@import` still joins `@import` after stripping. */
const stripComments = (css: string): string => css.replaceAll(/\/\*[\s\S]*?(?:\*\/|$)/gu, " ");

const isLocalUrl = (argument: string): boolean => {
  // Stryker disable next-line MethodExpression: under a global regex, replace and replaceAll give the same result.
  const value = argument.replaceAll(/["']/gu, "").trim();
  if (value.startsWith("#") || value.startsWith("data:")) return true;
  // Stryker disable next-line MethodExpression: arguments starting `//` were already intercepted by EXTERNAL_URL before reaching this check — that arm is unreachable.
  return !value.startsWith("//") && !SCHEME.test(value);
};

const urlArgumentsOf = (css: string): readonly string[] => {
  // Stryker disable next-line ArrayDeclaration: pre-filled elements take the same isLocalUrl check — a harmless relative string only costs one extra pass, equivalent.
  const found: string[] = [];
  for (const match of css.matchAll(URL_ARGUMENT)) {
    const argument = match[1];
    // Stryker disable next-line ConditionalExpression: matchAll with a capture group always yields group 1 — the guard is unreachable.
    if (argument !== undefined) found.push(argument);
  }
  return found;
};

/** A whitelist, not a blacklist: `url()` only accepts `data:`, in-page anchors and relative paths. */
const assertUrlsLocal = (css: string): void => {
  if (EXTERNAL_URL.test(css)) throw invalidTheme("url() 指向了外部资源，主题必须离线自足");
  for (const argument of urlArgumentsOf(css)) {
    if (!isLocalUrl(argument)) {
      // Stryker disable next-line MethodExpression: URL_ARGUMENT's `\s*` already ate edge whitespace outside the capture group — trim is idempotent.
      throw invalidTheme(`url() 只允许相对路径、data: 或 #锚点，收到：${argument.trim()}`);
    }
  }
};

/** Unescape first, then strip comments: both classes of "spelling mutation" normalize first; judgment sees only normalized text. */
const normalizedOf = (css: string): string =>
  stripComments(decodeCharEscapes(decodeHexEscapes(css)));

/** Mandatory before injection: theme CSS can only be static — no network, no escaping `<style>`. */
export const assertThemeSafe = (css: string): void => {
  // `</style` must be checked before normalization: comment stripping would wash `/*</style>*/` into spaces, but those bytes still land in the style block
  // and still end raw text (an ordinary `<` inside a comment like `<article` doesn't end it — it stays blocked by the post-normalization `<` rule outside comments).
  if (/<\/style/iu.test(css)) throw invalidTheme("禁止出现 `</style`（防止逃出样式块）");
  const normalized = normalizedOf(css);
  for (const rule of FORBIDDEN) {
    if (rule.pattern.test(normalized)) throw invalidTheme(rule.reason);
  }
  assertUrlsLocal(normalized);
};
