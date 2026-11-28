// This layer: one temp root per vitest run (hreader-test-run-*) that every worker's
// isolated HOME lives under — isolate-home.ts mkdtemps its home inside the directory
// named by HREADER_TEST_RUN_ROOT. teardown runs in the MAIN process after the pool
// drains, so workers killed by signal (vitest's normal teardown path) cannot leave
// hreader-test-home-* dirs behind the way the per-process `exit` cleanup did.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

export const RUN_ROOT_ENV = "HREADER_TEST_RUN_ROOT";
const PREFIX = "hreader-test-run-";

export const setup = (): void => {
  // globalSetup runs before the worker pool spawns, so this reaches every worker
  // (and grandchildren inheriting env) through plain env inheritance.
  process.env[RUN_ROOT_ENV] = mkdtempSync(join(tmpdir(), PREFIX));
};

export const teardown = (): void => {
  const root = process.env[RUN_ROOT_ENV];
  // Paranoia before rm -rf: only ever remove a hreader-test-run-* dir, never a path a
  // stray env value happened to point at.
  if (root === undefined || !basename(root).startsWith(PREFIX) || !existsSync(root)) {
    return;
  }
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Best effort: a leftover sits in tmpdir until the OS sweeps it.
  }
};
