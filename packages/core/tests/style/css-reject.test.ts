// This layer: `assertThemeSafe`'s reject side — external links or escaped <style> are always
// invalid_theme, and the error message names the evidence.

import { describe, expect, it } from "vitest";

import { assertThemeSafe } from "../../src/style/css";
import { HrError } from "../../src/hr-error";

const errorFor = (css: string): HrError => {
  try {
    assertThemeSafe(css);
  } catch (error: unknown) {
    if (error instanceof HrError) return error;
    throw error;
  }
  throw new Error("expected invalid_theme but nothing was thrown");
};

describe("assertThemeSafe · @import and escapes", () => {
  it.each([
    ["@import (verbatim)", '@import "x.css";'],
    ["@IMPORT (uppercase)", '@IMPORT url("x.css");'],
    ["@import glued to a comment", "/*x*/@import 'y.css';"],
    ["@import without a space", "@import'z.css';"],
    ["</style escape", "body{color:red}</style><script>alert(1)</script>"],
    ["< inside a string", '.a::after{content:"<"}'],
  ])("should reject %s with invalid_theme", (_label, css) => {
    const error = errorFor(css);

    expect(error.code).toBe("invalid_theme");
    expect(error.message.length).toBeGreaterThan(0);
    expect(error).not.toBeInstanceOf(SyntaxError);
  });
});

describe("assertThemeSafe · remote and dangerous url()", () => {
  it.each([
    ["javascript: (lowercase)", ".a{background:url(javascript:alert(1))}"],
    ["JaVaScRiPt: (mixed case)", ".a{background:url('JaVaScRiPt:alert(1)')}"],
    ["javascript: without url()", ".a{background:javascript:alert(1)}"],
    ["url(http://)", ".a{background:url(http://evil.example/x.png)}"],
    ["uRl(HTTP://) mixed case", ".a{background:uRl(HTTP://evil.example/x.png)}"],
    ["url('https://')", ".a{background:url('https://evil.example/x.png')}"],
    ["protocol-relative url(//evil)", ".a{background:url(//evil.example/x.png)}"],
    ["protocol-relative with quotes", '.a{background:url("//evil.example/x.png")}'],
    ["@font-face external link", "@font-face{font-family:x;src:url(https://cdn.example/x.woff2)}"],
    ["data:text/html", ".a{background:url(data:text/html,<svg onload=alert(1)>)}"],
    ["mailto:", ".a{background:url(mailto:a@b.c)}"],
    ["blob:", ".a{background:url(blob:https://x/y)}"],
    ["file:", ".a{background:url(file:///etc/passwd)}"],
    ["an unclosed url(", ".a{background:url(https://evil.example/x"],
    ["an unclosed http url(", ".a{background:url(http://evil.example/x"],
    ["an unclosed protocol-relative url(", ".a{background:url(//evil.example/x"],
    ["an unclosed url( with quote and whitespace", ".a{background:url( 'http://evil.example/x"],
    [
      "a non-http scheme with a space between url and (",
      ".a{background:url (ftp://evil.example/x)}",
    ],
    ["a quoted non-http scheme", '.a{background:url("ftp://evil.example/x")}'],
    ["an external scheme ending in an anchor", ".a{background:url(ftp://evil.example/x#)}"],
    ["an unclosed http url( with a single quote", ".a{background:url('http://evil.example/x"],
    ["an http url( with whitespace inside quotes", '.a{background:url(" http://evil.example/x")}'],
    ["a pseudo-scheme with a space between url and (", ".a{background:url (javascript:alert(1))}"],
    ["an uppercase pseudo-scheme", ".a{background:url(JAVASCRIPT:alert(1))}"],
    [
      "a pseudo-scheme with several blanks between url( and the argument",
      ".a{background:url(  javascript:alert(1)  )}",
    ],
  ])("should reject %s with invalid_theme", (_label, css) => {
    expect(errorFor(css).code).toBe("invalid_theme");
  });

  it("should keep the message actionable (mentions url())", () => {
    expect(errorFor(".a{background:url(ftp://files.example/x)}").message).toContain("url()");
  });

  it("should name the offense for a protocol-relative url", () => {
    expect(errorFor(".a{background:url(http://evil.example/x)}").message).toContain("外部资源");
  });

  it("should echo the offending argument trimmed in the message", () => {
    expect(errorFor('.a{background:url("ftp://files.example/x")}').message).toContain(
      "ftp://files.example/x",
    );
  });
});

describe("assertThemeSafe · escapes are unescaped before judging", () => {
  it.each([
    ["hex-escaped http", ".a{background:url(\\68 ttp://evil.example/x.png)}"],
    ["hex-escaped @import", "@im\\70 ort 'x.css';"],
    ["hex-escaped javascript:", ".a{background:url(java\\73 cript:alert(1))}"],
    ["hex-escaped url(", ".a{background:u\\72l(http://evil.example/x.png)}"],
    ["an escaped protocol-relative address", ".a{background:\\75 rl(//evil.example/x.png)}"],
    ["an escaped @import (no space)", "\\40 import 'y.css';"],
    ["mixed case + escape", ".a{background:URL(\\68 ttp://evil.example/x.png)}"],
    ["single-char-escaped javascript:", ".a{background:url(javascript\\:alert(1))}"],
    ["single-char-escaped @import", "@im\\port 'x.css';"],
    ["single-char-escaped url(", ".a{background:u\\rl(http://evil.example/x.png)}"],
  ])("should reject %s with invalid_theme", (_label, css) => {
    expect(errorFor(css).code).toBe("invalid_theme");
  });

  it("should allow an @import that only exists inside a comment", () => {
    expect(() => {
      assertThemeSafe("/* @import url(x.css); */\nbody{color:#111}");
    }).not.toThrow();
    expect(() => {
      assertThemeSafe("/*! 版权注释里的 @import url(x.css) 也不算威胁 */\nbody{margin:0}");
    }).not.toThrow();
  });
});

describe("assertThemeSafe · comment-broken words and line-continuation escapes", () => {
  it.each([
    ["unclosed url( + protocol-relative", ".a{background:url('//evil.example/x"],
    ["unclosed url( + whitespace", ".a{background:url(  http://evil.example/x"],
  ])("should reject %s with invalid_theme", (_label, css) => {
    expect(errorFor(css).code).toBe("invalid_theme");
  });

  it("should allow a comment that breaks a scheme token mid-word", () => {
    expect(() => {
      assertThemeSafe(".a{background:url(java/**/script:x)}");
    }).not.toThrow();
  });

  it("should echo the offending url argument in the error message", () => {
    expect(errorFor(".a{background:url(ftp://files.example/x.png)}").message).toContain(
      "ftp://files.example/x.png",
    );
  });

  it("should name @import in the reason when rejecting it", () => {
    expect(errorFor('@import url("x.css");').message).toContain("@import");
  });
});

describe("assertThemeSafe · error wording", () => {
  it("should name the pseudo-scheme in the reason when rejecting javascript:", () => {
    expect(errorFor(".a{background:url(javascript:alert(1))}").message).toContain("javascript:");
  });

  it("should echo the trimmed argument verbatim in the url() reason", () => {
    expect(errorFor(".a{background:url( ftp://files.example/x.png )}").message).toContain(
      "收到：ftp://files.example/x.png",
    );
  });
});
