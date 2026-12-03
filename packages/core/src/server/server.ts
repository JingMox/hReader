// This layer: server assembly (listen / plan-style dispatch / SSE intake / daemon.json lifecycle); runtime state is in `runtime.ts`.

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { PatchDeps } from "../io/ports";
import type { StyleDeps } from "../style";
import { COOKIE_NAME, hostAllowed, originAllowed } from "./auth";
import { HttpFault } from "./http-io";
import type { Reply, ServerOptions } from "./contracts";
import { ensureNoDaemon } from "./daemon-guard";
import { removeDaemonOf, writeDaemonOf, type DaemonInfo } from "./daemon";
import { healthzReply } from "./handlers";
import { bindErrorOf, ipv6Occupied, listen } from "./listen";
import { authOf, errorReply, headerOf, jsonOf, methodNotAllowed, sendResult } from "./http-io";
import { MAX_HEADER_BYTES, timeoutsOf } from "./limits";
import { createServerHub, type Hub } from "./hub";
import { decodeParams, matchRoute, type Route } from "./routes";
import { createRuntime, type Runtime } from "./runtime";
import { homeUnauthorizedReply } from "./static";
import type { WatchFn } from "./watcher";

export interface ServerDeps {
  readonly patch: PatchDeps;
  readonly style: StyleDeps;
  /** Debounce / echo window / uptime all use it, so tests inject a fake clock. */
  readonly now: () => number;
  readonly watch?: WatchFn;
  /** Post-ready sweep cadence override for the watcher's safety-net reconcile; tests inject a
   *  small number so a dropped directory event heals inside the frame budget. */
  readonly watchSweepMs?: number;
}

export interface RunningServer {
  readonly port: number;
  readonly token: string;
  readonly info: DaemonInfo;
  readonly close: () => Promise<void>;
}

const TOKEN_BYTES = 24;
const COOKIE_MAX_AGE_S = 86_400;

const cookieOfToken = (token: string): string =>
  `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${String(COOKIE_MAX_AGE_S)}`;

/** A request's conclusion: computed into a plan first, then executed — branches don't scatter into socket writes. */
type Plan =
  | { readonly kind: "reply"; readonly reply: Reply }
  | { readonly kind: "redirect"; readonly location: string }
  | { readonly kind: "events"; readonly lastEventId: string | undefined }
  | {
      readonly kind: "dispatch";
      readonly route: Route;
      readonly params: Readonly<Record<string, string>>;
    };

interface ServeEnv {
  readonly token: string;
  readonly port: () => number;
  readonly hub: Hub;
  readonly runtime: Runtime;
  readonly docId: string;
  readonly startedAt: number;
  readonly now: () => number;
  readonly allowHosts: readonly string[] | undefined;
}

/** Host/Origin judged first: once the token is in a cookie, the remaining attack surface is "make the browser resolve our domain to the attacker's IP". */
const hostCount = (req: IncomingMessage): number => {
  const headers = req.rawHeaders;
  let count = 0;
  for (let index = 0; index < headers.length; index += 2) {
    if (headers[index]?.toLowerCase() === "host") count += 1;
  }
  return count;
};

const gateOf = (env: ServeEnv, req: IncomingMessage, nullOriginOk: boolean): Reply | undefined => {
  // Duplicate Host (RFC 7230 §5.4 wants 400): Node keeps only the first — `req.headers` can't see the dup, only the raw text can count it.
  if (hostCount(req) > 1) {
    return jsonOf(400, { code: "invalid_request", message: "重复的 Host 头" });
  }
  const port = env.port();
  const origin = headerOf(req, "origin");
  // `Origin: null` is only tolerated on the capability route: sandboxed pages
  // send it on CORS-mode subresource requests (fonts, module scripts, fetch).
  // Every other route keeps rejecting it — the cap itself is the credential.
  const originOk =
    originAllowed(origin, port, env.allowHosts) ||
    (nullOriginOk && origin?.trim().toLowerCase() === "null");
  const hostOk = hostAllowed(headerOf(req, "host"), port, env.allowHosts) && originOk;
  return hostOk ? undefined : jsonOf(403, { code: "forbidden_origin" });
};

