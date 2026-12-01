// This layer: `syntaxErrorOf`'s two input shapes (with pos / without pos).
//
// Why import from the internal path: `yaml`'s `YAMLParseError` always carries `pos`, so the
// public API can never reach the "no pos" arm; that fallback is a defense against the
// third-party boundary and can only be pinned by feeding a `pos`-less error object directly —
// and `syntaxErrorOf` is `@internal` (not on the `src/index.ts` public surface).

import { describe, expect, it } from "vitest";

import { HrError } from "../../src/hr-error";
import { syntaxErrorOf } from "../../src/style/spec";

describe("syntaxErrorOf · the two message shapes", () => {
  it("should omit the line marker when the third-party error carries no pos", () => {
    const error = syntaxErrorOf({ message: "bad" }, "style.yaml", "a: 1");

    expect(error).toBeInstanceOf(HrError);
    expect(error.code).toBe("invalid_style");
    expect(error.message).toBe("style.yaml：YAML 语法错：bad");
    expect(error.message).not.toContain("第");
    expect(error.message).not.toContain("行）");
  });

  it("should name 第 2 行 for a pos on the second line", () => {
    const error = syntaxErrorOf({ message: "bad", pos: [8, 1] }, "style.yaml", "a: 1\nb: 2");

    expect(error.code).toBe("invalid_style");
    expect(error.message).toContain("第 2 行");
    expect(error.message).toBe("style.yaml：YAML 语法错（第 2 行）：bad");
  });

  it("should name 第 1 行 for pos[0] = 0 and keep the cause", () => {
    const cause = { message: "bad", pos: [0, 1] };
    const error = syntaxErrorOf(cause, "style.yaml", "a: 1");

    expect(error.message).toContain("第 1 行");
    expect(error.cause).toBe(cause);
  });
});
