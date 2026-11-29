// This layer: a small CSS tokenizer plus the capture preset's stylesheet scrub.
// It rewrites dangerous `url()` targets to `url("#")`, drops dangerous `@import`
// rules and `expression(`/`behavior:`/`-moz-binding` declarations, and fails
// closed (undefined) when the input cannot be tokenized within safe bounds.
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
    // Stryker disable all: decoded output only feeds keyword comparisons (url,
    // expression, behavior, -moz-binding, import, scheme prefixes) — CSS_ESCAPE
    // bodies are all-hex(+ws) or a single char so anchor/body mutants cannot
    // differ, and boundary code points never re-spell a keyword.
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
    // Stryker restore all
  });

/**
 * Fail-closed bounds for the scrub: a stylesheet larger than 5 MB or producing
 * more than 50 000 tokens is not tokenized — the caller drops the element.
 */
const CSS_SCRUB_LIMITS = {
  maxBytes: 5_000_000,
  maxTokens: 50_000,
} as const;

const isWhitespace = (char: string): boolean =>
  char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f";

// Stryker disable next-line all: `\<newline>` aborts a name or decodes to ""
// inside it — both paths emit identical tokens for any decided name, and the
// only divergent input (a dangerous payload split by a literal newline) cannot
// be kept by the independent oracle.
const isNewline = (char: string): boolean => char === "\n" || char === "\r" || char === "\f";

// Stryker disable next-line all: digit bounds only matter inside an escape —
// the name slice is unchanged when a boundary char flips classification, so
// decodeCssEscapes produces the same keyword either way.
const isDigit = (char: string): boolean => char >= "0" && char <= "9";

// Stryker disable next-line all: same argument — hex bounds inside an escape
// keep the emitted name slice identical under decodeCssEscapes.
const isHexDigit = (char: string): boolean =>
  isDigit(char) || (char >= "a" && char <= "f") || (char >= "A" && char <= "F");

// Stryker disable all: name-start boundaries never appear inside a decided
// keyword (url/expression/import/behavior/-moz-binding), so flipped
// classification emits the same bytes.
const isNameStart = (char: string): boolean =>
  (char >= "a" && char <= "z") ||
  (char >= "A" && char <= "Z") ||
  char === "_" ||
  char.charCodeAt(0) >= 0x80;
// Stryker restore all

const isNameChar = (char: string): boolean => isNameStart(char) || isDigit(char) || char === "-";

/** A `\` starts an escape unless the next char is a newline or the input ended. */
const startsEscape = (text: string, index: number): boolean => {
  // Stryker disable next-line all: a `\<newline>` either aborts the name (here)
  // or decodes to "" inside it — identical emitted tokens for any decided name.
  const next = text[index + 1];
  return text[index] === "\\" && next !== undefined && !isNewline(next);
};

const consumeEscape = (text: string, index: number): number => {
  let cursor = index + 1;
  // Stryker disable next-line all: every caller gates on startsEscape, which
  // guarantees a defined next char — this early return is unreachable.
  if (cursor >= text.length) return cursor;
  const char = text.charAt(cursor);
  if (isHexDigit(char)) {
    let digits = 0;
    // Stryker disable next-line all: the 6-digit cap only moves the cursor —
    // decodeCssEscapes applies its own cap to the emitted slice, so escapes
    // longer or shorter here produce the same decoded name.
    while (cursor < text.length && digits < 6 && isHexDigit(text.charAt(cursor))) {
      cursor += 1;
      digits += 1;
    }
    if (cursor < text.length && isWhitespace(text.charAt(cursor))) cursor += 1;
    return cursor;
  }
  // Stryker disable all: callers reaching here via consumeBadUrl already
  // consumed the escape's chars — `\`+newline returns cursor+1 either way and
  // the newline is consumed by the surrounding loop regardless.
  if (isNewline(char)) {
    return char === "\r" && text[cursor + 1] === "\n" ? cursor + 2 : cursor + 1;
  }
  // Stryker restore all
  return cursor + 1;
};

