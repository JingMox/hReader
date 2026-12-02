// This layer: the pre-startup "does the previous daemon.json still count" judgment; doesn't build the service or bind the port (that's `listen` and `armOf`).

import { HrError } from "../hr-error";
import type { PatchDeps } from "../io/ports";
import type { ServerOptions } from "./contracts";
import { daemonFileOf, portOpen, readDaemonOf, removeDaemonOf, staleDaemonOf } from "./daemon";
import { ownerOfPort } from "./listen";

const PORT_PROBE_MS = 300;

/**
 * If a daemon already exists (pid alive and the port really is it), refuse to start; a dead pid or someone
 * else on the port (a corpse left by kill -9, a reused pid, a same-named file written by another tool)
 * just deletes the record and logs a line — no blocking.
 */
export const ensureNoDaemon = async (
  options: ServerOptions,
  deps: { readonly patch: PatchDeps },
): Promise<void> => {
  const existing = await readDaemonOf(options.home, deps.patch);
  if (existing === undefined) return;
  if (staleDaemonOf(existing)) {
    await removeDaemonOf(options.home, existing.pid, deps.patch);
    options.diagnose?.(`清理陈旧 daemon.json：pid ${String(existing.pid)} 已不在`);
    return;
  }
  if (!(await portOpen(existing.port, PORT_PROBE_MS))) return;
  const owner = await ownerOfPort(existing);
  if (owner === "other") {
    await removeDaemonOf(options.home, existing.pid, deps.patch);
    options.diagnose?.(
      `daemon.json 记录的 127.0.0.1:${String(existing.port)} 上不是 hReader，已删掉这份陈旧记录`,
    );
    return;
  }
  // Failing to probe identity (timeout / non-JSON / unreachable) doesn't prove "our daemon is still alive":
  // reporting daemon_already_running would send the user to `kill` an unknown process. Reporting "port in use" leaves `--port` as the available follow-up.
  if (owner === "unknown") {
    throw new HrError(
      "port_in_use",
      `127.0.0.1:${String(existing.port)} 已被占用，但无法确认是不是 hReader daemon（pid ${String(existing.pid)}）：换一个 --port，或先确认并停掉占用它的进程`,
    );
  }
  // Exit code 1: this is runtime state (the old one is still alive) — the user should stop it, not change the command.
  throw new HrError(
    "daemon_already_running",
    `已有 daemon 在 127.0.0.1:${String(existing.port)} 运行（pid ${String(existing.pid)}）：先停掉它（kill ${String(existing.pid)}），或删掉 ${daemonFileOf(options.home)} 后重试`,
    { paths: [daemonFileOf(options.home)] },
  );
};
