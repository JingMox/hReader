// This layer covers the redaction rules: longest-root-first replacement, every
// occurrence, empty roots skipped, and the one-line stderr cap.

import { describe, expect, it } from "vitest";

import { DIAG_MAX, redactDiag, redactHostPaths } from "../src/native-host/redact";

describe("redactHostPaths", () => {
  it("should replace every occurrence of each root", () => {
    expect(redactHostPaths("a /w b /w", ["/w"])).toBe("a <host> b <host>");
  });

  it("should prefer the longest root so nested paths redact cleanly", () => {
    expect(redactHostPaths("/home/u/ws/sub/x", ["/home/u", "/home/u/ws/sub"])).toBe("<host>/x");
    expect(redactHostPaths("/home/u/ws/sub/x", ["/home/u/ws/sub", "/home/u"])).toBe("<host>/x");
  });

  it("should skip empty roots and treat roots as literals", () => {
    expect(redactHostPaths("keep /w s (x)", ["", "/w s (x)"])).toBe("keep <host>");
    expect(redactHostPaths("nothing", [""])).toBe("nothing");
  });

  it("should sort equal-length roots deterministically", () => {
    expect(redactHostPaths("/bb /aa", ["/bb", "/aa"])).toBe("<host> <host>");
    expect(redactHostPaths("/aa /bb", ["/aa", "/bb"])).toBe("<host> <host>");
  });

  it("should redact each root even when one is a prefix of another", () => {
    // home, cwd, workspace — the shape nativeHostCommand's roots array takes.
    const roots = ["/h", "/h/sub", "/h/sub/deep"];
    expect(redactHostPaths("a /h/x b /h/sub/y c /h/sub/deep/z", roots)).toBe(
      "a <host>/x b <host>/y c <host>/z",
    );
    // Same coverage regardless of the input order the caller collected.
    expect(redactHostPaths("p /h/sub/deep/z", [...roots].reverse())).toBe("p <host>/z");
    for (const root of roots) {
      expect(redactHostPaths(`in ${root}/f`, roots)).toBe("in <host>/f");
    }
  });
});

describe("redactDiag", () => {
  it("should cap a line at DIAG_MAX", () => {
    const out = redactDiag("x".repeat(DIAG_MAX + 500), []);
    expect(out.length).toBe(DIAG_MAX);
  });

  it("should redact then cap", () => {
    const out = redactDiag(`${"/h/".repeat(600)}end`, ["/h/"]);
    expect(out).not.toContain("/h/");
    expect(out.length).toBe(DIAG_MAX);
  });
});
