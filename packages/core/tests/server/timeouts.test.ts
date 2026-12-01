// This layer covers the connection's three timeout tiers (headers/body/idle)
// and the established semantics of malformed `Last-Event-ID` — all with tiny
// timeout values, never actually waiting 10/30 seconds; every socket has a hard
// ceiling and a hang is a failure.

import { connect } from "node:net";

import { describe, expect, it } from "vitest";

import { createEventRing } from "../../src/server/event-ring";
import { cookieOf, rawExchange, withServer, type TestServer } from "./harness";

const TINY = { headersMs: 200, bodyMs: 200, idleMs: 200 } as const;

interface Exchange {
  readonly raw: string;
  readonly closed: boolean;
}

/** After writing the raw bytes, only wait for "connection closed or timed out" — used to observe whether the server wraps up on its own. */
const drain = (port: number, text: string, budgetMs = 2000): Promise<Exchange> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = connect({ host: "127.0.0.1", port });
    let closed = false;
    const finish = (): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve({
        raw: Buffer.concat(chunks).toString("latin1"),
        closed: closed || socket.destroyed,
      });
    };
    const timer = setTimeout(finish, budgetMs);
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on("close", () => {
      closed = true;
      finish();
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("connect", () => socket.write(text, "latin1"));
  });

const chunkedHead = (ctx: TestServer): string =>
  [
    "POST /api/patch HTTP/1.1",
    `Host: 127.0.0.1:${String(ctx.port)}`,
    `Cookie: ${cookieOf(ctx.token)}`,
    "X-HR-CSRF: 1",
    "Content-Type: application/json",
    "Transfer-Encoding: chunked",
    "",
    "5",
    "abc",
  ].join("\r\n");

describe("timeouts · truncated request body (slowloris)", () => {
  it("should answer 408 and close when a chunked body stalls", async () => {
    await withServer(async (ctx) => {
      const { raw, closed } = await drain(ctx.port, chunkedHead(ctx));

      expect(raw).toMatch(/^HTTP\/1\.1 408/u);
      expect(closed).toBe(true);
    }, TINY);
  });
});

describe("timeouts · truncated request headers", () => {
  // Incomplete headers go to Node's `requestTimeout` — both a 408 and a dropped
  // connection are compliant.
  it("should either answer 408 or close when the request line is never finished", async () => {
    await withServer(async (ctx) => {
      const { raw, closed } = await drain(ctx.port, "GET /");

      expect(closed).toBe(true);
      expect(raw === "" || raw.startsWith("HTTP/1.1 408")).toBe(true);
    }, TINY);
  });
});

describe("timeouts · keep-alive idle", () => {
  it("should close an idle keep-alive connection after the idle window", async () => {
    await withServer(async (ctx) => {
      const text = [
        "GET /healthz HTTP/1.1",
        `Host: 127.0.0.1:${String(ctx.port)}`,
        `Cookie: ${cookieOf(ctx.token)}`,
        "Connection: keep-alive",
        "",
        "",
      ].join("\r\n");
      const { raw, closed } = await drain(ctx.port, text, 1500);

      expect(raw).toMatch(/^HTTP\/1\.1 200/u);
      expect(closed).toBe(true);
    }, TINY);
  });
});

describe("Last-Event-ID · malformed values (known non-goal, silently treated as a miss)", () => {
  it("should treat a malformed Last-Event-ID as 0 and never crash the stream", async () => {
    await withServer(async (ctx) => {
      const text = [
        "GET /api/events HTTP/1.1",
        `Host: 127.0.0.1:${String(ctx.port)}`,
        `Cookie: ${cookieOf(ctx.token)}`,
        "Last-Event-ID: not-a-number",
        "",
        "",
      ].join("\r\n");
      const raw = await rawExchange(ctx.port, text, "retry: 2000", 1500);

      expect(raw).toMatch(/^HTTP\/1\.1 200/u);
      expect(raw).toContain('data: {"type":"ready"}');
      expect(raw).not.toContain('"type":"reset"');
    }, TINY);
  });

  it("should map a malformed id to 0, which is a miss once the ring is trimmed (full re-fetch)", () => {
    const ring = createEventRing(2);
    ring.push("doc.changed", {});
    ring.push("doc.changed", {});
    ring.push("doc.changed", {});

    const lookup = ring.since(0);

    expect(lookup.hit).toBe(false);
    // On a miss no ring events are backfilled: the client first gets a `reset`,
    // then refetches the whole page (see hub.backfill).
    expect(lookup.events).toEqual([]);
  });
});