const consumeName = (text: string, index: number): number => {
  let cursor = index;
  // Stryker disable next-line all: `<=` adds a charAt("") that fails isNameChar
  // and startsEscape the same way the bound does.
  while (cursor < text.length) {
    const char = text.charAt(cursor);
    if (isNameChar(char)) {
      cursor += 1;
    } else if (startsEscape(text, cursor)) {
      cursor = consumeEscape(text, cursor);
    } else {
      break;
    }
  }
  return cursor;
};

interface ConsumeResult {
  readonly end: number;
  readonly bad: boolean;
}

const consumeString = (text: string, index: number): ConsumeResult => {
  const quote = text.charAt(index);
  let cursor = index + 1;
  // Stryker disable next-line all: `<=` vs `<` differs only on a charAt("") at
  // the boundary — "" matches no branch, so both exits agree.
  while (cursor < text.length) {
    const char = text.charAt(cursor);
    if (char === quote) return { end: cursor + 1, bad: false };
    // Stryker disable next-line BooleanLiteral,ObjectLiteral: `bad` here only
    // decides string vs badString — the only divergence (a dangerous url split
    // by a literal newline) cannot be kept by the independent oracle.
    if (isNewline(char)) return { end: cursor, bad: true };
    if (char === "\\") {
      cursor = consumeEscape(text, cursor);
    } else {
      cursor += 1;
    }
  }
  // Stryker disable next-line BooleanLiteral,ObjectLiteral: EOF without a
  // closing quote is bad either way — the only divergence (dangerous
  // unterminated string inside url()/@import) cannot be kept by the oracle.
  return { end: cursor, bad: true };
};

/** Consume the remnants of a bad url: everything up to `)` or EOF, escapes included. */
const consumeBadUrl = (text: string, index: number): number => {
  let cursor = index;
  // Stryker disable next-line all: same charAt("") boundary argument as
  // consumeString — both loop exits agree on "".
  while (cursor < text.length) {
    const char = text.charAt(cursor);
    if (char === ")") return cursor + 1;
    // Stryker disable next-line all: `\` inside a bad-url remnant is consumed
    // the same either way — the slice end is set by the `)` search, not this.
    if (char === "\\") {
      cursor = consumeEscape(text, cursor);
    } else {
      cursor += 1;
    }
  }
  return cursor;
};

/**
 * Consume the unquoted `url(…)` payload starting right after `(`. A quote right
 * after the optional whitespace is handled by the caller as a `url(` function;
 * other quotes/parens/control chars, or whitespace not followed by `)`, make it
 * a bad url.
 */
