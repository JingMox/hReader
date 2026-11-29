// This layer: a real CSS tokenizer for the two token shapes the capture pipeline
// rewrites — `url(...)` and the url part of `@import` — plus the splice-based
// rewriter. Whole-text regex replacement is deliberately not used: comments,
// strings and escapes change token boundaries, so the scanner tracks all three.

/** One replaceable url occurrence. `start`/`end` bound the URL *content* span only — `url(`, quoting and `@import` suffixes stay outside it. `spanStart`/`spanEnd` bound the whole token — the `url(…)` call or the `@import` quoted string. */
export interface CssUrlToken {
  readonly kind: "url" | "import";
  readonly start: number;
  readonly end: number;
  readonly spanStart: number;
  readonly spanEnd: number;
  /** The decoded url text (escapes resolved, quoting removed, surrounding whitespace trimmed). */
  readonly url: string;
}

const isWs = (ch: string | undefined): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";

const isHex = (ch: string | undefined): boolean => ch !== undefined && /[0-9a-fA-F]/u.test(ch);

const isIdentStart = (ch: string | undefined): boolean =>
  ch !== undefined && /[a-zA-Z_\-\u0080-\uFFFF]/u.test(ch);

const isIdentChar = (ch: string | undefined): boolean =>
  ch !== undefined && /[a-zA-Z0-9_\-\u0080-\uFFFF]/u.test(ch);

/**
 * Decode CSS escapes: `\HHHHHH ` hex runs (a single whitespace after up to 6
 * digits is consumed), `\` + newline as a line continuation (dropped), and
 * `\<char>` literal escapes. A lone trailing backslash decodes to nothing.
 */
export const decodeCssEscapes = (raw: string): string => {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw.charAt(i);
    if (ch !== "\\") {
      out += ch;
      i += 1;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) {
      i += 1;
      continue;
    }
    if (next === "\n" || next === "\f") {
      i += 2;
      continue;
    }
    if (next === "\r") {
      i += raw[i + 2] === "\n" ? 3 : 2;
      continue;
    }
    if (isHex(next)) {
      let j = i + 1;
      let hex = "";
      while (j < raw.length && hex.length < 6 && isHex(raw[j])) {
        hex += raw.charAt(j);
        j += 1;
      }
      if (isWs(raw[j])) j += 1;
      const cp = Number.parseInt(hex, 16);
      out += cp === 0 || cp > 0x10ffff || Number.isNaN(cp) ? "�" : String.fromCodePoint(cp);
      i = j;
      continue;
    }
    out += next;
    i += 2;
  }
  return out;
};

/** Skip a `/* ... *`/ comment; returns the index just past the closer (or len when unclosed). */
const skipComment = (text: string, i: number): number => {
  const close = text.indexOf("*/", i + 2);
  return close === -1 ? text.length : close + 2;
};

/** Skip whitespace AND comments — legal between `@import` and its url, and between `url` and `(`. */
const skipWsAndComments = (text: string, i: number): number => {
  let j = i;
  for (;;) {
    while (isWs(text[j])) j += 1;
    if (text[j] === "/" && text[j + 1] === "*") {
      j = skipComment(text, j);
      continue;
    }
    return j;
  }
};

/** Skip a quoted string starting at `text[i]` (the quote char); escapes honored. Returns index past the closer. */
const skipString = (text: string, i: number): number => {
  const quote = text[i];
  let j = i + 1;
  while (j < text.length) {
    const ch = text[j];
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === quote) return j + 1;
    j += 1;
  }
  return j;
};

/**
 * Read the argument of a `url(` starting at `open` (the `(` index): returns the
 * inner-content span after unescaping plus `next`, the index scanning resumes
 * from (just past the closing `)` when found, else past the argument).
 */
const urlArgOf = (
  text: string,
  open: number,
): {
  readonly start: number;
  readonly end: number;
  readonly url: string;
  readonly next: number;
} => {
  let i = open + 1;
  while (isWs(text[i])) i += 1;
  const quote = text[i];
  if (quote === '"' || quote === "'") {
    const start = i + 1;
    let j = start;
    while (j < text.length) {
      const ch = text[j];
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === quote) break;
      j += 1;
    }
    let k = j + 1;
    while (isWs(text[k])) k += 1;
    if (text[k] === ")") k += 1;
    return { start, end: j, url: decodeCssEscapes(text.slice(start, j)), next: k };
  }
  const start = i;
  let j = i;
  while (j < text.length) {
    const ch = text[j];
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === ")") break;
    j += 1;
  }
  let end = j;
  while (end > start && isWs(text[end - 1])) end -= 1;
  return {
    start,
    end,
    url: decodeCssEscapes(text.slice(start, end)),
    next: j < text.length ? j + 1 : j,
  };
};

