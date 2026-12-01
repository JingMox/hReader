// This layer: a small CSS tokenizer plus the capture preset's stylesheet scrub.
// Judgments are context-free and made on decoded values: every `url()` token,
// every string token and every bad token anywhere in the stylesheet is a
// potential URL. Dangerous `url()` payloads rewrite to `url("#")` and dangerous
// strings to `"#"`; bad tokens fail closed — the whole containing declaration
// (or the whole rule, when the bad token sits in a prelude) is dropped.
// Returns undefined when the input cannot be tokenized within safe bounds.
// Pure text work — no DOM, no IO.

/**
 * Decode CSS escapes per CSS Syntax: `\` + 1-6 hex digits (one whitespace may be
 * swallowed after) -> code point; `\` + newline is a line continuation (removed);
 * `\` + any other char -> that char. Zero, out-of-range and surrogate code
 * points fall back to U+FFFD, matching the spec.
 */
const CSS_ESCAPE = /\\(?:[0-9a-f]{1,6}\s?|\r\n|[\n\r\f]|.)/gisu;

export const decodeCssEscapes = (value: string): string =>
  value.replace(CSS_ESCAPE, (escape) => {
    const body = escape.slice(1);
    const digits = /^[0-9a-f]{1,6}$/iu.test(body)
      ? body
      : /^[0-9a-f]{1,6}\s$/iu.test(body)
        ? body.slice(0, -1)
        : undefined;
    if (digits === undefined) return /^[\n\r\f]/u.test(body) ? "" : body;
    const point = Number.parseInt(digits, 16);
    return point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)
      ? "�"
      : String.fromCodePoint(point);
  });

/**
 * Fail-closed bounds for the scrub: a stylesheet larger than 5 MB or producing
 * more than 50 000 tokens is not tokenized — the caller drops the element.
 * Callers may pass a smaller pair so the boundary check costs bytes, not
 * megabytes — the defaults are the production contract.
 */
interface ScrubLimits {
  readonly maxBytes: number;
  readonly maxTokens: number;
}

const CSS_SCRUB_LIMITS: ScrubLimits = {
  maxBytes: 5_000_000,
  maxTokens: 50_000,
};

/** CSS whitespace (U+000B vertical tab is intentionally not included). */
const WHITESPACE = /[ \t\n\r\f]/u;
const isWhitespace = (char: string): boolean => WHITESPACE.test(char);

/** CSS newline. */
const NEWLINE = /[\n\r\f]/u;
const isNewline = (char: string): boolean => NEWLINE.test(char);

const HEX_DIGIT = /[0-9a-f]/iu;
const isHexDigit = (char: string): boolean => HEX_DIGIT.test(char);

/**
 * CSS name-start/name chars. The ≥0x80 arm covers every UTF-16 unit of a
 * non-ASCII char, including surrogate pairs, so astral idents scan correctly.
 */
const NAME_START = /[a-zA-Z_\u0080-\uffff]/u;
const isNameStart = (char: string): boolean => NAME_START.test(char);

const NAME_CHAR = /[a-zA-Z0-9_\-\u0080-\uffff]/u;
const isNameChar = (char: string): boolean => NAME_CHAR.test(char);