/** The only page that touches neither build artifacts nor the document: `/healthz`; everything else goes to `planOf`/`runtime`. */
const pageOf = (env: ServeEnv, route: Route): Reply | undefined =>
  route.kind === "healthz" ? healthzReply(env.now() - env.startedAt) : undefined;

const planOf = (env: ServeEnv, req: IncomingMessage, url: URL): Plan => {
  const lookup = matchRoute(String(req.method), url.pathname);
  const gate = gateOf(env, req, lookup.kind === "route" && lookup.route.auth === "capability");
  if (gate !== undefined) return { kind: "reply", reply: gate };
  if (lookup.kind === "none") return { kind: "reply", reply: jsonOf(404, { code: "not_found" }) };
  if (lookup.kind === "method") return { kind: "reply", reply: methodNotAllowed(lookup.allowed) };
  const auth = authOf(lookup.route, req, url, env.token);
  // The homepage's 401 speaks human on a page: the user lost the address `hr serve` printed — they aren't curl-ing an API.
  if (auth.denied !== undefined)
    return {
      kind: "reply",
      reply: lookup.route.kind === "home" ? homeUnauthorizedReply() : auth.denied,
    };
  if (auth.redirect !== undefined) return { kind: "redirect", location: auth.redirect };
  const page = pageOf(env, lookup.route);
  if (page !== undefined) return { kind: "reply", reply: page };
  if (lookup.route.kind === "events")
    return { kind: "events", lastEventId: headerOf(req, "last-event-id") };
  const decoded = decodeParams(lookup.params);
  if (!decoded.ok) return { kind: "reply", reply: jsonOf(400, { code: "invalid_request" }) };
  return { kind: "dispatch", route: lookup.route, params: decoded.params };
};

/** @internal For boundary tests: a real request's `req.url` always has a value — the `undefined` arm is unreachable. */
export const baseUrlOf = (rawUrl: string | undefined, port: number): URL =>
  new URL(rawUrl ?? "/", `http://127.0.0.1:${String(port)}`);
const serve = async (env: ServeEnv, req: IncomingMessage, res: ServerResponse): Promise<void> => {
  const url = baseUrlOf(req.url, env.port());
  const plan = planOf(env, req, url);
  if (plan.kind === "reply") {
    sendResult(res, plan.reply);
    return;
  }
  if (plan.kind === "redirect") {
    res.writeHead(302, {
      location: plan.location,
      "set-cookie": cookieOfToken(env.token),
      "cache-control": "no-store",
    });
    res.end();
    return;
  }
  if (plan.kind === "events") {
    env.hub.addClient(res, plan.lastEventId);
    return;
  }
  sendResult(res, await env.runtime.dispatch(plan.route, plan.params, req));
};

/** Internal export for boundary tests only (not part of the public face): a daemon only listens on TCP; the `string` arm only appears on unix sockets.
 * @internal */
export const portFrom = (address: AddressInfo | string | null, fallback: number): number =>
  address === null || typeof address === "string" ? fallback : address.port;

