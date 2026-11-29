// This layer: `hr native-host` — the browser's entry point into hReader. The
// command itself stays thin: config is loaded once (a failure becomes a
// not_configured frame + the exit-code path, not a half-alive host), then the
// protocol layer owns stdin/stdout frame-for-frame until EOF.

import { HrError, nodePatchDeps, type PatchDeps } from "@hreader/core";

import { loadHostConfig } from "../native-host/config";
import { errorReply, serveHost, writeFrame } from "../native-host/protocol";

export interface NativeHostCommandInput {
  /** The argv origin Chrome passed (undefined when launched without one — refused like an unlisted origin). */
  readonly origin: string | undefined;
  /** process stdin as a byte stream. */
  readonly stdin: AsyncIterable<Uint8Array>;
  /** Binary stdout writer — the ONLY channel protocol frames may use. */
  readonly stdoutBytes: (bytes: Uint8Array) => void;
  /** Config root: `<home>/.hreader/browser-host.json` lives under it. */
  readonly home: string;
  readonly cwd: string;
  /** Injectable for unit tests; the real command always serves real fs. */
  readonly deps?: PatchDeps;
  /** Bounded stderr line writer. */
  readonly diagnose: (line: string) => void;
}

export const nativeHostCommand = async (input: NativeHostCommandInput): Promise<string> => {
  const deps = input.deps ?? nodePatchDeps;
  const roots = [input.home, input.cwd];
  try {
    const config = await loadHostConfig(input.home, deps.fs);
    await serveHost({
      stdin: input.stdin,
      stdout: input.stdoutBytes,
      origin: input.origin,
      config,
      deps,
      roots: [...roots, ...config.workspaces.map((workspace) => workspace.path)],
      diagnose: input.diagnose,
    });
  } catch (error: unknown) {
    // Config failure reaches here before serveHost: answer the peer with a
    // frame so the extension sees the real reason, then let run.ts take the
    // exit-code path (HrError → table, message → stderr, never stdout).
    if (error instanceof HrError && error.code === "not_configured") {
      writeFrame(input.stdoutBytes, errorReply("not_configured", "宿主配置不可用"));
    }
    throw error;
  }
  return "";
};
