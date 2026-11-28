// This layer: proof the stale run-root sweep reclaims only what it should. An aborted
// run (vitest exits on SIGINT without running global teardown) leaves its
// hreader-test-run-* root behind forever otherwise, so the next run's setup() sweeps
// siblings: a root goes only when its owner pid is dead AND it is past the grace, or
// when it carries no owner marker at all and is a day old. A live owner's root is
// never touched — a long Stryker run must survive a parallel vitest run. Clock and
// pid-liveness are injected; nothing here waits on wall time or real process.kill.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { OWNER_FILE, RUN_ROOT_ENV, setup, sweepStaleRunRoots, teardown } from "../setup/run-root";

const PREFIX = "hreader-test-run-";
const MINUTE = 60_000;
const DEAD_PID = 424_242;
const LIVE_PID = process.pid; // alive by definition; the injected check sees only this as live

/** A planted root dir with an optional owner marker, its mtime set `ageMs` before `now`. */
const plant = (
  parent: string,
  name: string,
  opts: { ageMs: number; pid?: number },
  now: number,
): string => {
  const root = join(parent, name);
  mkdirSync(root, { recursive: true });
  if (opts.pid !== undefined) {
    writeFileSync(
      join(root, OWNER_FILE),
      JSON.stringify({ pid: opts.pid, startedAt: now - opts.ageMs }),
    );
  }
  const mtime = new Date(now - opts.ageMs);
  utimesSync(root, mtime, mtime);
  return root;
};

describe("stale run-root sweep", () => {
  it("should remove only dead-old and long-orphaned roots, never following symlinks", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "hr-sweep-test-"));
    try {
      const now = Date.now();
      const pidAlive = (pid: number): boolean => pid === LIVE_PID;

      const deadOld = plant(
        sandbox,
        `${PREFIX}dead-old`,
        { ageMs: 11 * MINUTE, pid: DEAD_PID },
        now,
      );
      const liveOld = plant(
        sandbox,
        `${PREFIX}live-old`,
        {
          ageMs: 25 * 60 * MINUTE,
          pid: LIVE_PID,
        },
        now,
      );
      const deadFresh = plant(
        sandbox,
        `${PREFIX}dead-fresh`,
        {
          ageMs: 5 * MINUTE,
          pid: DEAD_PID,
        },
        now,
      );
      const orphanOld = plant(sandbox, `${PREFIX}orphan-old`, { ageMs: 25 * 60 * MINUTE }, now);
      const orphanNew = plant(sandbox, `${PREFIX}orphan-new`, { ageMs: MINUTE }, now);
      const notOurs = join(sandbox, "unrelated-temp-dir");
      mkdirSync(notOurs);

      // A symlink named like a root, pointing outside the sandbox: the sweep must not
      // follow it, and whatever it points at must stay untouched.
      const outside = join(sandbox, "outside-target");
      mkdirSync(outside);
      writeFileSync(join(outside, "keep.me"), "precious");
      const link = join(sandbox, `${PREFIX}a-symlink`);
      symlinkSync(outside, link, "dir");

      sweepStaleRunRoots(sandbox, { nowMs: now, pidAlive });

      expect(existsSync(deadOld)).toBe(false); // dead owner past the grace → reclaimed
      expect(existsSync(liveOld)).toBe(true); // live owner → never touched, however old
      expect(existsSync(deadFresh)).toBe(true); // dead but inside the grace → kept
      expect(existsSync(orphanOld)).toBe(false); // markerless and a day old → reclaimed
      expect(existsSync(orphanNew)).toBe(true); // markerless but fresh → kept
      expect(existsSync(notOurs)).toBe(true); // no prefix → ignored
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(outside, "keep.me"), "utf8")).toBe("precious");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

describe("run-root teardown identity", () => {
  it("should refuse to remove a root this module did not create", () => {
    // A worker process imports this module for the env var only: its own instance never
    // ran setup(), so an inherited (or clobbered) env root must survive teardown.
    const sandbox = mkdtempSync(join(tmpdir(), "hr-sweep-test-"));
    const other = join(sandbox, `${PREFIX}other`);
    mkdirSync(other);
    writeFileSync(join(other, "keep.me"), "precious");
    const saved = process.env[RUN_ROOT_ENV];
    process.env[RUN_ROOT_ENV] = other;
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      teardown();
      expect(warn).toHaveBeenCalled();
      expect(readFileSync(join(other, "keep.me"), "utf8")).toBe("precious");
    } finally {
      warn.mockRestore();
      if (saved === undefined) {
        Reflect.deleteProperty(process.env, RUN_ROOT_ENV);
      } else {
        process.env[RUN_ROOT_ENV] = saved;
      }
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("should remove exactly the root setup() created, and refuse a non-directory", () => {
    const saved = process.env[RUN_ROOT_ENV];
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      Reflect.deleteProperty(process.env, RUN_ROOT_ENV);

      setup();
      const root = process.env[RUN_ROOT_ENV] ?? "";
      expect(root.startsWith(join(tmpdir(), PREFIX))).toBe(true);
      expect(JSON.parse(readFileSync(join(root, OWNER_FILE), "utf8"))).toMatchObject({
        pid: process.pid,
      });
      warn.mockClear();
      teardown();
      expect(existsSync(root)).toBe(false);
      expect(warn).not.toHaveBeenCalled();

      // A symlink where the created dir stood: teardown must refuse it — lstat, not stat.
      setup();
      const root2 = process.env[RUN_ROOT_ENV] ?? "";
      rmSync(root2, { recursive: true, force: true });
      symlinkSync(tmpdir(), root2, "dir");
      warn.mockClear();
      teardown();
      expect(warn).toHaveBeenCalled();
      expect(lstatSync(root2).isSymbolicLink()).toBe(true); // link itself left in place
      rmSync(root2, { force: true });
    } finally {
      warn.mockRestore();
      if (saved === undefined) {
        Reflect.deleteProperty(process.env, RUN_ROOT_ENV);
      } else {
        process.env[RUN_ROOT_ENV] = saved;
      }
    }
  });
});