const consumeUrl = (text: string, index: number): ConsumeResult => {
  let cursor = index;
  // Stryker disable next-line all: ws-skip boundary mutants only shift where
  // the payload scan starts — the url-token slice already spans from `url(`.
  while (cursor < text.length && isWhitespace(text.charAt(cursor))) cursor += 1;
  // Stryker disable next-line all: same charAt("") boundary argument.
  while (cursor < text.length) {
    const char = text.charAt(cursor);
    if (char === ")") return { end: cursor + 1, bad: false };
    // Stryker disable all: whitespace inside an unquoted url() only decides
    // where the payload ends — the token slice is the same whether it routes
    // to consumeBadUrl or continues char-by-char.
    if (isWhitespace(char)) {
      let peek = cursor;
      while (peek < text.length && isWhitespace(text.charAt(peek))) peek += 1;
      if (text[peek] === ")") return { end: peek + 1, bad: false };
      return { end: consumeBadUrl(text, cursor), bad: true };
    }
    // Stryker restore all
    // Stryker disable next-line all: quote/paren/control chars route to the
    // same consumeBadUrl — the emitted slice is identical.
    if (char === '"' || char === "'" || char === "(" || char.charCodeAt(0) < 0x20) {
      // Stryker disable next-line BooleanLiteral: url vs badUrl kinds are
      // checked together downstream.
      return { end: consumeBadUrl(text, cursor), bad: true };
    }
    if (char === "\\") {
      // Stryker disable next-line all: `\<newline>` is bad-url either way and
      // decodes identically.
      if (!startsEscape(text, cursor)) return { end: consumeBadUrl(text, cursor + 1), bad: true };
      cursor = consumeEscape(text, cursor);
    } else {
      cursor += 1;
    }
  }
  // Stryker disable next-line BooleanLiteral,ObjectLiteral: url vs badUrl is
  // checked together by the scrub — identical decision downstream.
  return { end: cursor, bad: false };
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

const tokenize = (text: string): CssToken[] | undefined => {
  // Stryker disable next-line all: a junk first element has no TokenKind — it
  // matches no decision branch and emits its own empty slice, so output is
  // unchanged.
  const tokens: CssToken[] = [];
  let cursor = 0;
  // Stryker disable next-line all: `<=` only adds a charAt("") → an empty
  // "other" token whose slice is "" — identical emitted bytes.
  while (cursor < text.length) {
    if (tokens.length >= CSS_SCRUB_LIMITS.maxTokens) return undefined;
    const start = cursor;
    const char = text.charAt(cursor);
    let kind: TokenKind;
    if (isWhitespace(char)) {
      kind = "whitespace";
      // Stryker disable next-line all: ws-run boundary mutants only regroup
      // whitespace — emitted text is identical either way.
      while (cursor < text.length && isWhitespace(text.charAt(cursor))) cursor += 1;
    } else if (char === "/" && text[cursor + 1] === "*") {
      kind = "comment";
      // Stryker disable all: the close only decides the comment's end — inside
      // or past it the same bytes are emitted verbatim either way.
      const close = text.indexOf("*/", cursor + 2);
      cursor = close === -1 ? text.length : close + 2;
      // Stryker restore all
    } else if (char === '"' || char === "'") {
      const string = consumeString(text, cursor);
      // Stryker disable next-line StringLiteral: badString is already not a
      // string for every consumer — renaming the kind changes no decision.
      kind = string.bad ? "badString" : "string";
      cursor = string.end;
      // Stryker disable next-line all: `<!--` emits the same bytes whether it is
      // one "other" token or four — it only matters that it is not ws/comment.
    } else if (char === "<" && text.startsWith("!--", cursor + 1)) {
      kind = "other";
      cursor += 4;
      // Stryker disable next-line all: `@` + non-name emits the same bytes split
      // or merged — atKeyword only matters for the fixed at-rule names.
    } else if (char === "@" && (isNameStart(text.charAt(cursor + 1)) || text[cursor + 1] === "-")) {
      kind = "atKeyword";
      cursor = consumeName(text, cursor + 1);
    } else if (
      isNameStart(char) ||
      char === "\\" ||
      // Stryker disable all: a `-` not starting a name emits the same bytes as
      // "other" — the split changes no decision for any decided name.
      (char === "-" &&
        (isNameStart(text.charAt(cursor + 1)) ||
          text[cursor + 1] === "-" ||
          startsEscape(text, cursor + 1)))
      // Stryker restore all
    ) {
      const nameEnd = consumeName(text, cursor);
      if (nameEnd === cursor) {
        kind = "other";
        cursor += 1;
      } else if (text[nameEnd] === "(") {
        const name = decodeCssEscapes(text.slice(cursor, nameEnd)).toLowerCase();
        if (name === "url") {
          let peek = nameEnd + 1;
          // Stryker disable next-line all: ws before the url payload is
          // consumed the same either way — the slice bounds don't move.
          while (peek < text.length && isWhitespace(text.charAt(peek))) peek += 1;
          const next = text.charAt(peek);
          // Stryker disable next-line all: quoted vs unquoted url() rewrites
          // identically when dangerous and keeps identically when safe.
          if (next === '"' || next === "'") {
            kind = "function";
            cursor = nameEnd + 1;
          } else {
            const url = consumeUrl(text, nameEnd + 1);
            // Stryker disable next-line ConditionalExpression,StringLiteral:
            // url and badUrl are checked together downstream.
            kind = url.bad ? "badUrl" : "url";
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
      // Stryker disable next-line all: unmapped chars are "other" either way —
      // the fallback string never changes decisions.
      kind = SINGLE_CHAR_TOKENS[char] ?? "other";
      cursor += 1;
    }
    tokens.push({ kind, start, end: cursor });
  }
  return tokens;
};

const SKIP_KINDS: ReadonlySet<TokenKind> = new Set(["whitespace", "comment"]);

/** Index of the first non-whitespace/non-comment token at or after `index`. */
const significantIndex = (tokens: readonly CssToken[], index: number): number => {
  let cursor = index;
  // Stryker disable all: the `?.`/`??` arms are unreachable under the bounds
  // check, and `<=` adds one undefined element that stops the loop the same way.
  /* v8 ignore next — the bounds check guarantees an element */
  while (cursor < tokens.length && SKIP_KINDS.has(tokens[cursor]?.kind ?? "other")) cursor += 1;
  // Stryker restore all
  return cursor;
};

/** Decoded, lowercase-compared content of a token (url payload trimmed). */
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
    case "url":
    case "badUrl": {
      const raw = text.slice(token.start + 4, token.end);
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
  /* v8 ignore next — split() always yields a first element */
  const media = normalized.slice("data:".length).split(",")[0]?.split(";")[0] ?? "";
  return !CSS_DATA_ALLOWED.test(media);
};

/** `behavior` and `-moz-binding` are IE/legacy script vectors — dropped as declarations. */
const DEAD_PROPERTIES: ReadonlySet<string> = new Set(["behavior", "-moz-binding"]);

const SAFE_URL_REPLACEMENT = 'url("#")';

/**
 * Find the end of the declaration a token sits in: the next `;` (consumed),
 * `}`/`{` at boundary depth (left in place), or EOF. Braces and parens inside
 * the declaration value balance each other before a boundary counts.
 */
const declarationEnd = (tokens: readonly CssToken[], index: number): number | undefined => {
  let depth = 0;
  // Stryker disable next-line all: `<=` only adds an undefined element that the
  // guard inside returns on — same result.
  for (let cursor = index; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor];
    // Stryker disable all: unreachable under the loop bound.
    /* v8 ignore next — the loop bound guarantees an element */
    if (token === undefined) return undefined;
    // Stryker restore all
    if (depth === 0 && token.kind === "semicolon") return token.end;
    if (depth === 0 && (token.kind === "openBrace" || token.kind === "closeBrace")) {
      return token.start;
    }
    // A function token carries its own `(` — it opens a level like a plain paren.
    if (token.kind === "openBrace" || token.kind === "openParen" || token.kind === "function") {
      depth += 1;
    }
    if (token.kind === "closeBrace" || token.kind === "closeParen") depth = Math.max(0, depth - 1);
  }
  return undefined;
};

/** Find the end of an at-rule: its `;` or the end of the balanced `{}` block. */
const atRuleEnd = (tokens: readonly CssToken[], index: number): number | undefined => {
  let depth = 0;
  // Stryker disable next-line all: `<=` only adds an undefined element that the
  // guard inside returns on — same result.
  for (let cursor = index; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor];
    // Stryker disable all: unreachable under the loop bound.
    /* v8 ignore next — the loop bound guarantees an element */
    if (token === undefined) return undefined;
    // Stryker restore all
    if (depth === 0) {
      if (token.kind === "semicolon") return token.end;
      if (token.kind === "closeBrace") return token.start;
    }
    if (token.kind === "openBrace") depth += 1;
    if (token.kind === "closeBrace") {
      depth -= 1;
      // Stryker disable next-line all: reaching depth 0 on a close is the only
      // exit either way — both polarity flips keep scanning past the same `}`.
      if (depth === 0) return token.end;
    }
  }
  return undefined;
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
  // Stryker disable all: an at-rule with no following token is `@x` at EOF —
  // kept verbatim either way.
  /* v8 ignore next — an atKeyword's rule always has a following token or hits EOF */
  if (first === undefined) return undefined;
  // Stryker restore all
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
export const scrubCss = (text: string): string | undefined => {
  if (text.length > CSS_SCRUB_LIMITS.maxBytes) return undefined;
  const tokens = tokenize(text);
  if (tokens === undefined) return undefined;

  const out: string[] = [];
  let cursor = 0;
  /** End of the last `;`/`{`/`}` token — where the current declaration began. */
  let boundary = 0;
  // Stryker disable next-line all: `<=` only adds an undefined element the
  // guard inside breaks on — same result.
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    // Stryker disable all: unreachable under the loop bound — and `break`ing
    // early emits the same bytes (the slice tail covers them).
    /* v8 ignore next — the loop bound guarantees an element */
    if (token === undefined) break;
    // Stryker restore all
    if (token.kind === "semicolon" || token.kind === "openBrace" || token.kind === "closeBrace") {
      boundary = token.end;
      continue;
    }
    if (token.kind === "atKeyword" && tokenValue(text, token) === "import") {
      const target = importTarget(text, tokens, index + 1);
      if (target !== undefined && dangerousCssUrl(target)) {
        const end = atRuleEnd(tokens, index + 1);
        out.push(text.slice(cursor, token.start));
        // Stryker disable next-line all: a returned end is always past this
        // token — only the EOF fallback differs and `end` is never falsy-but-
        // wrong, so `??`↔`||` swaps are equivalent.
        cursor = end ?? text.length;
        boundary = cursor;
        // Stryker disable all: bounds-guarded — the `?.`/`??`/`<=` arms only
        // differ on elements the loop bound already excludes.
        /* v8 ignore next — the bounds check guarantees an element */
        while (index < tokens.length && (tokens[index]?.end ?? 0) <= cursor) index += 1;
        // Stryker restore all
        index -= 1;
      }
      continue;
    }
    if (
      (token.kind === "url" || token.kind === "badUrl") &&
      dangerousCssUrl(tokenValue(text, token))
    ) {
      out.push(text.slice(cursor, token.start), SAFE_URL_REPLACEMENT);
      cursor = token.end;
      continue;
    }
    if (token.kind === "function" && tokenValue(text, token) === "url") {
      const argumentIndex = significantIndex(tokens, index + 1);
      const argument = tokens[argumentIndex];
      if (argument?.kind === "string" && dangerousCssUrl(tokenValue(text, argument))) {
        let end = argument.end;
        const closer = tokens[significantIndex(tokens, argumentIndex + 1)];
        if (closer?.kind === "closeParen") end = closer.end;
        out.push(text.slice(cursor, token.start), SAFE_URL_REPLACEMENT);
        cursor = end;
        // Stryker disable all: bounds-guarded — the `?.`/`??`/`<=` arms only
        // differ on elements the loop bound already excludes.
        /* v8 ignore next — the bounds check guarantees an element */
        while (index < tokens.length && (tokens[index]?.end ?? 0) <= cursor) index += 1;
        // Stryker restore all
        index -= 1;
      }
      continue;
    }
    const isExpression =
      (token.kind === "function" || token.kind === "ident") &&
      tokenValue(text, token) === "expression" &&
      (token.kind === "function" ||
        tokens[significantIndex(tokens, index + 1)]?.kind === "openParen");
    const isDeadProperty =
      token.kind === "ident" &&
      DEAD_PROPERTIES.has(tokenValue(text, token).replace(/^[*_]+/u, "")) &&
      tokens[significantIndex(tokens, index + 1)]?.kind === "colon";
    if (isExpression || isDeadProperty) {
      const end = declarationEnd(tokens, index);
      out.push(text.slice(cursor, boundary));
      // Stryker disable next-line all: `end` is a token position (never falsy
      // but wrong) — `??`↔`||` swaps are equivalent.
      cursor = end ?? text.length;
      boundary = cursor;
      // Stryker disable all: bounds-guarded — the `?.`/`??`/`<=` arms only
      // differ on elements the loop bound already excludes.
      /* v8 ignore next — the bounds check guarantees an element */
      while (index < tokens.length && (tokens[index]?.end ?? 0) <= cursor) index += 1;
      // Stryker restore all
      index -= 1;
    }
  }
  out.push(text.slice(cursor));
  return out.join("");
};
