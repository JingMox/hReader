// This layer: proof that `pnpm -F @hreader/mcp-server test` runs under the same HOME
// isolation as the root suite (issue #58). The package config resolves
// tests/setup/isolate-home.ts from the repo root through vitest.shared.ts; if that
// stops loading, `homedir()` resolves to the real home and this file goes red instead
// of letting a fallback write reach the real `~/.hreader` — this is the package whose
// hr_list_templates read the leaked worker tier in CI.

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

describe("test-home isolation (per-package entry)", () => {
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
