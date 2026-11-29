// This layer: slugOf — title -> directory name; the charset collapse, the 48-code-point cap, the `page` fallback.

import { describe, expect, it } from "vitest";

import { CAPTURE_LIMITS } from "../../src/capture/contracts";
import { slugOf } from "../../src/capture/slug";

describe("slugOf", () => {
  it("should lowercase ASCII words and collapse punctuation runs into single dashes", () => {
    expect(slugOf("Hello,  World!! — again")).toBe("hello-world-again");
  });

  it("should trim leading and trailing separators", () => {
    expect(slugOf("  --title--  ")).toBe("title");
  });

  it("should fold NFKC lookalikes to ASCII before the charset test", () => {
    expect(slugOf("ＦＵＬＬＷＩＤＴＨ １２３")).toBe("fullwidth-123");
    expect(slugOf("ﬁle")).toBe("file");
  });

  it("should fall back to `page` when nothing slug-safe survives", () => {
    expect(slugOf("")).toBe("page");
    expect(slugOf("日本語のページ")).toBe("page");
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

  it("should treat astral characters as single code points for the cap", () => {
    // One astral char = one code point but two UTF-16 units: it never keeps a
    // surrogate half, and it is non-ASCII so it collapses to a dash anyway.
    expect(slugOf(`x${"😀".repeat(100)}y`)).toBe("x-y");
  });

  it("should keep digits and underscores/hyphens map-to-dash semantics consistent", () => {
    expect(slugOf("v2_beta-rc.1")).toBe("v2-beta-rc-1");
    expect(slugOf("123")).toBe("123");
  });
});
