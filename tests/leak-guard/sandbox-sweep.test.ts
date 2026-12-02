// This layer: the hr-it-* sandbox reaper's contract. Parallel `pnpm
// test:integration` runs share one tmpdir (the fleet on one machine, or a
// second local run), so a run's teardown must only reap orphans — never a
// sandbox whose owner process is still alive (the G88 flake: an overlapping
// run rm -rf'd the annotate-nav-loop workspace mid-suite and every later
// grant POST answered not_a_file).

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { sweepStaleSandboxes } from "../integration/harness/env.ts";

const boxes: string[] = [];

const box = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "hr-sweep-test-"));
  boxes.push(dir);
  return dir;
};

const MINUTE_MS = 60 * 1000;

const sandboxDir = (root: string, name: string, ageMs: number, ownerPid?: number): string => {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "doc.html"), "<html></html>", "utf8");
  if (ownerPid !== undefined) {
    writeFileSync(
      join(dir, "owner.json"),
      JSON.stringify({ pid: ownerPid, startedAt: Date.now() }),
      "utf8",
    );
  }
  // Every fixture predates the sweeping run's start (parallel agents create
  // their sandboxes before a sibling run's teardown fires): backdate LAST so
  // a same-millisecond file write cannot mask the dir's real age.
  const past = new Date(Date.now() - ageMs);
  utimesSync(dir, past, past);
  return dir;
};

afterEach(() => {
  for (const dir of boxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("hr-it-* sandbox sweep", () => {
  it("should keep a sandbox whose recorded owner is still alive", () => {
    const root = box();
    const dir = sandboxDir(root, "hr-it-peer-live-1", MINUTE_MS, process.pid);
    sweepStaleSandboxes(root, Date.now());
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(join(dir, "doc.html"))).toBe(true);
  });

  it("should keep a fresh sandbox whose recorded owner just died", () => {
    const root = box();
    const dir = sandboxDir(root, "hr-it-peer-fresh-2", MINUTE_MS, 0x7fffffff);
    sweepStaleSandboxes(root, Date.now());
    expect(existsSync(dir)).toBe(true);
  });

  it("should remove a sandbox whose owner is dead and past the grace", () => {
    const root = box();
    const dir = sandboxDir(root, "hr-it-peer-stale-3", 11 * MINUTE_MS, 0x7fffffff);
    sweepStaleSandboxes(root, Date.now());
    expect(existsSync(dir)).toBe(false);
  });

  it("should remove a markerless sandbox older than a day", () => {
    const root = box();
    const dir = sandboxDir(root, "hr-it-peer-old-4", 25 * 60 * 60 * 1000);
    sweepStaleSandboxes(root, Date.now());
    expect(existsSync(dir)).toBe(false);
  });

  it("should keep a markerless sandbox younger than a day", () => {
    const root = box();
    const dir = sandboxDir(root, "hr-it-peer-young-5", MINUTE_MS);
    sweepStaleSandboxes(root, Date.now());
    expect(existsSync(dir)).toBe(true);
  });

  it("should never follow a symlinked hr-it-* entry", () => {
    const root = box();
    const victim = join(root, "victim");
    mkdirSync(victim);
    writeFileSync(join(victim, "doc.html"), "<html></html>", "utf8");
    const past = new Date(Date.now() - 25 * 60 * 60 * 1000);
    utimesSync(victim, past, past);
    symlinkSync(victim, join(root, "hr-it-link-6"));
    sweepStaleSandboxes(root, Date.now());
    expect(existsSync(join(victim, "doc.html"))).toBe(true);
  });
});
