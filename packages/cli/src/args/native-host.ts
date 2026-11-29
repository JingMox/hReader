// Intent builder for `hr native-host`: Chrome hands the caller origin as argv,
// this layer only checks arity and flag noise. Pure argv -> intent, like every
// builder here.

import { failure, unusedFlag, type ParsedArgs } from "./intent";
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
