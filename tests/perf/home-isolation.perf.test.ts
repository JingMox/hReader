// This layer: proof that `pnpm test:perf` runs under the same HOME isolation as the unit
// suite (issue #58). If the setup file stops loading for this config — a vitest.perf.config
// regression — `homedir()` resolves to the real home and this file goes red, instead of
// letting a fallback write reach the runner's real `~/.hreader`.

import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** tmpdir is symlinked on some platforms (macOS /var → /private/var): compare realpaths. */
const underTmpdir = (path: string): boolean => {
  try {
    return path.startsWith(tmpdir()) || realpathSync(path).startsWith(realpathSync(tmpdir()));
  } catch {
    return false;
  }
};

describe("test-home isolation (perf entry)", () => {
  it("should resolve homedir() to an existing per-worker dir under os.tmpdir()", () => {
    expect(underTmpdir(homedir())).toBe(true);
    expect(existsSync(homedir())).toBe(true);
    const real = userInfo().homedir;
    expect(real).toBeDefined();
    expect(homedir()).not.toBe(real);
    expect(homedir().startsWith(real)).toBe(false);
    // The detection contract: the worker home may only ever be a quarantine net.
    expect(existsSync(join(homedir(), ".hreader"))).toBe(false);
  });
});
