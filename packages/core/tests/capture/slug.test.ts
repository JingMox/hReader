// This layer: slugOf — title -> directory name; the Unicode charset collapse, the 48-code-point cap, the `page` fallback.

import { describe, expect, it } from "vitest";

import { CAPTURE_LIMITS } from "../../src/capture/contracts";
import { isCaptureDirSegment } from "../../src/capture/dir-segment";
import { cutSlug, slugOf } from "../../src/capture/slug";

describe("slugOf", () => {
  it("should lowercase ASCII words and collapse punctuation runs into single dashes", () => {
    expect(slugOf("Hello,  World!! — again")).toBe("hello-world-again");
  });

  it("should trim leading and trailing separators", () => {
    expect(slugOf("  --title--  ")).toBe("title");
  });

  it("should keep letters in their own scripts instead of folding compatibility forms", () => {
    // NFC (not NFKC): fullwidth letters stay fullwidth, the fi ligature stays a
    // ligature — both are \p{L}, so they are kept rather than folded to ASCII.
    expect(slugOf("ＦＵＬＬＷＩＤＴＨ １２３")).toBe("ｆｕｌｌｗｉｄｔｈ-１２３");
    expect(slugOf("ﬁle")).toBe("ﬁle");
  });

  it("should slug CJK, Greek and accented titles in their own scripts", () => {
    expect(slugOf("深度学习 入门：第 1 章")).toBe("深度学习-入门-第-1-章");
    expect(slugOf("Hello, World!")).toBe("hello-world");
    expect(slugOf("ÉCOLE")).toBe("école");
    expect(slugOf("日本語のページ")).toBe("日本語のページ");
    expect(slugOf("한국어 제목")).toBe("한국어-제목");
    expect(slugOf("Ελληνικά")).toBe("ελληνικά");
  });

  it("should drop emoji, ZWJ and bidi controls into separator runs", () => {
    expect(slugOf("👨\u200d👩\u200d👧 family")).toBe("family");
    expect(slugOf("\u202eevil")).toBe("evil");
    expect(slugOf("\u200b")).toBe("page");
  });

  it("should fold NFD titles to the same NFC slug as their composed spelling", () => {
    expect(slugOf("Cafe\u0301")).toBe("café");
    expect(slugOf("Café")).toBe("café");
  });

  it("should re-normalize after lowercasing reintroduces a decomposable sequence", () => {
    // Capital J+caron has no precomposed form, but lowercase j+caron does: the
    // slug must still come out in NFC so it passes the dir-segment validator.
    const slug = slugOf("J\u030c");
    expect(slug).toBe("ǰ");
    expect(slug).toBe(slug.normalize("NFC"));
    expect(isCaptureDirSegment(slug)).toBe(true);
  });

  it("should fall back to `page` when nothing slug-safe survives", () => {
    expect(slugOf("")).toBe("page");
    expect(slugOf("!!!")).toBe("page");
    expect(slugOf("\u200b")).toBe("page");
    expect(slugOf("!!!—…")).toBe("page");
    expect(slugOf("🚀🚀🚀")).toBe("page");
  });

  it("should cap at slugCodePoints code points and never end on a dangling dash", () => {
    const long = "a".repeat(200);
    expect(slugOf(long)).toBe("a".repeat(CAPTURE_LIMITS.slugCodePoints));
    // The cap lands mid-separator: the trailing dash must come off too.
    const edge = `${"b".repeat(CAPTURE_LIMITS.slugCodePoints - 1)}-${"c".repeat(20)}`;
    expect(slugOf(edge)).toBe("b".repeat(CAPTURE_LIMITS.slugCodePoints - 1));
  });

  it("should cap a 200-character CJK title at 48 code points", () => {
    expect(slugOf("深".repeat(200))).toBe("深".repeat(CAPTURE_LIMITS.slugCodePoints));
  });

  it("should cut on code points, never inside a surrogate pair", () => {
    // Astral letters are \p{L}: they stay in the slug, two UTF-16 units each.
    const slug = slugOf("𠀋".repeat(CAPTURE_LIMITS.slugCodePoints + 20));
    expect(Array.from(slug).length).toBe(CAPTURE_LIMITS.slugCodePoints);
    for (const char of slug) {
      const cp = char.codePointAt(0) ?? 0;
      expect(cp < 0xd800 || cp > 0xdfff).toBe(true);
    }
    expect(isCaptureDirSegment(slug)).toBe(true);
  });

  it("should keep a slug valid when the cap falls after a combining mark run", () => {
    const slug = slugOf(`a${"\u0301".repeat(CAPTURE_LIMITS.slugCodePoints + 10)}`);
    expect(Array.from(slug).length).toBeLessThanOrEqual(CAPTURE_LIMITS.slugCodePoints);
    expect(slug).toBe(slug.normalize("NFC"));
    expect(isCaptureDirSegment(slug)).toBe(true);
  });

  it("should treat astral characters as single code points for the cap", () => {
    // One astral char = one code point but two UTF-16 units: it never keeps a
    // surrogate half, and non-letter astrals collapse to a dash anyway.
    expect(slugOf(`x${"😀".repeat(100)}y`)).toBe("x-y");
  });

  it("should keep digits and underscores/hyphens map-to-dash semantics consistent", () => {
    expect(slugOf("v2_beta-rc.1")).toBe("v2-beta-rc-1");
    expect(slugOf("123")).toBe("123");
  });

  it("should suffix a slug that spells a Windows reserved name with -page", () => {
    expect(slugOf("Con")).toBe("con-page");
    expect(slugOf("NUL")).toBe("nul-page");
    expect(slugOf("com1")).toBe("com1-page");
    expect(slugOf("PRN")).toBe("prn-page");
    expect(slugOf("aux")).toBe("aux-page");
    expect(slugOf("COM¹")).toBe("com¹-page");
    expect(slugOf("lpt³")).toBe("lpt³-page");
    // Punctuation and edge separators around the word still reduce to the name.
    expect(slugOf("--con--")).toBe("con-page");
    expect(slugOf("  NUL  ")).toBe("nul-page");
    for (const slug of ["con-page", "nul-page", "com1-page", "prn-page"]) {
      expect(isCaptureDirSegment(slug), slug).toBe(true);
    }
  });

  it("should leave near-miss slugs un-suffixed", () => {
    expect(slugOf("COM10")).toBe("com10");
    expect(slugOf("console")).toBe("console");
    expect(slugOf("con 1")).toBe("con-1");
    expect(slugOf("nul-x")).toBe("nul-x");
    expect(slugOf("lpt")).toBe("lpt");
    expect(slugOf("com")).toBe("com");
    expect(slugOf("auxiliary")).toBe("auxiliary");
  });

  it("should fit a 60-astral-char title inside 48 code points and 200 bytes", () => {
    const slug = slugOf("𠀋".repeat(60));
    expect(Array.from(slug).length).toBeLessThanOrEqual(CAPTURE_LIMITS.slugCodePoints);
    expect(new TextEncoder().encode(slug).length).toBeLessThanOrEqual(200);
    expect(isCaptureDirSegment(slug)).toBe(true);
  });
});

describe("cutSlug", () => {
  it("should stop at the code-point bound when it trips first", () => {
    expect(cutSlug("aaaa", 3, 200)).toBe("aaa");
    expect(cutSlug("a".repeat(60), CAPTURE_LIMITS.slugCodePoints, 1000)).toBe(
      "a".repeat(CAPTURE_LIMITS.slugCodePoints),
    );
  });

  it("should stop at the byte bound without splitting a code point", () => {
    // 4-byte astral letters, a 9-byte budget: two fit (8), the third cannot.
    expect(cutSlug("𠀋𠀋𠀋", 48, 9)).toBe("𠀋𠀋");
    expect(cutSlug("中中中中", 48, 10)).toBe("中中中");
  });

  it("should keep a char that lands exactly on the byte bound", () => {
    expect(cutSlug("𠀋𠀋𠀋", 48, 8)).toBe("𠀋𠀋");
    expect(cutSlug("aaaa", 48, 4)).toBe("aaaa");
  });

  it("should return an empty string when the first char exceeds the byte budget", () => {
    expect(cutSlug("𠀋abc", 48, 3)).toBe("");
    expect(cutSlug("", 48, 200)).toBe("");
  });
});
