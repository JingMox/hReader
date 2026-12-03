// This layer covers SSE's three defenses — a comment first frame, 429 carrying
// a retry interval and closing the connection, and 5xx broadcasting as an
// error event.

import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { startServer } from "../../src/server/server";
import { createHub } from "../../src/server/hub";
import { createEventRing } from "../../src/server/event-ring";
import { MAX_CLIENTS, RETRY_AFTER_MS } from "../../src/server/hub";
import { nodePatchDeps } from "../../src/io/node-fs";
import { nodeStyleDeps } from "../../src/style";
import { responseLike } from "./casts";
import { cookieOf, httpCall, openSse, rawExchangeUntil } from "./harness";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tmp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

const bootOf = async (): Promise<{
  port: number;
  token: string;
  close: () => Promise<void>;
  workspace: string;
}> => {
  const workspace = tmp("hr-v4-ws-");
  writeFileSync(
    join(workspace, "doc.html"),
    '<article data-hr-id="hr-a"><p data-hr-id="hr-b">x</p></article>',
    "utf8",
  );
  const server = await startServer(
    { workspace, port: 0, home: tmp("hr-v4-home-"), docId: "doc.html" },
    { patch: nodePatchDeps, style: nodeStyleDeps(workspace), now: Date.now },
  );
  return {
    port: server.port,
    token: server.token,
    close: async () => {
      await server.close();
    },
    workspace,
  };
};

describe("the first frame is a comment heartbeat", () => {
  it("should write a comment frame before the ready event", async () => {
    const boot = await bootOf();
    const sse = openSse(boot.port, "/api/events", { Cookie: cookieOf(boot.token) });

    try {
      await sse.waitFor(1);
      const text = await rawExchangeUntil(
        boot.port,
        `GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${String(boot.port)}\r\nCookie: ${cookieOf(boot.token)}\r\n\r\n`,
        (raw) => raw.includes(": ready"),
      );
      expect(text).toContain(": ready");
      expect(text.indexOf(": ready")).toBeLessThan(text.indexOf("data:"));
      expect(sse.frames[0]?.event).toBe("ready");
      expect(sse.frames[0]?.id).toBe(0);
    } finally {
      sse.close();
      await boot.close();
    }
  });
});

describe("the 65th connection", () => {
  it("should answer 429 with retryAfterMs and close the socket", async () => {
    const boot = await bootOf();
    const clients = Array.from({ length: MAX_CLIENTS }, () =>
      openSse(boot.port, "/api/events", { Cookie: cookieOf(boot.token) }),
    );

    try {
      for (const client of clients) await client.waitFor(1);
      const overflow = await httpCall(boot.port, {
        path: "/api/events",
        headers: { cookie: cookieOf(boot.token) },
      });

      expect(overflow.status).toBe(429);
      expect(JSON.parse(overflow.body)).toMatchObject({
        code: "too_many_clients",
        retryAfterMs: RETRY_AFTER_MS,
      });
      expect(overflow.headers["retry-after"]).toBe(String(RETRY_AFTER_MS / 1_000));
      expect(overflow.headers["connection"]).toBe("close");
    } finally {
      for (const client of clients) client.close();
      await boot.close();
    }
  }, 30_000);
});

describe("5xx broadcasts as an error event", () => {
  it("should broadcast an error frame instead of silently dropping the stream", async () => {
    const boot = await bootOf();
    const sse = openSse(boot.port, "/api/events", { Cookie: cookieOf(boot.token) });

    try {
      await sse.waitFor(1);
      chmodSync(join(boot.workspace, "doc.html"), 0o000);
      // The doc is already active, so `/s/` only redirects — the unreadable
      // bytes surface as 500 on the `/f/` hop that actually serves the page.
      const entry = await httpCall(boot.port, {
        path: "/s/doc.html",
        headers: { cookie: cookieOf(boot.token) },
      });
      const location = String(entry.headers["location"] ?? "");
      const failed = await httpCall(boot.port, { path: location });
      // The 5xx is triggered by fs.chmod, and the watcher may interleave `doc.error`
      // / `library.changed`: wait for the `error` event, do not count frames.
      const errorFrame = await sse.waitForEvent("error");
      const errorFrames = sse.frames.filter((frame) => frame.event === "error");

      expect(failed.status).toBe(500);
      expect(errorFrames).toHaveLength(1);
      expect(errorFrame.data).toContain('"io_failure"');
    } finally {
      sse.close();
      await boot.close();
    }
  });
});