/**
 * Read the url part of an `@import` statement starting after the at-word:
 * the first string or `url(...)` token per the grammar (`@import <string>|<url()> <prelude>;`).
 * Anything else (a bare ident, EOF, `;` first) yields no token. Returns the
 * token plus the index scanning resumes from (just past the `;` or the url arg).
 */
const importUrlOf = (
  text: string,
  i: number,
): { readonly token: CssUrlToken | undefined; readonly next: number } => {
  const j = skipWsAndComments(text, i);
  const ch = text[j];
  if (ch === '"' || ch === "'") {
    const start = j + 1;
    const close = skipString(text, j);
    return {
      token: {
        kind: "import",
        start,
        end: close - 1,
        spanStart: j,
        spanEnd: close,
        url: decodeCssEscapes(text.slice(start, close - 1)),
      },
      next: close,
    };
  }
  if (text.slice(j, j + 3).toLowerCase() === "url") {
    const k = skipWsAndComments(text, j + 3);
    if (text[k] === "(") {
      const arg = urlArgOf(text, k);
      return {
        token: {
          kind: "import",
          start: arg.start,
          end: arg.end,
          spanStart: j,
          spanEnd: arg.next,
          url: arg.url,
        },
        next: arg.next,
      };
    }
  }
  const semicolon = text.indexOf(";", j);
  return { token: undefined, next: semicolon === -1 ? text.length : semicolon + 1 };
};

/**
 * Tokenize the url-bearing positions of a stylesheet: `url(...)` anywhere at
 * rule level (comments and non-url strings excluded) and the url part of every
 * `@import` statement. At most `max` tokens are produced — the tail of an
 * over-budget sheet is left unprocessed (its urls stay as-authored).
 */
export const tokenizeCssUrls = (text: string, max: number): CssUrlToken[] => {
  const out: CssUrlToken[] = [];
  let i = 0;
  while (i < text.length && out.length < max) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "*") {
      i = skipComment(text, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipString(text, i);
      continue;
    }
    if (ch === "@") {
      let j = i + 1;
      const start = j;
      while (isIdentChar(text[j])) j += 1;
      if (text.slice(start, j).toLowerCase() === "import") {
        const found = importUrlOf(text, j);
        if (found.token !== undefined) out.push(found.token);
        i = found.next;
        continue;
      }
      i = j;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      let j = i;
      while (j < text.length) {
        const c = text[j];
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (!isIdentChar(c)) break;
        j += 1;
      }
      if (text.slice(start, j).toLowerCase() === "url") {
        const k = skipWsAndComments(text, j);
        if (text[k] === "(") {
          const arg = urlArgOf(text, k);
          out.push({
            kind: "url",
            start: arg.start,
            end: arg.end,
            spanStart: start,
            spanEnd: arg.next,
            url: arg.url,
          });
          i = arg.next;
          continue;
        }
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return out;
};

/**
 * CSS string escaping for a `url("…")` emission: backslash and the closing
 * quote are escaped, newline/CR/FF become hex escapes, and `<` becomes `\3c `
 * so `</style` (or any raw-text terminator) can never appear in emitted text.
 */
export const escapeCssString = (value: string): string =>
  value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\a ")
    .replaceAll("\r", "\\d ")
    .replaceAll("\f", "\\c ")
    .replaceAll("<", "\\3c ");

/** The canonical emission for a url token: `url("…")` with the value CSS-string-escaped. */
export const cssUrlTokenText = (url: string): string => `url("${escapeCssString(url)}")`;

/**
 * Splice-rewrite a stylesheet: every token's url is passed to `replace`; the
 * returned string (or the original url when `replace` yields undefined) is
 * re-emitted as a quoted `url("…")` at the full token span. Re-emitting in
 * one quoted form — never the original source text — is what keeps quotes,
 * whitespace and `</` sequences inside a hostile url from breaking out of the
 * token's context. Returns the new text plus the extracted urls in document
 * order.
 */
export const rewriteCssUrls = (
  text: string,
  replace: (url: string, kind: "url" | "import") => string | undefined,
  max: number,
): { readonly text: string; readonly urls: readonly string[] } => {
  const tokens = tokenizeCssUrls(text, max);
  const urls = tokens.map((token) => token.url);
  let out = "";
  let cursor = 0;
  for (const token of tokens) {
    const replacement = replace(token.url, token.kind);
    const value = replacement ?? token.url;
    out += text.slice(cursor, token.spanStart) + cssUrlTokenText(value);
    cursor = token.spanEnd;
  }
  out += text.slice(cursor);
  return { text: out, urls };
};