/** Chars that force a `bad url` inside unquoted `url(…)`: quotes, `(`, C0 controls. */
/* eslint-disable-next-line no-control-regex -- the scrub deliberately matches control characters. */
const BAD_URL_CHAR = /["'(\u0000-\u001f]/u;

/** A `\` starts an escape unless the next char is a newline or the input ended. */
const startsEscape = (text: string, index: number): boolean => {
  const next = text.charAt(index + 1);
  return text.charAt(index) === "\\" && next !== "" && !isNewline(next);
};

const consumeEscape = (text: string, index: number): number => {
  let cursor = index + 1;
  const char = text.charAt(cursor);
  if (isHexDigit(char)) {
    let digits = 0;
    for (;;) {
      const hexChar = text.charAt(cursor);
      if (hexChar === "" || digits === 6 || !isHexDigit(hexChar)) break;
      cursor += 1;
      digits += 1;
    }
    if (isWhitespace(text.charAt(cursor))) cursor += 1;
    return cursor;
  }
  if (isNewline(char)) {
    return char === "\r" && text.charAt(cursor + 1) === "\n" ? cursor + 2 : cursor + 1;
  }
  return cursor + 1;
};

const consumeName = (text: string, index: number): number => {
  let cursor = index;
  for (;;) {
    const char = text.charAt(cursor);
    if (isNameChar(char)) {
      cursor += 1;
    } else if (startsEscape(text, cursor)) {
      cursor = consumeEscape(text, cursor);
    } else {
      return cursor;
    }
  }
};

interface ConsumeResult {
  readonly end: number;
  readonly bad: boolean;
}

const consumeString = (text: string, index: number): ConsumeResult => {
  const quote = text.charAt(index);
  let cursor = index + 1;
  for (;;) {
    const char = text.charAt(cursor);
    if (char === quote) return { end: cursor + 1, bad: false };
    if (char === "" || isNewline(char)) return { end: cursor, bad: true };
    cursor = char === "\\" ? consumeEscape(text, cursor) : cursor + 1;
  }
};

/** Consume the remnants of a bad url: everything up to `)` or EOF, escapes included. */
const consumeBadUrl = (text: string, index: number): number => {
  let cursor = index;
  for (;;) {
    const char = text.charAt(cursor);
    if (char === ")") return cursor + 1;
    if (char === "") return cursor;
    cursor = char === "\\" ? consumeEscape(text, cursor) : cursor + 1;
  }
};

/**
 * Consume the unquoted `url(…)` payload starting right after `(`. A quote right
 * after the optional whitespace is handled by the caller as a `url(` function;
 * other quotes/parens/control chars, or whitespace not followed by `)`, make it
 * a bad url.
 */
const consumeUrl = (text: string, index: number): ConsumeResult => {
  let cursor = index;
  for (;;) {
    const char = text.charAt(cursor);
    if (char === "" || !isWhitespace(char)) break;
    cursor += 1;
  }
  for (;;) {
    const char = text.charAt(cursor);
    if (char === ")") return { end: cursor + 1, bad: false };
    if (char === "") return { end: cursor, bad: false };
    if (isWhitespace(char)) {
      let peek = cursor;
      for (;;) {
        const peekChar = text.charAt(peek);
        if (peekChar === "" || !isWhitespace(peekChar)) break;
        peek += 1;
      }
      if (text.charAt(peek) === ")") return { end: peek + 1, bad: false };
      return { end: consumeBadUrl(text, cursor), bad: true };
    }
    if (BAD_URL_CHAR.test(char)) {
      return { end: consumeBadUrl(text, cursor), bad: true };
    }
    if (char === "\\") {
      if (!startsEscape(text, cursor)) return { end: consumeBadUrl(text, cursor + 1), bad: true };
      cursor = consumeEscape(text, cursor);
    } else {
      cursor += 1;
    }
  }
};

type TokenKind =
  | "whitespace"
  | "comment"
  | "string"
  | "badString"
  | "ident"
  | "function"
  | "atKeyword"
  | "url"
  | "badUrl"
  | "colon"
  | "semicolon"
  | "comma"
  | "openBrace"
  | "closeBrace"
  | "openParen"
  | "closeParen"
  | "other";

interface CssToken {
  readonly kind: TokenKind;
  readonly start: number;
  readonly end: number;
  /**
   * Byte index where the token's payload begins: right after `(` for
   * url/badUrl tokens, equal to `start` for every other kind. Recorded at
   * tokenization so payload extraction never re-derives offsets from a
   * possibly escaped function name.
   */
  readonly valueStart: number;
}

const SINGLE_CHAR_TOKENS: Readonly<Record<string, TokenKind | undefined>> = {
  ":": "colon",
  ";": "semicolon",
  ",": "comma",
  "{": "openBrace",
  "}": "closeBrace",
  "(": "openParen",
  ")": "closeParen",
};

const tokenize = (text: string, limits: ScrubLimits): CssToken[] | undefined => {
  const tokens: CssToken[] = [];
  let cursor = 0;
  for (;;) {
    const start = cursor;
    const char = text.charAt(cursor);
    if (char === "") break;
    if (tokens.length >= limits.maxTokens) return undefined;
    let kind: TokenKind;
    let valueStart = start;
    if (isWhitespace(char)) {
      kind = "whitespace";
      for (;;) {
        const wsChar = text.charAt(cursor);
        if (wsChar === "" || !isWhitespace(wsChar)) break;
        cursor += 1;
      }
    } else if (char === "/" && text.charAt(cursor + 1) === "*") {
      kind = "comment";
      const close = text.indexOf("*/", cursor + 2);
      cursor = close === -1 ? text.length : close + 2;
    } else if (char === '"' || char === "'") {
      const string = consumeString(text, cursor);
      kind = string.bad ? "badString" : "string";
      cursor = string.end;
    } else if (char === "<" && text.startsWith("!--", cursor + 1)) {
      kind = "other";
      cursor += 4;
    } else if (
      char === "@" &&
      (isNameStart(text.charAt(cursor + 1)) ||
        text.charAt(cursor + 1) === "-" ||
        startsEscape(text, cursor + 1))
    ) {
      kind = "atKeyword";
      cursor = consumeName(text, cursor + 1);
    } else if (
      isNameStart(char) ||
      char === "\\" ||
      (char === "-" &&
        (isNameStart(text.charAt(cursor + 1)) ||
          text.charAt(cursor + 1) === "-" ||
          startsEscape(text, cursor + 1)))
    ) {
      const nameEnd = consumeName(text, cursor);
      if (nameEnd === cursor) {
        kind = "other";
        cursor += 1;
      } else if (text.charAt(nameEnd) === "(") {
        const name = decodeCssEscapes(text.slice(cursor, nameEnd)).toLowerCase();
        if (name === "url") {
          let peek = nameEnd + 1;
          for (;;) {
            const peekChar = text.charAt(peek);
            if (peekChar === "" || !isWhitespace(peekChar)) break;
            peek += 1;
          }
          const next = text.charAt(peek);
          if (next === '"' || next === "'") {
            kind = "function";
            cursor = nameEnd + 1;
          } else {
            const url = consumeUrl(text, nameEnd + 1);
            kind = url.bad ? "badUrl" : "url";
            valueStart = nameEnd + 1;
            cursor = url.end;
          }
        } else {
          kind = "function";
          cursor = nameEnd + 1;
        }
      } else {
        kind = "ident";
        cursor = nameEnd;
      }
    } else {
      kind = SINGLE_CHAR_TOKENS[char] ?? "other";
      cursor += 1;
    }
    tokens.push({ kind, start, end: cursor, valueStart });
  }
  return tokens;
};

const SKIP_KINDS: ReadonlySet<TokenKind> = new Set(["whitespace", "comment"]);

/** Index of the first non-whitespace/non-comment token at or after `index`, or tokens.length. */
const significantIndex = (tokens: readonly CssToken[], index: number): number => {
  let cursor = index;
  for (;;) {
    const token = tokens[cursor];
    if (token === undefined || !SKIP_KINDS.has(token.kind)) break;
    cursor += 1;
  }
  return cursor;
};

/** Decoded content of a token. atKeyword/function/ident are lowercased for keyword compares; a url payload is trimmed. */
const tokenValue = (text: string, token: CssToken): string => {
  switch (token.kind) {
    case "atKeyword":
      return decodeCssEscapes(text.slice(token.start + 1, token.end)).toLowerCase();
    case "function":
      return decodeCssEscapes(text.slice(token.start, token.end - 1)).toLowerCase();
    case "ident":
      return decodeCssEscapes(text.slice(token.start, token.end)).toLowerCase();
    case "string":
      return decodeCssEscapes(text.slice(token.start + 1, token.end - 1));
    case "url": {
      // Payload bounds come from valueStart (recorded before `(`), so escaped
      // `url(` names cannot shift the slice off the real payload.
      const raw = text.slice(token.valueStart, token.end);
      return decodeCssEscapes(raw.endsWith(")") ? raw.slice(0, -1) : raw).trim();
    }
    /* v8 ignore next 2 — callers only pass value-bearing kinds */
    default:
      return text.slice(token.start, token.end);
  }
};

const URL_IGNORABLE = /[\s\p{Cc}]/gu;

const normalizedScheme = (raw: string): string => raw.replaceAll(URL_IGNORABLE, "").toLowerCase();

/** `data:` media types that stay in CSS resource slots: images and fonts only. */
const CSS_DATA_ALLOWED =
  /^(?:image|font)\/|^application\/(?:x-)?font-|^application\/vnd\.ms-fontobject$/iu;

/** The capture CSS URL rule: `javascript:`/`vbscript:` go, `data:` keeps only image/font payloads. */
const dangerousCssUrl = (raw: string): boolean => {
  const normalized = normalizedScheme(raw);
  if (normalized.startsWith("javascript:") || normalized.startsWith("vbscript:")) return true;
  if (!normalized.startsWith("data:")) return false;
  const media = normalized.slice("data:".length).split(/[,;]/u, 1).join();
  return !CSS_DATA_ALLOWED.test(media);
};

/** `behavior` and `-moz-binding` are IE/legacy script vectors — dropped as declarations. */
const DEAD_PROPERTIES: ReadonlySet<string> = new Set(["behavior", "-moz-binding"]);

const SAFE_URL_REPLACEMENT = 'url("#")';
const SAFE_STRING_REPLACEMENT = '"#"';

/**
 * Find the end of the construct a token sits in: the next `;` (consumed), a
 * `}`/`{` boundary at depth zero (left in place), or EOF. A `{` at depth zero
 * opens a rule body — the scan then consumes through the balanced `}` so a bad
 * token in a prelude drops the whole rule, not just its prelude.
 */
const constructEnd = (tokens: readonly CssToken[], index: number, textLength: number): number => {
  let depth = 0;
  let blockDepth = -1;
  let end = textLength;
  for (let cursor = index; ; cursor += 1) {
    const token = tokens[cursor];
    if (token === undefined) break;
    if (blockDepth >= 0) {
      // Inside a rule body only braces matter — nested `{}` balance out.
      if (token.kind === "openBrace") blockDepth += 1;
      if (token.kind === "closeBrace") {
        blockDepth -= 1;
        if (blockDepth === 0) {
          end = token.end;
          break;
        }
      }
      continue;
    }
    if (depth === 0) {
      if (token.kind === "semicolon") {
        end = token.end;
        break;
      }
      if (token.kind === "closeBrace") {
        end = token.start;
        break;
      }
      if (token.kind === "openBrace") {
        blockDepth = 1;
        continue;
      }
    }
    // A function token carries its own `(` — it opens a level like a plain paren.
    if (token.kind === "openParen" || token.kind === "function") depth += 1;
    if (token.kind === "closeParen" || token.kind === "closeBrace") depth = Math.max(0, depth - 1);
  }
  return end;
};

/**
 * The URL a `@import` prelude targets: a bare `url(…)` token, a `url("…")`
 * function plus its string argument, or a leading string. Undefined when the
 * prelude has no URL target (already invalid CSS — it stays put).
 */
const importTarget = (
  text: string,
  tokens: readonly CssToken[],
  index: number,
): string | undefined => {
  const firstIndex = significantIndex(tokens, index);
  const first = tokens[firstIndex];
  if (first === undefined) return undefined;
  if (first.kind === "url" || first.kind === "string") return tokenValue(text, first);
  if (first.kind === "function" && tokenValue(text, first) === "url") {
    const argument = tokens[significantIndex(tokens, firstIndex + 1)];
    if (argument?.kind === "string") return tokenValue(text, argument);
  }
  return undefined;
};

/**
 * Scrub a stylesheet or declaration list, preserving every byte except the
 * removed constructs. Returns undefined when the bounds are exceeded — the
 * caller drops the host element/attribute (fail closed).
 */
export const scrubCss = (
  text: string,
  limits: ScrubLimits = CSS_SCRUB_LIMITS,
): string | undefined => {
  if (text.length > limits.maxBytes) return undefined;
  const tokens = tokenize(text, limits);
  if (tokens === undefined) return undefined;

  const out: string[] = [];
  let cursor = 0;
  /** End of the last `;`/`{`/`}` token — where the current construct began. */
  let boundary = 0;
  for (const [index, token] of tokens.entries()) {
    // Inside a just-dropped construct — its end was consumed wholesale.
    if (token.end <= cursor) continue;
    if (token.kind === "semicolon" || token.kind === "openBrace" || token.kind === "closeBrace") {
      boundary = token.end;
      continue;
    }
    if (token.kind === "atKeyword" && tokenValue(text, token) === "import") {
      const target = importTarget(text, tokens, index + 1);
      if (target !== undefined && dangerousCssUrl(target)) {
        out.push(text.slice(cursor, token.start));
        cursor = constructEnd(tokens, index + 1, text.length);
        boundary = cursor;
      }
      continue;
    }
    const dropsConstruct =
      token.kind === "badString" ||
      token.kind === "badUrl" ||
      ((token.kind === "function" || token.kind === "ident") &&
        tokenValue(text, token) === "expression" &&
        (token.kind === "function" ||
          tokens[significantIndex(tokens, index + 1)]?.kind === "openParen")) ||
      (token.kind === "ident" &&
        DEAD_PROPERTIES.has(tokenValue(text, token).replace(/^[*_]+/u, "")) &&
        tokens[significantIndex(tokens, index + 1)]?.kind === "colon");
    if (dropsConstruct) {
      out.push(text.slice(cursor, boundary));
      cursor = constructEnd(tokens, index, text.length);
      boundary = cursor;
      continue;
    }
    if (token.kind === "url" && dangerousCssUrl(tokenValue(text, token))) {
      out.push(text.slice(cursor, token.start), SAFE_URL_REPLACEMENT);
      cursor = token.end;
      continue;
    }
    if (token.kind === "string" && dangerousCssUrl(tokenValue(text, token))) {
      out.push(text.slice(cursor, token.start), SAFE_STRING_REPLACEMENT);
      cursor = token.end;
      continue;
    }
  }
  out.push(text.slice(cursor));
  return out.join("");
};