const boardOf = (
  options: ServerOptions,
  env: Omit<ServeEnv, "port">,
): { readonly server: Server; readonly port: () => number } => {
  // All three timeout tiers go to Node's built-in timers: on header/request over-limit it finishes up itself (body over-limit answers 408); idle closes via `keepAliveTimeout`.
  const timeouts = timeoutsOf(options);
  const server = createServer({
    headersTimeout: timeouts.headersMs,
    requestTimeout: timeouts.bodyMs,
    maxHeaderSize: MAX_HEADER_BYTES,
  });
  server.keepAliveTimeout = timeouts.idleMs;
  const port = (): number => portFrom(server.address(), options.port);
  server.on("request", (req, res) => {
    void serve({ ...env, port }, req, res).catch((error: unknown) => {
      const reply = errorReply(error);
      // 5xx is the server's own failure: subscribers must get an `error` event, not a silently cut stream.
      if (reply.status >= 500) {
        env.hub.publish("error", {
          code: "io_failure",
          message: "服务端内部错误",
          status: reply.status,
        });
      }
      if (!res.headersSent) {
        sendResult(res, reply);
      } else res.end();
      // After 408/413 the body may be unfinished: not closing the connection leaves the unread body for the next request (a smuggling surface).
      if (error instanceof HttpFault) req.destroy();
    });
  });
  return { server, port };
};

const shutdown = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });

interface Parts {
  readonly runtime: Runtime;
  readonly hub: Hub;
  readonly server: Server;
}

/** Validation + listen come as a group: any failed step must clean up the already-built hub/runtime/server. */
const armOf = async (options: ServerOptions, deps: ServerDeps, parts: Parts): Promise<void> => {
  await ensureNoDaemon(options, deps);
  await parts.runtime.remember(options.docId);
  try {
    await listen(parts.server, options.port);
  } catch (error: unknown) {
    throw bindErrorOf(options.port, error);
  }
  // Probe only after a real bind: a detected occupation is advisory only — v4 works, but IPv6 accesses would go to the other process.
  if (options.port !== 0 && (await ipv6Occupied(options.port))) {
    options.diagnose?.(
      `注意：:: 上已有监听，经 IPv6 访问端口 ${String(options.port)} 的流量可能被别的进程接走`,
    );
  }
};

const closerOf =
  (options: ServerOptions, deps: ServerDeps, parts: Parts): RunningServer["close"] =>
  async () => {
    parts.runtime.close();
    parts.hub.close();
    parts.server.closeAllConnections();
    await shutdown(parts.server);
    await removeDaemonOf(options.home, process.pid, deps.patch);
  };

interface Assembled extends Parts {
  readonly token: string;
  readonly port: () => number;
}

const assemble = (options: ServerOptions, deps: ServerDeps): Assembled => {
  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  const hub = createServerHub(options.diagnose);
  const runtime = createRuntime(
    {
      workspace: options.workspace,
      docId: options.docId,
      bodyMs: timeoutsOf(options).bodyMs,
      appDir: options.appDir ?? "",
      home: options.home,
      ...(options.thumb === undefined ? {} : { thumb: options.thumb }),
      ...(options.diagnose === undefined ? {} : { diagnose: options.diagnose }),
    },
    {
      patch: deps.patch,
      style: deps.style,
      ...(deps.watch === undefined ? {} : { watch: deps.watch }),
      ...(deps.watchSweepMs === undefined ? {} : { watchSweepMs: deps.watchSweepMs }),
    },
    hub,
  );
  const { server, port } = boardOf(options, {
    token,
    hub,
    runtime,
    docId: options.docId,
    startedAt: deps.now(),
    allowHosts: options.allowHosts,
    now: deps.now,
  });
  return { token, hub, runtime, server, port };
};

export const startServer = async (
  options: ServerOptions,
  deps: ServerDeps,
): Promise<RunningServer> => {
  const parts = assemble(options, deps);
  // Any failed startup step must clean up listener/heartbeat/daemon.json, otherwise the failing process hangs without exiting.
  try {
    await armOf(options, deps, parts);
    const info: DaemonInfo = {
      port: parts.port(),
      token: parts.token,
      pid: process.pid,
      workspace: options.workspace,
    };
    await writeDaemonOf(info, options.home, deps.patch);
    return { port: info.port, token: parts.token, info, close: closerOf(options, deps, parts) };
  } catch (error: unknown) {
    parts.runtime.close();
    parts.hub.close();
    parts.server.closeAllConnections();
    await shutdown(parts.server);
    throw error;
  }
};
