// This layer owns: environment facts shared by the cross-package integration
// tests (in-repo artifact paths, temp workspaces, polling waits); no business
// logic.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { CHROME_CANDIDATES as SYSTEM_CANDIDATES } from "../../../packages/cli/src/chrome/candidates.ts";

/** Repo root: three levels up from `tests/integration/harness/env.ts`. */
export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export const CLI_BIN = join(REPO_ROOT, "packages/cli/dist/cli.mjs");
export const MCP_BIN = join(REPO_ROOT, "packages/mcp-server/dist/main.js");
export const APP_DIR = join(REPO_ROOT, "packages/app/dist");
export const DESKTOP_DEBUG_BIN = join(
  REPO_ROOT,
  "packages/desktop/src-tauri/target/debug/hreader-desktop",
);

export const CHROME_CANDIDATES: readonly (string | undefined)[] = [
  process.env["CHROME_BIN"],
  ...SYSTEM_CANDIDATES,
];

export const chromePath = (): string | undefined =>
  CHROME_CANDIDATES.find((path) => path !== undefined && existsSync(path));

export const chromeSkipReason = (): string | undefined => {
  if (process.env["HREADER_SKIP_CHROME"] === "1") return "HREADER_SKIP_CHROME=1";
  return chromePath() === undefined ? "no Chrome/Edge/Chromium found" : undefined;
};

export interface TestHome {
  /** One-shot sandbox root: `ws` is the document workspace, `home` goes to `hr serve --home` (daemon.json isolation). */
  readonly root: string;
  readonly ws: string;
  readonly home: string;
  readonly cleanup: () => void;
}

const live: { readonly root: string; readonly heartbeat: NodeJS.Timeout }[] = [];

const SANDBOX_PREFIX = "hr-it-";
/** Marker every sandbox root carries: the creating worker's pid. The sweep only reaps dirs whose recorded owner is gone. */
export const SANDBOX_OWNER = "owner.json";
// Mirrors tests/setup/run-root.ts: a dead owner's dir is reaped only past this
// grace (mid-recovery / slow-to-die owners, torn writes, pid-reuse windows);
// a markerless dir — a pre-marker harness's, which could still be live — only
// past a day.
const DEAD_OWNER_GRACE_MS = 10 * 60 * 1000;
const MARKERLESS_GRACE_MS = 24 * 60 * 60 * 1000;

/** kill(pid, 0) throws ESRCH for a dead pid; EPERM means it exists but is not ours. */
export const pidIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

/** Injected dependencies so tests never touch real pids or the wall clock. */
export interface SandboxSweepDeps {
  readonly nowMs: number;
  readonly pidAlive: (pid: number) => boolean;
}

const readOwnerPid = (root: string): number | undefined => {
  try {
    const owner: unknown = JSON.parse(readFileSync(join(root, SANDBOX_OWNER), "utf8"));
    if (typeof owner === "object" && owner !== null) {
      const pid: unknown = Reflect.get(owner, "pid");
      if (typeof pid === "number") return pid;
    }
  } catch {
    // Missing or unreadable marker → markerless handling below.
  }
  return undefined;
};

const removeSandbox = (root: string): void => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // The dir was reclaimed by another process between scan and delete: not a failure.
  }
};

/**
 * Reclaim `hr-it-*` sandboxes left by interrupted runs — and ONLY orphans:
 * parallel runs on this machine share the tmpdir, so a live-owner sandbox must
 * never be touched (a cutoff on mtime cannot tell orphan from live — the G88
 * flake wiped the annotate-nav-loop workspace mid-suite this way). lstat
 * everywhere: symlinks are never followed and never removed.
 */
export const sweepStaleSandboxes = (dir: string, deps: SandboxSweepDeps): void => {
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(SANDBOX_PREFIX)) continue;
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
      if (age > MARKERLESS_GRACE_MS) removeSandbox(root);
    } else if (!deps.pidAlive(ownerPid) && age > DEAD_OWNER_GRACE_MS) {
      removeSandbox(root);
    }
  }
};

/** Each case gets its own sandbox: tests (and parallel agents) isolate by path, not by port coordination. */
export const sandbox = (name: string): TestHome => {
  const root = mkdtempSync(join(tmpdir(), `hr-it-${name}-`));
  const ws = join(root, "ws");
  const home = join(root, "home");
  mkdirSync(ws, { recursive: true });
  mkdirSync(home, { recursive: true });
  // The creating worker owns the sandbox for its whole life (the daemon is
  // spawned --exit-with-parent): a later run's teardown reaps the dir only
  // once this pid is gone.
  writeFileSync(
    join(root, SANDBOX_OWNER),
    JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
    "utf8",
  );
  // The root's mtime doubles as a liveness stamp, refreshed every second:
  // age-based sweeps in runs that predate the owner marker (foreign harnesses
  // sharing this tmpdir still sweep by cutoff) can never mistake a live
  // sandbox for a stale one. Dead workers stop heartbeating on their own.
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(root, now, now);
    } catch {
      // The sandbox was reclaimed or cleaned up — nothing left to stamp.
    }
  }, 1_000);
  heartbeat.unref();
  live.push({ root, heartbeat });
  return {
    root,
    ws,
    home,
    cleanup: () => {
      clearInterval(heartbeat);
      rmSync(root, { recursive: true, force: true });
    },
  };
};

export const cleanupSandboxes = (): void => {
  for (const { root, heartbeat } of live.splice(0)) {
    clearInterval(heartbeat);
    rmSync(root, { recursive: true, force: true });
  }
};

export const sha256File = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * Poll a real condition instead of a timer: event-based assertions (SSE
 * refresh, watcher, daemon teardown) all go through `until`, so assertions
 * stay decoupled from "how long to wait". Returns the last sampled value.
 */
export const until = async <T>(
  sample: () => Promise<T> | T,
  done: (value: T) => boolean,
  options: { readonly timeoutMs?: number; readonly stepMs?: number } = {},
): Promise<T> => {
  const timeout = options.timeoutMs ?? 15_000;
  const step = options.stepMs ?? 50;
  const deadline = Date.now() + timeout;
  let value = await sample();
  while (!done(value)) {
    if (Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, step));
    value = await sample();
  }
  return value;
};
