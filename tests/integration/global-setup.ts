// This layer owns: the integration tests' globalSetup — prove the dist
// artifacts exist before running (journeys test the packaged artifacts, not
// src), and sweep hr-it-* sandbox dirs left by an interrupted previous run; no
// business assertions.

import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  setup as leakGateSetup,
  teardown as leakGateTeardown,
} from "../leak-guard/global-setup.ts";
import { APP_DIR, CLI_BIN, MCP_BIN, pidIsAlive, sweepStaleSandboxes } from "./harness/env.ts";

/** The artifacts the suites actually use: the real CLI/MCP binaries + the reader static face (the daemon's --app-dir). */
const REQUIRED_ARTIFACTS: readonly { readonly path: string; readonly what: string }[] = [
  { path: CLI_BIN, what: "packages/cli's dist/cli.mjs" },
  { path: MCP_BIN, what: "packages/mcp-server's dist/main.js" },
  { path: join(APP_DIR, "index.html"), what: "packages/app's dist/index.html" },
  { path: join(APP_DIR, "assets", "main.js"), what: "packages/app's dist/assets/main.js" },
];

export const setup = (): void => {
  // Create this run's leak registry + sweep orphans of dead earlier runs, then
  // do the artifact check.
  leakGateSetup();
  const missing = REQUIRED_ARTIFACTS.filter(({ path }) => !existsSync(path));
  if (missing.length > 0) {
    throw new Error(
      `integration tests run the packaged artifacts; these dist files are missing: ${missing.map(({ what }) => what).join(", ")}. Run pnpm build first.`,
    );
  }
};

export const teardown = (): void => {
  // Sweep hr-it-* dirs whose recorded owner is gone: live sandboxes of
  // parallel agents stay untouched; this run's own sandboxes are returned
  // normally by each suite's afterAll cleanup.
  sweepStaleSandboxes(tmpdir(), { nowMs: Date.now(), pidAlive: pidIsAlive });
  // Final verdict: a registered test child that is still alive is a leak —
  // kill it and fail the run.
  leakGateTeardown();
};
