// This layer: the real-OS implementations of install's injectable seams —
// `chmod` through node:fs, `reg.exe` through an argv-only spawn (no shell, so
// the argv the test asserts is the argv Windows gets). Lives outside
// commands/ so the thin-command layer stays node-free per depcruise.

import { spawn } from "node:child_process";
import { chmod as nodeChmod } from "node:fs/promises";

import { nodePatchDeps } from "@hreader/core";

import type { InstallDeps } from "./install";

/** The narrow slice of ChildProcess the reg runner needs — a real `spawn` at the boundary, a fake EventEmitter-ish in tests. */
export interface Spawned {
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
}

/** Same slice plus a stdout stream — the query runner reads the registry value off it. */
export interface SpawnedWithStdout extends Spawned {
  readonly stdout: {
    on(event: "data", listener: (chunk: Uint8Array) => void): unknown;
  } | null;
}

/** Build an argv-only `reg.exe` runner over an injected spawn: `add`/`delete` argv arrive verbatim, exit 0 resolves. */
export const regRunnerOf =
  (spawnFn: (argv: readonly string[]) => Spawned) =>
  (argv: readonly string[]): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const child = spawnFn(argv);
      child.on("error", (error: Error) => {
        reject(error);
      });
      child.on("close", (code: number | null) => {
        if (code === 0) resolve();
        else reject(new Error(`reg.exe 退出码 ${String(code)}`));
      });
    });

const concatBytes = (chunks: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/**
 * Same argv-only spawn as `regRunnerOf`, but resolves the collected stdout
 * text: `reg query` prints the key's default value there and `--status`
 * parses it. Any failure (spawn error, non-zero exit, null code) rejects —
 * the status probe folds it into "not installed".
 */
export const regQueryRunnerOf =
  (spawnFn: (argv: readonly string[]) => SpawnedWithStdout) =>
  (argv: readonly string[]): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const child = spawnFn(argv);
      const chunks: Uint8Array[] = [];
      child.stdout?.on("data", (chunk: Uint8Array) => chunks.push(chunk));
      child.on("error", (error: Error) => {
        reject(error);
      });
      child.on("close", (code: number | null) => {
        if (code !== 0) {
          reject(new Error(`reg.exe 退出码 ${String(code)}`));
          return;
        }
        resolve(new TextDecoder().decode(concatBytes(chunks)));
      });
    });

export const nodeInstallDeps = (): InstallDeps => {
  const reg = regRunnerOf((argv) => spawn("reg.exe", [...argv], { stdio: "ignore" }));
  return {
    fs: nodePatchDeps.fs,
    chmod: (path, mode) => nodeChmod(path, mode),
    regAdd: reg,
    regDelete: reg,
    regQuery: regQueryRunnerOf((argv) =>
      spawn("reg.exe", [...argv], { stdio: ["ignore", "pipe", "ignore"] }),
    ),
  };
};
