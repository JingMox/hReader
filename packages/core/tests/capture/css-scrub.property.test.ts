// fast-check contract for the capture CSS scrub: generated stylesheets built
// from escaped/unescaped names, strings, bad strings, comments and url tokens
// must come back with no dangerous decoded URL in url()/string/@import
// positions, and scrubbing must be idempotent. The decode danger check mirrors
// the hand-written oracle in sanitize-capture.test.ts.

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { decodeCssEscapes, scrubCss } from "../../src/css/scrub";

// URL-shaped names stay atomic pieces: a comment or whitespace can never sit
// inside the `url(` spelling, so the decoded-scan below only ever meets real
// url()/string tokens — `u`+comment+`rl(` and `url\28` shapes are not url
// functions in a browser and this generator cannot produce them.
const URL_NAME = fc.constantFrom(
  "url",
  "URL",
  "u\\72 l",
  "\\75 rl",
  "\\75\\72\\6c",
  "u\\000072l",
  "U\\52 L",
);

const FN_NAME = fc.constantFrom(
  "image-set",
  "-webkit-image-set",
  "image",
  "cross-fade",
  "calc",
  "var",
  "im\\61ge-set",
  "src",
);

const PAYLOAD = fc.constantFrom(
  "javascript:x",
  "javascript:alert(1)",
  "vbscript:x",
  "jav\\61script:x",
  "java\tscript:x",
  "data:text/html,x",
  "data:text/css,a{b:c}",
  "data:application/pdf,x",
  "data:image/png;base64,AAAA",
  "data:font/woff2;base64,AAAA",
  "a.png",
  "https://ok.example/x",
  "#frag",
  "",
);

const QUOTED = PAYLOAD.map((p) => `"${p}"`);

const urlToken = fc.tuple(URL_NAME, PAYLOAD).map(([name, payload]) => `${name}(${payload})`);
const urlFunction = fc.tuple(URL_NAME, QUOTED).map(([name, arg]) => `${name}(${arg})`);
const fnToken = fc
  .tuple(FN_NAME, QUOTED, fc.constantFrom("", " 1x", ",red"))
  .map(([name, arg, tail]) => `${name}(${arg}${tail})`);

const piece = fc.oneof(
  { weight: 4, arbitrary: urlToken },
  { weight: 3, arbitrary: urlFunction },
  { weight: 3, arbitrary: fnToken },
  { weight: 2, arbitrary: QUOTED },
  {
    weight: 1,
    arbitrary: fc.constantFrom(
      '"unterminated',
      "'unterminated",
      '"a\\\nb"',
      "url(a b)",
      'url(x"y)',
      "url(a\\\nb)",
      "url(",
      "url()",
      "url( ",
    ),
  },
  {
    weight: 2,
    arbitrary: fc.constantFrom(
      "behavior:url(x)",
      "-moz-binding:url(x)",
      "-\\6d oz-binding:url(x)",
      "x:expression(y)",
      "x:e\\78 pression(y)",
      "x:expression (y)",
    ),
  },
  {
    weight: 2,
    arbitrary: fc.constantFrom(
      "@import",
      "@\\69mport",
      "@\\69 mport",
      "@\\000069mport",
      "@IMPORT",
      "@im\\70ort",
      "@import url",
      "@import url(",
      "@namespace",
      "@charset",
      "@font-feature-values",
    ),
  },
  { weight: 2, arbitrary: fc.constantFrom("/*c*/", "/* x */", "p{", "}", "{", "@media s{") },
  {
    weight: 2,
    arbitrary: fc.constantFrom(
      "a",
      ":",
      ";",
      "(",
      ")",
      "--x",
      "content:",
      "background:",
      " ",
      "\n",
      "\t",
      "  ",
      "1x",
    ),
  },
);

const cssArb: fc.Arbitrary<string> = fc
  .array(piece, { minLength: 1, maxLength: 24 })
  .map((pieces) => pieces.join(""));

const CSS_COMMENT = /\/\*[^]*?\*\//gu;
const CSS_STRING = /"([^"]*)"|'([^']*)'/gu;
// `url(` preceded by a name char (`@importurl(`) is part of a longer ident,
// not a url token — the same applies to `-webkit-image-set` style prefixes.
const CSS_URL = /(?<![\w\\-])url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/giu;
const CSS_IMPORT = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^);,{]*))/giu;
const CSS_DATA_ALLOWED =
  /^(?:image|font)\/|^application\/(?:x-)?font-|^application\/vnd\.ms-fontobject$/iu;

const urlDangerous = (raw: string): boolean => {
  const normalized = raw.replaceAll(/[\s\p{Cc}]/gu, "").toLowerCase();
  if (normalized.startsWith("javascript:") || normalized.startsWith("vbscript:")) return true;
  if (!normalized.startsWith("data:")) return false;
  const media = normalized.slice("data:".length).split(",")[0]?.split(";")[0] ?? "";
  return !CSS_DATA_ALLOWED.test(media);
};

/* Re-tokenize the scrubbed output approximately the way the scrub does: strip
   comments (their text is inert), judge every string literal's decoded content
   as a URL, then remove the strings and judge the remaining url()/@import
   payloads. String contents like "url(javascript:x)" are inert and pass the
   string check — removing them first avoids a false positive on the url scan. */
const dangerousIn = (css: string): readonly string[] => {
  const decoded = decodeCssEscapes(css).replaceAll(CSS_COMMENT, "");
  const found: string[] = [];
  for (const match of decoded.matchAll(CSS_STRING)) {
    const value = match[1] ?? match[2] ?? "";
    if (urlDangerous(value)) found.push(`string ${value}`);
  }
  const withoutStrings = decoded.replaceAll(CSS_STRING, "");
  for (const match of withoutStrings.matchAll(CSS_URL)) {
    const url = match[1] ?? match[2] ?? match[3] ?? "";
    if (urlDangerous(url)) found.push(`url(${url})`);
  }
  for (const match of withoutStrings.matchAll(CSS_IMPORT)) {
    const url = (match[1] ?? match[2] ?? match[3] ?? "").replace(/url\(|\)/giu, "");
    if (urlDangerous(url)) found.push(`@import ${url}`);
  }
  return found;
};

const RUNS = { numRuns: 200 };

describe("css scrub property", () => {
  it("should never emit a dangerous decoded URL in url(), string or @import positions", () => {
    fc.assert(
      fc.property(cssArb, (css) => {
        const out = scrubCss(css);
        if (out === undefined) return; // bounds exceed: the caller drops the element
        expect(dangerousIn(out), `input: ${css}`).toEqual([]);
      }),
      RUNS,
    );
  });

  it("should be idempotent on every generated input", () => {
    fc.assert(
      fc.property(cssArb, (css) => {
        const out = scrubCss(css);
        if (out === undefined) return;
        expect(scrubCss(out)).toBe(out);
      }),
      RUNS,
    );
  });
});
