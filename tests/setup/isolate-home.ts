// This layer: per-worker HOME isolation for every vitest run — wired through `setupFiles`
// in vitest.config.ts, vitest.integration.config.ts, vitest.perf.config.ts and the shared
// packageTest in vitest.shared.ts, so it evaluates in each worker before any test file's
// modules load. Any code path that ignores `--home` / `HREADER_HOME` (a Stryker mutant, or
// a bug) then falls back to `os.homedir()` and lands inside this per-process temp dir
// instead of the real `~/.hreader` (issue #58).
//
// One home per worker process: setupFiles re-evaluate this module before every test file
// but process.env persists across a worker's files, so the marker pair carries "this
// process's home" between evaluations. Children inherit the marker too — the pid check
// keeps a spawned process (or a second worker) on its own mkdtemp home instead of
// borrowing the parent's. A test file that clobbered HOME gets it re-pointed at the
// worker's own home on the next file's setup pass.
//
// Detection on top of quarantine: the worker home is shared by every file in the worker,
// so a leftover `.hreader` there still leaks into a sibling file's user-tier listing —
// exactly how `unset-home`/`empty-home` appeared in CI. The afterEach below fails the
// test that left it, naming the test and listing what was found.

import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MARKER = "HREADER_TEST_HOME";
const MARKER_PID = "HREADER_TEST_HOME_PID";
const DIR_PREFIX = "hreader-test-home-";

/** The HOME family → `home` itself; XDG roots → subdirectories, so a tool consulting either convention stays inside the sandbox. */
const pointAt = (home: string): void => {
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  process.env["HREADER_HOME"] = home;
  process.env["XDG_CONFIG_HOME"] = join(home, ".config");
  process.env["XDG_DATA_HOME"] = join(home, ".local", "share");
  process.env["XDG_CACHE_HOME"] = join(home, ".cache");
};

const workerHome = ((): string => {
  const existing = process.env[MARKER];
  if (
    existing !== undefined &&
    existing !== "" &&
    process.env[MARKER_PID] === String(process.pid) &&
    existsSync(existing)
  ) {
    // Same worker, later test file: HOME may have been clobbered by a sloppy test — re-point it.
    pointAt(existing);
    return existing;
  }
  const home = mkdtempSync(join(tmpdir(), DIR_PREFIX));
  pointAt(home);
  process.env[MARKER] = home;
  process.env[MARKER_PID] = String(process.pid);
  // Best effort on every exit path; a leftover just sits in tmpdir until the OS sweeps it.
  process.once("exit", () => {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      // The dir is already gone or the fs is tearing down: nothing more to do.
    }
  });
  return home;
})();

/** This worker's isolated home — the only path `.hreader` may never appear under. */
export const WORKER_HOME = workerHome;

/**
 * The detection half of the contract: quarantine keeps a leak off the real home, but a
 * leftover still reaches sibling files in the same worker. Exported so leak probes can
 * call the same check the afterEach hook runs; throws (fails the test) when `.hreader`
 * exists inside the worker home, naming the test and listing what it left.
 */
export const assertWorkerHomeClean = (testName: string): void => {
  const leaked = join(workerHome, ".hreader");
  if (!existsSync(leaked)) return;
  let found: string;
  try {
    found = (readdirSync(leaked, { recursive: true }) as string[]).join(", ") || "(empty)";
  } catch {
    found = "(unreadable)";
  }
  throw new Error(
    `test "${testName}" left ${leaked} behind — the isolated worker home is shared across ` +
      `files, so this leaks into another file's user tier (found: ${found})`,
  );
};

try {
  // setupFiles evaluate inside each test file's suite context, so the hook lands on that
  // file's suite and runs after every one of its tests.
  const { afterEach } = await import("vitest");
  afterEach((ctx) => {
    assertWorkerHomeClean(ctx.task.name);
  });
} catch {
  // A probed bare-node child importing this module only for the env setup (leak-guard
  // probes) has no vitest suite to hook — there is nothing to register, and nothing to
  // detect outside a test run.
}
