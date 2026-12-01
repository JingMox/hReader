// This layer: the two "not local state" things about the port — how a bind failure is attributed, and whether the process on the port is ours.
// Doesn't touch daemon.json and doesn't decide "can we start": those two live in `server.ts`'s `ensureNoDaemon`/`armOf`.
// Why it's split out: identity probing sends HTTP (`get` + JSON parsing) — leaving it in the assembly file would stretch that file into a second concern.

import { createServer, get, type Server } from "node:http";

import { HrError } from "../hr-error";
import type { DaemonInfo } from "./daemon";

/** Whether the thing on the port is really ours: the recorded pid may be reused by an unrelated process — only its own `/healthz` can say. */
type PortOwner = "ours" | "other" | "unknown";

const IDENTITY_PROBE_MS = 500;
const HEALTH_PATH = "/healthz";
const IPV4 = "127.0.0.1";
const IPV6 = "::";

const pidOfHealth = (text: string): unknown => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? Reflect.get(value, "pid") : undefined;
  } catch {
    return undefined; // Not JSON = not our /healthz
  }
};

/** Only a complete response can assert "not you"; timeout/unreachable only means "unknown" — can't delete the record on that. */
export const ownerOfPort = (info: DaemonInfo): Promise<PortOwner> =>
  new Promise((resolve) => {
    const req = get(
      { host: IPV4, port: info.port, path: HEALTH_PATH, timeout: IDENTITY_PROBE_MS },
      (res) => {
        const chunks: string[] = [];
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => chunks.push(chunk));
        res.on("end", () => {
          resolve(pidOfHealth(chunks.join("")) === info.pid ? "ours" : "other");
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve("unknown");
    });
    req.on("error", () => {
      resolve("unknown");
    });
  });

/** EADDRINUSE normalizes to "this port is held by another process" (`port_in_use`, exit code 2), not 70: an environment problem that wants a port change. */
export const bindErrorOf = (port: number, error: unknown): unknown => {
  const code: unknown = Reflect.get(Object(error), "code");
  return code === "EADDRINUSE"
    ? new HrError(
        "port_in_use",
        `端口 ${String(port)} 已被别的进程占用：换一个 --port，或先停掉占用它的进程`,
      )
    : error;
};

export const listen = (server: Server, port: number): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, IPV4, () => {
      resolve();
    });
  });

/**
 * Whether `::` is already taken: used only as **supplementary info** — "can we start" is judged by the v4
 * real bind alone. Using probe results in reverse manufactures "could have started but reported taken"
 * false reds, worse than a miss.
 *
 * `ipv6Only: true` is the premise of this probe: the default dual-stack `::` on Linux conflicts with the
 * just-bound `127.0.0.1:<port>` on this machine, so every `hr serve` would print a phantom-taken line.
 * With dual-stack off, only a **genuinely v6-only** listener causes `EADDRINUSE` — the price is that a
 * dual-stack `::` occupation goes undetected (a miss), exactly the trade-off stated at the top of this
 * section.
 */
export const ipv6Occupied = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", (error: unknown) => {
      resolve(Reflect.get(Object(error), "code") === "EADDRINUSE");
    });
    probe.listen({ port, host: IPV6, ipv6Only: true }, () => {
      probe.close(() => {
        resolve(false);
      });
    });
  });
