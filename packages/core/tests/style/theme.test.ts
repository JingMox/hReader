// This layer: `style/theme.ts`'s own contract — id validation before any probing, the
// unknown-id message naming what was looked for, the read-failure message naming the
// theme resource, and the exact path `resolveThemePath` returns at each level.
// Precedence through `loadStyle` lives in spec-precedence.test.ts; the probe/read race
// code mapping lives in deps.test.ts.

import { describe, expect, it } from "vitest";

import { HrError } from "../../src/hr-error";
import { loadThemeCss, readThemeCss, resolveThemePath } from "../../src/style/theme";
import { codeOfAsync } from "../io/harness";
import { builtinSeed, STYLES, styleEnv, USER_THEME } from "./harness";

const failureOf = async (run: () => Promise<unknown>): Promise<HrError> => {
  try {
    await run();
  } catch (error: unknown) {
    if (error instanceof HrError) return error;
    throw error;
  }
  throw new Error("expected the call to fail");
};

describe("resolveThemePath · id validation", () => {
  it.each(["../escape", "UPPER", "has space", "a/b"])(
    `should refuse %s as invalid_style`,
    async (id) => {
      const env = styleEnv(builtinSeed());

      expect(await codeOfAsync(() => resolveThemePath(id, env.deps))).toBe("invalid_style");
      expect(await codeOfAsync(() => loadThemeCss(id, env.deps))).toBe("invalid_style");
    },
  );
});

describe("resolveThemePath · which path wins", () => {
  it("should return the user theme.css when it exists", async () => {
    const env = styleEnv({
      ...builtinSeed(),
      [USER_THEME("atelier-editorial")]: ":root{--hr-bg:#000}",
    });

    expect(await resolveThemePath("atelier-editorial", env.deps)).toBe(
      USER_THEME("atelier-editorial"),
    );
  });

  it("should fall back to the builtin theme.css when the user has none", async () => {
    const env = styleEnv(builtinSeed());

    expect(await resolveThemePath("atelier-editorial", env.deps)).toBe(
      `${STYLES}/atelier-editorial/theme.css`,
    );
  });
});

describe("resolveThemePath · unknown theme message", () => {
  it("should name the missing theme id in the unknown_style message", async () => {
    const env = styleEnv(builtinSeed());

    const failure = await failureOf(() => resolveThemePath("quiet-clerk", env.deps));

    expect(failure.code).toBe("unknown_style");
    expect(failure.message).toContain("quiet-clerk");
    expect(failure.message).toContain("找不到视觉主题");
  });
});

describe("readThemeCss · read-failure message", () => {
  it("should name the theme read action and path when the file is unreadable", async () => {
    const env = styleEnv(builtinSeed());
    const missing = `${STYLES}/nope/theme.css`;

    const failure = await failureOf(() => readThemeCss(missing, env.deps));

    expect(failure.code).toBe("style_io_failure");
    expect(failure.message).toContain("读取主题");
    expect(failure.message).toContain(missing);
  });
});
