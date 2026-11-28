// This layer: proof that the detection half of tests/setup/isolate-home.ts actually fires.
// The quarantine (isolated HOME) only moves a leak off the real home — `.hreader` inside
// the worker home still reaches sibling files' user-tier listings, which is the leak that
// broke CI (issue #58). The afterEach registered by the setup module fails any test that
// leaves one; these cases exercise the same check the hook runs, through its export.

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { assertWorkerHomeClean, vitestHooksWanted, WORKER_HOME } from "../setup/isolate-home";

const leaked = join(WORKER_HOME, ".hreader");

describe("worker-home .hreader detection", () => {
  it("should want hooks for every non-empty VITEST value", () => {
    // `vitest run` exports VITEST="true"; Stryker's vitest runner exports VITEST="1"
    // (vitest-test-runner.js setEnv) — a strict "true" compare left the guard dead under
    // mutation runs. Bare-node probes carry no VITEST at all and must skip the hooks.
    expect(vitestHooksWanted({ VITEST: "true" })).toBe(true);
    expect(vitestHooksWanted({ VITEST: "1" })).toBe(true);
    expect(vitestHooksWanted({ VITEST: "" })).toBe(false);
    expect(vitestHooksWanted({})).toBe(false);
  });

  it("should pass while the worker home has no .hreader", () => {
    expect(existsSync(leaked)).toBe(false);
    expect(() => {
      assertWorkerHomeClean("a clean test");
    }).not.toThrow();
  });

  it("should throw naming the test and the leftover when .hreader exists", () => {
    mkdirSync(join(leaked, "templates", "probe-id"), { recursive: true });
    try {
      let thrown: unknown;
      try {
        assertWorkerHomeClean("the test that leaked");
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      const message = String(thrown);
      expect(message).toContain("the test that leaked");
      expect(message).toContain("left behind by this test");
      expect(message).toContain(".hreader");
      expect(message).toContain("probe-id");

      // The fail-loud variant every later test in this worker sees: same naming and
      // listing, but the blame moves to the earlier test that left it.
      thrown = undefined;
      try {
        assertWorkerHomeClean("an innocent later test", true);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(String(thrown)).toContain("an innocent later test");
      expect(String(thrown)).toContain("left behind by an earlier test in this worker");
    } finally {
      // The file's own afterEach pass runs the real check next: it must see the home clean.
      rmSync(leaked, { recursive: true, force: true });
    }
    expect(existsSync(leaked)).toBe(false);
    expect(() => {
      assertWorkerHomeClean("post-cleanup");
    }).not.toThrow();
  });
});