describe("newlines inside the event type", () => {
  it("should escape CR/LF inside the type so the data line stays one JSON line", () => {
    const frames: string[] = [];
    const hub = createHub({ ring: createEventRing(2), heartbeatMs: 60_000 });
    hub.publish("x\nevil: 1\rid: 99", { n: 1 });
    hub.addClient(
      responseLike({
        writeHead: () => undefined,
        write: (chunk: string) => frames.push(chunk),
        end: () => undefined,
        on: () => undefined,
        once: () => undefined,
        flushHeaders: () => undefined,
        destroyed: false,
      }),
      "0",
    );
    hub.close();

    const dataLine = frames
      .join("")
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .at(-1);
    expect(dataLine).toBeDefined();
    const parsed: unknown = JSON.parse((dataLine ?? "").slice(6));
    expect(parsed).toMatchObject({ type: "x-evil: 1-id: 99" });
    expect(
      frames
        .join("")
        .split("\n")
        .some((line) => line.startsWith("evil: ")),
    ).toBe(false);
  });
});

const listenOn = (server: Server): Promise<void> =>
  new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });

const portOf = (server: Server): number => {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no listening port");
  return address.port;
};

describe("the backstop timer and disconnect self-reporting", () => {
  it("should clear one socket life timer per connection on close", async () => {
    const boot = await bootOf();
    // Only timers are faked: real socket events are unaffected, and this case does
    // not wait for frames on the real clock.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const baseline = vi.getTimerCount();
      const clients = Array.from({ length: 3 }, () =>
        openSse(boot.port, "/api/events", { Cookie: cookieOf(boot.token) }),
      );
      // One `SOCKET_LIFE_MS` backstop timer per connection; deadline timers are only
      // built inside `waitFor`, which this case never calls.
      expect(vi.getTimerCount() - baseline).toBe(3);
      for (const client of clients) client.close();
      // Assert the **effect**, not the call: if `close()` did not clearTimeout, three
      // 60s backstop timers would still hang and the count would not return to
      // baseline.
      expect(vi.getTimerCount()).toBe(baseline);
    } finally {
      vi.useRealTimers();
      await boot.close();
    }
  });
});

/** The server closes the stream the moment the first-frame request arrives: a deterministic "server disconnects first" scenario (shared by the two disconnect cases). */
const withEndingServer = async (run: (port: number) => Promise<void>): Promise<void> => {
  const server = createServer((socket) => {
    socket.once("data", () => socket.end());
  });
  await listenOn(server);
  try {
    await run(portOf(server));
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
};

describe("disconnect self-reporting", () => {
  it("should reject with the socket error instead of waiting out the deadline", async () => {
    // Connect to reserved port 1: the kernel never hands 1 to an ephemeral server,
    // leaving one reuse window fewer than "bind then immediately close".
    const sse = openSse(1, "/api/events");
    try {
      // Do not pin `ECONNREFUSED`: the exact errno varies by kernel/platform, but all
      // take the same `error` branch.
      await expect(sse.waitFor(1)).rejects.toThrow(/connection closed \(socket error: /u);
    } finally {
      sse.close();
    }
  });

  it("should reject when the server ends the stream, then stay idempotent on repeated close", async () => {
    await withEndingServer(async (port) => {
      const sse = openSse(port, "/api/events");
      try {
        await expect(sse.waitFor(1)).rejects.toThrow("connection closed (socket closed)");
        // Idempotent: with the server already closed, calling `close()` twice must not
        // overwrite the first reason with an explicit close (`""`).
        sse.close();
        sse.close();
        // Only one assertion here: idempotency is covered by the `waitFor` state
        // assertion below; `not.toThrow()` is trivially true (`close()` only runs
        // `shutdown("")` + `socket.destroy()`, neither throws), and `frames` is
        // trivially 0 (this server never sends a frame), so neither is written.
        await expect(sse.waitFor(1)).rejects.toThrow("connection closed (socket closed)");
      } finally {
        sse.close();
      }
    });
  });
});
