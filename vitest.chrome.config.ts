// This layer runs the real-Chrome render tests (tests/chrome/**): export's
// foreign gate, thumbnail pipeline, and PDF outline invariants — every render
// is a full spawn -> DevTools -> CDP -> print/screenshot -> reap cycle against
// a real browser.
//
// Why a separate suite: the renders race a wall-clock `timeoutMs` deadline,
// and inside `pnpm test:coverage` the deadline false-reds under two stacked
// taxes — v8 instrumentation slows the in-process gate/post-processing several
// times over, while a shuffled sibling file keeps the second worker's CPU busy
// during Chrome's own startup (issue #73: render_timeout flakes on the 4-vCPU
// CI runner). Same split as tests/perf: no coverage, one worker, sequential
// files, so a render never competes with another test for the CPU. Coverage
// of the chrome adapters (browser.ts/render.ts/session.ts/process.ts) comes
// from the injected-fake unit tests in packages/cli/tests/.

import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { packageAliases } from "./vitest.shared.ts";

const fromRepoRoot = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: { alias: packageAliases },
  test: {
    include: ["tests/chrome/**/*.test.ts"],
    fileParallelism: false,
    maxWorkers: 1,
    // A cold Chrome plus a tall-document print is the slowest case; the
    // per-test budgets inside the files (90s/120s) ride on top of this floor.
    testTimeout: 120_000,
    // Same HOME isolation as the unit suite (issue #58): a homedir() fallback
    // in a spawned CLI or session must land in a per-worker temp dir here too.
    setupFiles: [fromRepoRoot("./tests/setup/isolate-home.ts")],
    // Same leak gate and run root as the other runs: these files spawn real
    // Chrome process groups, so the run must fail on a survivor, and worker
    // homes still need a shared parent the main process sweeps at teardown.
    globalSetup: [
      fromRepoRoot("./tests/leak-guard/global-setup.ts"),
      fromRepoRoot("./tests/setup/run-root.ts"),
    ],
  },
});
