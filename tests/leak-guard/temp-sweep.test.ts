// This layer: proof that worker-home temp dirs no longer pile up. isolate-home.ts's
// per-process `exit` cleanup never ran — vitest kills workers by signal — so empty
// hreader-test-home-* dirs accumulated unbounded. The fix: one hreader-test-run-* root
// per run (tests/setup/run-root.ts via globalSetup) holding every worker home, removed
// wholesale by teardown in the main process. This runs a real child vitest on the
// temp-sweep fixture with its own TMPDIR, then counts what it left: zero of either kind.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const fixtureDir = fileURLToPath(new URL("./temp-sweep", import.meta.url));
const vitestBin = fileURLToPath(new URL("../../node_modules/vitest/vitest.mjs", import.meta.url));

/** Entries this run could have left: run roots and worker homes. */
const isTestTemp = (name: string): boolean =>
  name.startsWith("hreader-test-run-") || name.startsWith("hreader-test-home-");

/** A child env with this run's markers stripped: the fixture is its own clean vitest run. */
const cleanEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("VITEST") && !key.startsWith("HREADER_TEST_"),
    ),
  );

describe("temp-home sweep", () => {
  it("should leave no hreader-test-run-*/hreader-test-home-* entries after a child vitest run", () => {
    // A private TMPDIR makes the count immune to other runs on this machine: every
    // hreader-test-* entry inside it belongs to this child alone.
    const sandbox = mkdtempSync(join(tmpdir(), "hr-temp-sweep-"));
    try {
      const child = spawnSync(process.execPath, [vitestBin, "run"], {
        cwd: fixtureDir,
        env: { ...cleanEnv(), TMPDIR: sandbox },
        encoding: "utf8",
      });
      expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(0);
      expect(child.stdout).toContain("2 passed");

      // setup made one run root under the sandbox, the workers made homes inside it,
      // teardown removed the root: nothing hreader-test-* may remain.
      expect(readdirSync(sandbox).filter(isTestTemp)).toEqual([]);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
