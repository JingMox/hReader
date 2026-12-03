// Server test rig — a real `startServer`, real sockets (raw `node:net`), and an
// HTTP client that lives outside any child process.
//
// Rules: every socket gets a hard timeout (a hang is worse than a failure);
// every server is closed in `finally` and its temp home/workspace deleted.
//
// The two SSE-wait entries (`waitFor` frame counts / `waitForEvent` event
// names) are split in `./sse-client`.

import { connect, type Socket } from "node:net";
import { request as httpRequest } from "node:http";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodePatchDeps } from "../../src/io/node-fs";
import { nodeStyleDeps } from "../../src/style";
import { startServer, type RunningServer, type ServerDeps } from "../../src/server/server";
import type { ServerOptions } from "../../src/server/contracts";
import type { SseFrame } from "./sse-client";

export const DOC = [
  "<!doctype html>",
  "<html><head><title>t</title></head><body>",
  '<article data-hr-id="hr-a"><h2 data-hr-id="hr-b">标题</h2>',
  '<p data-hr-id="hr-c">正文一</p><p data-hr-id="hr-d">正文二</p></article>',
  "</body></html>",
].join("\r\n");

export interface TestServer {
  readonly server: RunningServer;
  readonly workspace: string;
  readonly home: string;
  readonly port: number;
  readonly token: string;
  readonly docId: string;
  readonly file: string;
  readonly close: () => Promise<void>;
}

const contextOf = (server: RunningServer, workspace: string, home: string): TestServer => ({
  server,
  workspace,
  home,
  port: server.port,
  token: server.token,
  docId: "doc.html",
  file: join(workspace, "doc.html"),
  close: async () => {
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  },
});

export const withServer = async (
  run: (ctx: TestServer) => Promise<void>,
  tuning?: ServerOptions["timeouts"] | ((workspace: string) => void),
  deps?: Partial<ServerDeps>,
  extra?: Partial<ServerOptions>,
): Promise<void> => {
  const seed = typeof tuning === "function" ? tuning : defaultSeed;
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "hr-srv-ws-")));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "hr-srv-home-")));
  seed(workspace);
  const options: ServerOptions = {
    workspace,
    port: 0,
    home,
    docId: "doc.html",
    ...(typeof tuning === "object" ? { timeouts: tuning } : {}),
    ...extra,
  };
  const server = await startServer(options, {
    patch: nodePatchDeps,
    style: nodeStyleDeps(workspace),
    now: Date.now,
    ...deps,
  });
  const ctx = contextOf(server, workspace, home);
  try {
    await run(ctx);
  } finally {
    await ctx.close();
  }
};

export const defaultSeed = (workspace: string): void => {
  writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
  writeFileSync(join(workspace, "other.html"), DOC, "utf8");
};

/** Hard timeout for HTTP requests: must stay below vitest's 5000ms default, or vitest reports `Test timed out` before the assertion text can print. */
const HTTP_DEADLINE_MS = 4000;

/** Raw request: writes until `until` appears (or the socket closes), with a hard timeout. */
export const rawExchange = (
  port: number,
  text: string,
  until?: string,
  timeoutMs = HTTP_DEADLINE_MS,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const socket: Socket = connect({ host: "127.0.0.1", port });
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(Buffer.concat(chunks).toString("latin1"));
    };
    const timer = setTimeout(finish, timeoutMs);
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      if (until !== undefined && Buffer.concat(chunks).toString("latin1").includes(until)) finish();
    });
    socket.on("end", finish);
    socket.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    socket.on("connect", () => socket.write(text, "latin1"));
  });

export { rawExchangeUntil } from "./raw-until";

const LIBRARY_WAIT_MS = 5000;

/**
 * `act` may be re-run inside a bounded window: a write landing inside the watcher's
 * mount blind window is legitimately invisible to the event source, so the action is
 * retried until its `library.changed` frame shows up — instead of assuming delivery.
 * For a "must stay silent" assertion the same call doubles as the sentinel: write
 * the file AFTER the noise and wait for its frame — fs events for a watched
 * directory keep write order, so anything leaked would have published first.
 */
export const actUntilLibraryFrame = async (
  sse: { readonly frames: readonly SseFrame[] },
  needle: string,
  act: () => void,
): Promise<SseFrame> => {
  const deadline = Date.now() + LIBRARY_WAIT_MS;
  for (;;) {
    act();
    const windowEnd = Math.min(Date.now() + 800, deadline);
    while (Date.now() < windowEnd) {
      const hit = sse.frames.find(
        (frame) => frame.event === "library.changed" && frame.data.includes(needle),
      );
      if (hit !== undefined) return hit;
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
    }
    if (Date.now() >= deadline) break;
  }
  throw new Error(
    `no library.changed frame carrying ${needle}; frames=${JSON.stringify(sse.frames)}`,
  );
};

export interface HttpOptions {
  readonly method?: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly listen?: number;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

const ABSOLUTE = /^[a-z]+:\/\//iu;

export const httpCall = (port: number, options: HttpOptions): Promise<HttpResponse> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: ABSOLUTE.test(options.path)
          ? options.path
          : `http://127.0.0.1:${String(port)}${options.path}`,
        headers: options.headers ?? {},
        timeout: options.listen ?? HTTP_DEADLINE_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("HTTP request timed out"));
    });
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });

export const jsonBodyOf = (response: HttpResponse): unknown => JSON.parse(response.body);

/**
 * `/s/<docId>` is only the entry now: it 302s into the capability-gated
 * `/f/<cap>/<name>` URL that actually serves the page. Follow the pair and
 * return the frame response — deliberately without the cookie on the second
 * hop, since the cap itself is the credential.
 */
export const docPageOf = async (
  port: number,
  token: string,
  docId: string,
): Promise<HttpResponse> => {
  const entry = await httpCall(port, {
    path: `/s/${encodeURIComponent(docId)}`,
    headers: { cookie: cookieOf(token) },
  });
  const location = entry.headers["location"];
  if (entry.status !== 302 || typeof location !== "string") return entry;
  return httpCall(port, { path: location });
};

// SSE connections live in the sibling `sse-client.ts` (file-length gate); callers
// still import them from harness, so existing call sites stay unchanged.
export { openSse, SSE_DEADLINE_MS, type SseFrame } from "./sse-client";

export const cookieOf = (token: string): string => `hr=${token}`;

export const readText = (path: string): string => readFileSync(path, "utf8");
