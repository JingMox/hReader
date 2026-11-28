// This layer runs the absolute-time-budget performance gates (tests/perf/**).
// Why a separate suite: v8 coverage instrumentation slows src/** several times
// over, so any "<Nms" assertion false-reds inside `pnpm test:coverage` no matter
// whether it reads wall time or CPU time. Ratios and structural bounds stay in
// the unit suite; only absolute budgets live here — no coverage, one worker,
// sequential files, so a measurement never races a sibling test for the CPU.

import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { packageAliases } from "./vitest.shared.ts";

const fromRepoRoot = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: { alias: packageAliases },
  test: {
    include: ["tests/perf/**/*.perf.test.ts"],
    fileParallelism: false,
    maxWorkers: 1,
    // The heaviest cases build ~1MB documents and measure them in repeated
    // windows; the unit-suite 30s budget would false-kill them under load.
    testTimeout: 120_000,
    // Same HOME isolation as the unit suite (issue #58): this config runs in CI,
    // so a homedir() fallback must not reach the runner's real home here either.
    setupFiles: [fromRepoRoot("./tests/setup/isolate-home.ts")],
    // Same leak gate as the unit/integration runs: perf cases spawn real processes too.
    // Same run root as the unit suite too: worker homes live under it and the main
    // process sweeps the whole root at teardown.
    globalSetup: [
      fromRepoRoot("./tests/leak-guard/global-setup.ts"),
      fromRepoRoot("./tests/setup/run-root.ts"),
    ],
  },
});
