// This layer pins the css url tokenizer/rewriter: comment- and string-aware
// scanning, `@import` grammar (url-or-string first, prelude preserved), escape
// decoding, the token budget, and the splice rewrite's correctness — including
// a fast-check round-trip proving replaced spans never corrupt the rest.

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { decodeCssEscapes, rewriteCssUrls, tokenizeCssUrls } from "../src/css.ts";

const urls = (text: string, max = 10_000): readonly string[] =>
  tokenizeCssUrls(text, max).map((t) => t.url);

describe("css tokenizer", () => {
  it("should extract url() in every quoting form", () => {
    expect(
      urls(`a{background:url(x.png)}b{background: url( 'y.png' )}c{background:url("z.png")}`),
    ).toEqual(["x.png", "y.png", "z.png"]);
  });

  it("should match the url keyword case-insensitively and across whitespace/comments", () => {
    expect(
      urls(`a{background:URL(A.png)}b{background:uRl/*c*/( B.png )}c{background:url\n(C.png)}`),
    ).toEqual(["A.png", "B.png", "C.png"]);
  });

  it("should not extract urls inside comments or strings", () => {
    expect(
      urls(`/* url(f1.png) */ a{content:"url(f2.png)";b:'url(f3.png)'} url(real.png)`),
    ).toEqual(["real.png"]);
  });

  it("should keep scanning after an unterminated comment and an unterminated string", () => {
    expect(urls(`/* never closed url(a.png)`)).toEqual([]);
    expect(urls(`a{content:"never closed url(a.png)`)).toEqual([]);
  });

  it("should decode escapes inside the url argument", () => {
    expect(urls(`a{background:url("a\\\\)b.png")}b{background:url(c\\)d.png)}`)).toEqual([
      "a\\)b.png",
      "c)d.png",
    ]);
  });

  it("should resolve hex escapes (up to 6 digits + one whitespace) and literal escapes", () => {
    expect(decodeCssEscapes(`\\41.png`)).toBe("A.png");
    expect(decodeCssEscapes(`\\000041x`)).toBe("Ax");
    expect(decodeCssEscapes(`\\41 x`)).toBe("Ax");
    expect(decodeCssEscapes(`\\.png`)).toBe(".png");
    expect(decodeCssEscapes(`a\\\nb`)).toBe("ab");
    expect(decodeCssEscapes(`a\\\r\nb`)).toBe("ab");
    expect(decodeCssEscapes(`end\\`)).toBe("end");
  });

  it("should replace the zero and out-of-range escape codepoints with U+FFFD", () => {
    expect(decodeCssEscapes(`\\0`)).toBe("�");
    expect(decodeCssEscapes(`\\110000`)).toBe("�");
  });

  it("should treat a lone trailing backslash as nothing", () => {
    expect(decodeCssEscapes(`trailing\\`)).toBe("trailing");
    expect(urls(`a{background:url(x.png\\`)).toEqual(["x.png"]);
  });

  it("should extract @import urls in both string and url() form, preserving the prelude", () => {
    const css = `@import "a.css" screen and (min-width: 1px);@import url(b.css) layer(x) supports(display:grid);`;
    const toks = tokenizeCssUrls(css, 100);
    expect(toks.map((t) => [t.kind, t.url])).toEqual([
      ["import", "a.css"],
      ["import", "b.css"],
    ]);
    const out = rewriteCssUrls(css, (url) => `R(${url})`, 100);
    expect(out.text).toBe(
      `@import url("R(a.css)") screen and (min-width: 1px);@import url("R(b.css)") layer(x) supports(display:grid);`,
    );
  });

  it("should skip comments between @import and its url", () => {
    expect(urls(`@import /*c*/ "a.css";@import/**/url(b.css);`)).toEqual(["a.css", "b.css"]);
  });

  it("should not emit a token for a malformed @import, and should resume at the next ;", () => {
    const css = `@import foo bar; x{background:url(real.png)}`;
    expect(urls(css)).toEqual(["real.png"]);
    expect(urls(`@import;`)).toEqual([]);
    expect(urls(`@import`)).toEqual([]);
  });

  it("should stop @import scanning at an unterminated statement", () => {
    expect(urls(`@import`)).toEqual([]);
    expect(urls(`@import foo`)).toEqual([]);
  });

  it("should extract other at-rule urls only as ordinary url() tokens", () => {
    const css = `@font-face{font-family:x;src:url(f.woff2)}@media (min-width:1px){a{background:url(b.png)}}`;
    expect(tokenizeCssUrls(css, 100).map((t) => t.kind)).toEqual(["url", "url"]);
  });

  it("should not treat url inside a declaration value string as a token", () => {
    expect(urls(`a{content:"see url(x.png)"}`)).toEqual([]);
  });

  it("should stop producing tokens past the token budget", () => {
    const css = `a{background:url(1.png)}b{background:url(2.png)}`;
    const toks = tokenizeCssUrls(css, 1);
    expect(toks.map((t) => t.url)).toEqual(["1.png"]);
    // Over-budget urls stay as-authored (their spans are never spliced).
    expect(rewriteCssUrls(css, () => "R", 1).text).toBe(
      `a{background:url("R")}b{background:url(2.png)}`,
    );
  });

  it("should report an empty url argument as an empty token", () => {
    const toks = tokenizeCssUrls(`a{background:url()}b{background:url( )}`, 10);
    expect(toks.map((t) => t.url)).toEqual(["", ""]);
  });

  it("should re-emit every token as a quoted url() form covering the whole token", () => {
    const css = `a{background:url( 'x.png' );background:url(y.png)}`;
    const out = rewriteCssUrls(css, () => "NEW", 10);
    expect(out.text).toBe(`a{background:url("NEW");background:url("NEW")}`);
  });

  it("should re-emit an unreplaced url in quoted form rather than its source text", () => {
    const css = `/* url(c.png) */ @import "i.css" screen; a{background:url('a.png')};`;
    expect(rewriteCssUrls(css, () => undefined, 10).text).toBe(
      `/* url(c.png) */ @import url("i.css") screen; a{background:url("a.png")};`,
    );
  });

  it("should receive url and kind for every token in order", () => {
    const css = `@import "i.css"; a{background:url(a.png)}`;
    const seen: [string, string][] = [];
    const out = rewriteCssUrls(
      css,
      (url, kind) => {
        seen.push([kind, url]);
        return `R:${kind}`;
      },
      10,
    );
    expect(seen).toEqual([
      ["import", "i.css"],
      ["url", "a.png"],
    ]);
    expect(out.urls).toEqual(["i.css", "a.png"]);
  });

  it("should not corrupt the sheet for arbitrary css (round-trip property)", () => {
    const atoms = fc.constantFrom(
      `url(a.png)`,
      `url( 'b.png' )`,
      `url("c,d.png")`,
      `@import "i.css" screen;`,
      `@import url(j.css);`,
      `/* url(z.png) */`,
      `a{content:"url(s.png)"}`,
      `b{background:#fff}`,
      `\\\\`,
      `"`,
      `'`,
    );
    fc.assert(
      fc.property(fc.array(atoms, { minLength: 0, maxLength: 12 }), (parts) => {
        const css = parts.join("");
        const toks = tokenizeCssUrls(css, 100);
        // token spans are ordered, non-overlapping, and re-derive the stored url span
        let prev = 0;
        for (const t of toks) {
          expect(t.start).toBeLessThanOrEqual(t.end);
          expect(t.start).toBeGreaterThanOrEqual(prev);
          prev = t.end;
        }
        const out = rewriteCssUrls(css, () => "REPLACED", 100);
        // every token's full span was spliced as url("REPLACED"); text outside
        // the spans is byte-identical
        let rebuilt = "";
        let cursor = 0;
        for (const t of toks) {
          rebuilt += css.slice(cursor, t.spanStart) + `url("REPLACED")`;
          cursor = t.spanEnd;
        }
        rebuilt += css.slice(cursor);
        expect(out.text).toBe(rebuilt);
        // an all-undefined pass re-emits each url in the same quoted form —
        // re-tokenizing decodes to exactly the original urls
        const again = rewriteCssUrls(css, () => undefined, 100).text;
        expect(tokenizeCssUrls(again, 100).map((t) => t.url)).toEqual(toks.map((t) => t.url));
      }),
      { numRuns: 200 },
    );
  });

  it("should survive adversarial nesting without losing later tokens", () => {
    const css = `a{background:url("inner)url(x.png)")}b{background:url(y.png)}`;
    // The quoted string's ) does not close url( — the real close is after the string.
    expect(urls(css)).toEqual(["inner)url(x.png)", "y.png"]);
  });

  it("should not treat an escaped ident as the url keyword", () => {
    // `we\ird` scans as an ident containing an escape — never a url( token.
    expect(urls(`a{background:we\\ird(x.png)}`)).toEqual([]);
  });

  it("should treat a backslash-CR without LF as a line continuation", () => {
    expect(decodeCssEscapes(`a\\\rb`)).toBe("ab");
  });
});
