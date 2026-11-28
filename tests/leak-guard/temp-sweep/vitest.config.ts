// Fixture config for temp-sweep.test.ts: a minimal vitest project wired like the real
// configs — isolate-home.ts as setupFiles, run-root.ts as globalSetup. Kept separate
// (spec.ts include, own TMPDIR from the parent test) so the sweep measurement counts
// only this run's temp dirs.
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  test: {
    include: ["*.spec.ts"],
    maxWorkers: 2,
    setupFiles: [here("../../setup/isolate-home.ts")],
    globalSetup: [here("../../setup/run-root.ts")],
  },
});
