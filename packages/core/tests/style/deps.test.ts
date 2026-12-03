// This layer: default dependency wiring (HOME / project root / builtin theme root) and the
// error-text fallback; no real disk.

import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { nodeStyleDeps, resolveStylesRoot } from "../../src/style/node";
import { messageOf } from "../../src/style/text";
import { styleEnv } from "./harness";
import { existsOf } from "../../src/style/resource";
import { loadThemeCss } from "../../src/style/theme";
import { codeOfAsync, systemError } from "../io/harness";

describe("nodeStyleDeps", () => {
  it("should point stylesRoot at the repo themes directory and follow the env home", () => {
    // HOME on POSIX, USERPROFILE on Windows: both drive os.homedir() at call time, so
    // stubbing either layer proves deps.home follows the process env rather than a baked path.
    const sentinel = join(tmpdir(), "hr-deps-sentinel-home");
    vi.stubEnv("HOME", sentinel);
    vi.stubEnv("USERPROFILE", sentinel);
    try {
      const deps = nodeStyleDeps("/project");
      expect(deps.home).toBe(sentinel);
      expect(deps.home).toBe(homedir());
      expect(deps.projectRoot).toBe("/project");
      expect(deps.stylesRoot.endsWith("/themes/")).toBe(true);
      expect(typeof deps.fs.readFile).toBe("function");
      expect(typeof deps.sleep).toBe("function");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("should pick the first bundled candidate that carries atelier-editorial/theme.css and fall back cleanly", () => {
    const first = join("/bundled", "styles");
    const second = join("/fallback", "styles");

    expect(
      resolveStylesRoot(
        [first, second],
        (target) => target === join(second, "atelier-editorial", "theme.css"),
      ),
    ).toBe(second);
    expect(resolveStylesRoot([first], () => false).endsWith("/themes/")).toBe(true);
  });
});

describe("messageOf", () => {
  it("should use the message of an Error and stringify non-errors", () => {
    expect(messageOf(new Error("broken"))).toBe("broken");
    expect(messageOf(42)).toBe("42");
    expect(messageOf(undefined)).toBe("undefined");
  });
});

describe("loadThemeCss · the race between probing and reading", () => {
  it("should map a vanished theme file to style_io_failure", async () => {
    const env = styleEnv({ "/work/styles/t/theme.css": "body{}" });
    // The file vanishes right after probing: `existsOf` saw it, then readFile reports ENOENT
    // (not the usual style_io_failure path).
    env.fake.once(
      "lstat",
      (path) => path === "/work/styles/t/theme.css",
      (path) => {
        env.fake.fail("readFile", systemError("ENOENT"), (p) => p === path);
      },
    );

    expect(await codeOfAsync(() => loadThemeCss("t", env.deps))).toBe("style_io_failure");
  });
});

describe("existsOf · non-ENOENT errors bubble up", () => {
  it("should map an EACCES lstat to style_io_failure instead of 'missing'", async () => {
    const env = styleEnv({ "/work/styles/t/theme.css": "body{}" });
    env.fake.fail("lstat", systemError("EACCES"), (path) => path === "/work/styles/t/theme.css");

    expect(await codeOfAsync(() => existsOf("/work/styles/t/theme.css", env.deps))).toBe(
      "style_io_failure",
    );
  });

  it("should still report 'missing' for ENOENT and true when the file exists", async () => {
    const env = styleEnv({ "/work/styles/t/theme.css": "body{}" });

    expect(await existsOf("/work/styles/t/theme.css", env.deps)).toBe(true);
    expect(await existsOf("/work/styles/t/none.css", env.deps)).toBe(false);
  });
});
