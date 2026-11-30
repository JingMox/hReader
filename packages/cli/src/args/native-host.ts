// Intent builders for the native-messaging surface: `hr native-host` (Chrome hands the
// caller origin as argv) and `hr install-browser-host` (manifest/launcher/registry +
// workspace registry flags). Pure argv -> intent, like every builder here.

import { resolve } from "node:path";

import { absoluteOf, failure, homeOf, unusedFlag, type ParsedArgs } from "./intent";
import type { Raw } from "./raw";

const NATIVE_HOST_FLAGS = ["--json", "--parent-window"];

/**
 * Chrome invokes the host as `native-host <origin>`; on Windows it may also
 * pass `--parent-window=<handle>` as a flag token (accepted, ignored — the
 * handle is meaningless to a stdio host). The origin is captured verbatim —
 * the allowlist judgment is the protocol layer's (this builder only checks
 * arity and flag noise, so a refused origin still exits 1 via the error
 * table, not a usage error).
 */
export const nativeHostIntent = (raw: Raw, rest: readonly string[]): ParsedArgs => {
  const [origin, ...overflow] = rest;
  const message =
    overflow.length > 0
      ? `native-host 最多接受 1 个位置参数，多出 ${String(overflow.length)} 个`
      : unusedFlag(raw, NATIVE_HOST_FLAGS);
  if (message !== undefined) return failure(message, "native-host");
  return { ok: true, intent: { kind: "nativeHost", json: false, origin } };
};

const INSTALL_FLAGS = [
  "--json",
  "--workspace",
  "--browser",
  "--uninstall",
  "--remove-workspace",
  "--home",
  "--status",
];

const BROWSERS = new Set(["chrome", "edge", "all"]);

export const installBrowserHostIntent = (
  raw: Raw,
  rest: readonly string[],
  cwd: string,
): ParsedArgs => {
  const [first = "", ...extra] = rest;
  let message =
    extra.length > 0
      ? `install-browser-host 只接受 0 个位置参数，多出 ${String(extra.length)} 个`
      : first === ""
        ? unusedFlag(raw, INSTALL_FLAGS)
        : `install-browser-host 不接受位置参数：${first}`;
  const uninstall = raw.switches.has("--uninstall");
  if (
    message === undefined &&
    uninstall &&
    (raw.values.has("--workspace") || raw.values.has("--remove-workspace"))
  ) {
    message = "--uninstall 不能与 --workspace / --remove-workspace 同用";
  }
  const status = raw.switches.has("--status");
  if (
    message === undefined &&
    status &&
    (uninstall ||
      raw.values.has("--browser") ||
      raw.values.has("--workspace") ||
      raw.values.has("--remove-workspace"))
  ) {
    message = "--status 不能与 --browser / --workspace / --remove-workspace / --uninstall 同用";
  }
  if (message !== undefined) return failure(message, "install-browser-host");
  const browser = raw.values.get("--browser") ?? "all";
  if (!BROWSERS.has(browser)) {
    return failure(
      `--browser 必须是 chrome | edge | all，收到：${browser}`,
      "install-browser-host",
    );
  }
  const workspace = raw.values.get("--workspace");
  return {
    ok: true,
    intent: {
      kind: "installBrowserHost",
      browser,
      uninstall,
      status,
      addWorkspace: workspace === undefined ? undefined : absoluteOf(workspace, cwd),
      removeWorkspace: raw.values.get("--remove-workspace"),
      json: raw.switches.has("--json"),
      workspace: resolve(cwd),
      ...homeOf(raw, cwd),
    },
  };
};
