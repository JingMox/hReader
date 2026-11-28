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
// Homes live under the run's shared root (tests/setup/run-root.ts via globalSetup):
// vitest kills workers by signal, so a per-process `exit` cleanup never ran and empty
// hreader-test-home-* dirs piled up unbounded. The run root's teardown runs in the main
// process after the pool drains — one rm -rf no matter how workers died. With no run
// root env (bare-node probes and any runner that skips globalSetup) homes go straight
// under tmpdir and the best-effort exit cleanup still applies.
//
// Detection on top of quarantine: the worker home is shared by every file in the worker,
// so a leftover `.hreader` there still leaks into a sibling file's user-tier listing —
// exactly how `unset-home`/`empty-home` appeared in CI. The afterEach below fails the
// test that left it, naming the test and listing what was found; when the leftover
// predates the current test the message says an earlier test in this worker left it
// (fail-loud: every later test in the worker goes red until the leak is fixed, not
// silently quarantined).

import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MARKER = "HREADER_TEST_HOME";
const MARKER_PID = "HREADER_TEST_HOME_PID";
const RUN_ROOT = "HREADER_TEST_RUN_ROOT";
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
  // Under a vitest run's globalSetup the home goes inside the shared run root so its
  // teardown sweeps everything; without one, tmpdir + the best-effort exit cleanup.
  const runRoot = process.env[RUN_ROOT];
  const parent =
    runRoot !== undefined && runRoot !== "" && existsSync(runRoot) ? runRoot : tmpdir();
  const home = mkdtempSync(join(parent, DIR_PREFIX));
  pointAt(home);
  process.env[MARKER] = home;
  process.env[MARKER_PID] = String(process.pid);
  // Best effort on every exit path; under a run root this is belt-and-braces since the
  // run's teardown removes the whole tree regardless of how this worker died.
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
 * exists inside the worker home, naming the test and listing what it left. `predates`
 * marks the leftover as older than this test, so the message blames the earlier test.
 */
export const assertWorkerHomeClean = (testName: string, predates = false): void => {
  const leaked = join(workerHome, ".hreader");
  if (!existsSync(leaked)) return;
  let found: string;
  try {
    found = readdirSync(leaked, { recursive: true }).join(", ") || "(empty)";
  } catch {
    found = "(unreadable)";
  }
  const blame = predates
    ? "left behind by an earlier test in this worker"
    : "left behind by this test";
  throw new Error(
    `test "${testName}" found ${leaked} ${blame} — the isolated worker home is shared ` +
      `across files, so it leaks into another file's user tier (found: ${found})`,
  );
};

/**
 * "Are we inside a vitest worker": `vitest run` exports VITEST="true"; Stryker's vitest
 * runner exports VITEST="1" (vitest-test-runner.js setEnv). Any non-empty value means
 * hooks must register — a strict "true" compare left this guard dead under mutation
 * runs. Exported for the unit test.
 */
export const vitestHooksWanted = (env: NodeJS.ProcessEnv): boolean => {
  const vitest = env["VITEST"];
  return vitest !== undefined && vitest !== "";
};

if (vitestHooksWanted(process.env)) {
  // Inside vitest nothing here may be swallowed: a failed import or a failed hook
  // registration must throw — a silently dead guard is how the leak shipped the first
  // time. The only tolerance is the gate itself: bare-node probes carry no VITEST env
  // and skip this block entirely, so they never need a catch.
  const vitest = await import("vitest");
  let predates = false;
  vitest.beforeEach(() => {
    predates = existsSync(join(workerHome, ".hreader"));
  });
  vitest.afterEach((ctx) => {
    assertWorkerHomeClean(ctx.task.name, predates);
  });
}
