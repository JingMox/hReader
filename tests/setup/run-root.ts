// This layer: one temp root per vitest run (hreader-test-run-*) that every worker's
// isolated HOME lives under — isolate-home.ts mkdtemps its home inside the directory
// named by HREADER_TEST_RUN_ROOT. teardown runs in the MAIN process after the pool
// drains, so workers killed by signal (vitest's normal teardown path) cannot leave
// hreader-test-home-* dirs behind the way the per-process `exit` cleanup did.
//
// Aborted runs (vitest's CLI exits on SIGINT without running global teardown) leave
// their root behind, so setup() also sweeps stale siblings: each root carries an
// owner.json {pid, startedAt}, and a sibling is removed only when its owner pid is
// dead (process.kill → ESRCH) AND it is past a 10-minute grace, or — with no marker —
// only once it is a day old. A live owner's root is never touched: a 2-hour Stryker
// run must survive a parallel vitest run.

import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const RUN_ROOT_ENV = "HREADER_TEST_RUN_ROOT";
export const OWNER_FILE = "owner.json";
const PREFIX = "hreader-test-run-";
// A freshly killed run's root stays through this grace (it may be mid-recovery or its
// owner merely slow to die); markerless roots get a longer one since nothing proves
// their age or owner.
const DEAD_OWNER_GRACE_MS = 10 * 60 * 1000;
const MARKERLESS_GRACE_MS = 24 * 60 * 60 * 1000;

/** Injected dependencies so tests never touch real pids or the wall clock. */
export interface RunRootDeps {
  readonly nowMs: number;
  readonly pidAlive: (pid: number) => boolean;
}

/** kill(pid, 0) throws ESRCH for a dead pid; EPERM means it exists but is not ours. */
const pidIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

const warn = (message: string): void => {
  process.stderr.write(`[run-root] ${message}\n`);
};

const removeRoot = (root: string): void => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    warn(`failed to remove stale root ${root}`);
  }
};

const readOwnerPid = (root: string): number | undefined => {
  try {
    const owner: unknown = JSON.parse(readFileSync(join(root, OWNER_FILE), "utf8"));
    if (typeof owner === "object" && owner !== null && "pid" in owner) {
      const pid = owner.pid;
      if (typeof pid === "number") return pid;
    }
  } catch {
    // Missing or unreadable marker → markerless handling below.
  }
  return undefined;
};

/**
 * Reclaim hreader-test-run-* siblings left by aborted runs. A root is removed only
 * under the rules above; dir mtime stands in for last activity (worker homes created
 * inside it keep it fresh). lstat everywhere: symlinks are never followed and never
 * removed, and a non-directory entry is skipped outright.
 */
export const sweepStaleRunRoots = (dir: string, deps: RunRootDeps): void => {
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(PREFIX)) continue;
    const root = join(dir, name);
    let stat;
    try {
      stat = lstatSync(root);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const age = deps.nowMs - stat.mtimeMs;
    const ownerPid = readOwnerPid(root);
    if (ownerPid === undefined) {
      if (age > MARKERLESS_GRACE_MS) removeRoot(root);
    } else if (!deps.pidAlive(ownerPid) && age > DEAD_OWNER_GRACE_MS) {
      removeRoot(root);
    }
  }
};

// The exact path this module's setup() created: teardown must remove only that path.
let createdRoot: string | undefined;

export const setup = (): void => {
  // globalSetup runs before the worker pool spawns, so this reaches every worker
  // (and grandchildren inheriting env) through plain env inheritance.
  const root = mkdtempSync(join(tmpdir(), PREFIX));
  process.env[RUN_ROOT_ENV] = root;
  createdRoot = root;
  // Mark this run as the root's owner so a later run can tell "crashed run's root"
  // (dead pid → sweepable) from "still running" (live pid → untouchable).
  writeFileSync(
    join(root, OWNER_FILE),
    JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
  );
  sweepStaleRunRoots(tmpdir(), { nowMs: Date.now(), pidAlive: pidIsAlive });
};

export const teardown = (): void => {
  const root = process.env[RUN_ROOT_ENV];
  if (root !== createdRoot) {
    // The env value was clobbered, or this module instance never ran setup (a worker
    // that imported it for the env var): never rm a path we did not create.
    warn(
      `teardown: ${RUN_ROOT_ENV}=${String(root)} is not the root this ` +
        `setup created (${String(createdRoot)}); removing nothing`,
    );
    return;
  }
  if (root === undefined) return;
  try {
    // lstat, not stat: a symlink at that path must be refused, never followed.
    if (!lstatSync(root).isDirectory()) {
      warn(`teardown: ${root} is not a real directory; removing nothing`);
      return;
    }
  } catch {
    return; // already gone — nothing to do
  }
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    warn(`teardown: failed to remove ${root}`);
  }
};
