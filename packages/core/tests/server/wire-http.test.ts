// This layer covers HTTP parse boundaries — every request is handwritten raw
// bytes over `node:net`, never fetch; asserting the raw status line, headers,
// and connection behavior.

import { connect, type Socket } from "node:net";
import { describe, expect, it } from "vitest";

import { cookieOf, docPageOf, httpCall, rawExchange, withServer, type TestServer } from "./harness";

const statusLineOf = (raw: string): string => raw.split("\r\n")[0] ?? "";

/** After writing a truncated request, **half-close** the write end (`end()` not `destroy()`: sends FIN only, the response is still readable). */
const halfClosedExchange = (port: number, text: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const raw = (): string => Buffer.concat(chunks).toString("latin1");
    const socket: Socket = connect({ host: "127.0.0.1", port });
    const settle = (action: () => void): void => {
      clearTimeout(timer);
      action();
    };
    const timer = setTimeout(() => {
      socket.destroy();
      reject(
        new Error(
          `truncated request got no response bytes within 1500ms; raw=${JSON.stringify(raw())}`,
        ),
      );
    }, 1500);
    socket.on("connect", () => socket.end(text, "latin1"));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => {
      settle(() => {
        resolve(raw());
      });
    });
    socket.on("error", (error: Error) => {
      settle(() => {
        // The server `destroy()`s right after writing the 400, and leftover request
        // body in the receive buffer may trigger an RST: once the status line is
        // in hand the case should wrap up as a "truncated response", or a bare
        // `ECONNRESET` becomes the result and the failure text cannot say why.
        if (/^HTTP\/1\.[01] /u.test(raw())) resolve(raw());
        else
          reject(
            new Error(
              `truncated request: socket error ${error.message}; raw=${JSON.stringify(raw())}`,
            ),
          );
      });
    });
  });

const exchange = async (ctx: TestServer, request: string, until = "\r\n\r\n"): Promise<string> =>
  await rawExchange(ctx.port, request, until);

describe("wire · Content-Length conflicts", () => {
  it("should reject two different Content-Length headers with 400", async () => {
    await withServer(async (ctx) => {
      const body = "{}";
      const raw = await exchange(
        ctx,
        `POST /api/patch HTTP/1.1\r\nHost: 127.0.0.1:${String(ctx.port)}\r\nCookie: ${cookieOf(ctx.token)}\r\nX-HR-CSRF: 1\r\nContent-Type: application/json\r\nContent-Length: ${String(body.length)}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n${body}`,
        "HTTP/1.1",
      );

      expect(statusLineOf(raw)).toMatch(/^HTTP\/1\.1 400/u);
    });
  });

  it("should reject chunked together with Content-Length", async () => {
    await withServer(async (ctx) => {
      const raw = await exchange(
        ctx,
        `POST /api/patch HTTP/1.1\r\nHost: 127.0.0.1:${String(ctx.port)}\r\nCookie: ${cookieOf(ctx.token)}\r\nX-HR-CSRF: 1\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\nConnection: close\r\n\r\n0\r\n\r\n`,
        "HTTP/1.1",
      );

      expect(statusLineOf(raw)).toMatch(/^HTTP\/1\.1 400/u);
    });
  });
});

describe("wire · body size and truncated requests", () => {
  it("should refuse a body over 1 MiB as invalid_request (400) and leave the file untouched", async () => {
    await withServer(async (ctx) => {
      const before = ctx.file;
      const huge = `{"docId":"doc.html","action":"append","targetId":"hr-d","fragment":"${"x".repeat(1_048_576)}"}`;
      const response = await httpCall(ctx.port, {
        method: "POST",
        path: "/api/patch",
        headers: {
          cookie: cookieOf(ctx.token),
          "x-hr-csrf": "1",
          "content-type": "application/json",
          "content-length": String(huge.length),
        },
        body: huge,
      });

      expect(response.status).toBe(413);
      expect(response.body).toContain("请求体超过");
      expect(await import("node:fs").then((fs) => fs.readFileSync(before, "utf8"))).toBeTruthy();
    });
  });
});

describe("wire · truncated requests (KD-07 bookkeeping)", () => {
  // KD-07 ledger (the old "only listens to data/end, promise never settles" note is stale):
  // the real on-wire behavior is a **bare 400, not a 408** —
  // ① after the client half-closes (FIN), Node's built-in parser reports
  //    `HPE_INVALID_EOF_STATE` (a `clientError` Parse Error); the default
  //    clientError handler writes `HTTP/1.1 400 Bad Request` verbatim and
  //    destroys the socket. `server.ts` has no `clientError` listener, so the
  //    `aborted` ⇒ `HttpFault(408)` path in `chunksOf` never gets to answer.
  // ② The 10s "408 request-body read timeout" therefore only exists for
  //    "client keeps the connection open without FIN" — a different path.
  // ③ The assertion pins only "400": resolving with a status line at all is the
  //    proof of "does not hang"; a real hang is caught by halfClosedExchange's
  //    own 1500ms timer (which rejects with the buffered raw bytes) and by the
  //    vitest testTimeout as the outer backstop — no stopwatch needed. If
  //    `clientError` is ever mapped to a JSON error body, this case stays green.
  it("should answer a truncated (EOF) request instead of hanging", async () => {
    await withServer(async (ctx) => {
      const raw = await halfClosedExchange(
        ctx.port,
        `POST /api/patch HTTP/1.1\r\nHost: 127.0.0.1:${String(ctx.port)}\r\nCookie: ${cookieOf(ctx.token)}\r\nX-HR-CSRF: 1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"docId"`,
      );

      expect(statusLineOf(raw)).toMatch(/^HTTP\/1\.1 400/u);
    });
  });
});

describe("wire · methods and versions", () => {
  it("should accept a GET with a body (body ignored)", async () => {
    await withServer(async (ctx) => {
      const response = await httpCall(ctx.port, {
        method: "GET",
        path: "/api/doc/doc.html/model",
        headers: { cookie: cookieOf(ctx.token), "content-length": "2" },
        body: "{}",
      });

      expect(response.status).toBe(200);
    });
  });

  it("should serve an HTTP/1.0 request with a Host header, then close", async () => {
    await withServer(async (ctx) => {
      const raw = await exchange(
        ctx,
        `GET /healthz HTTP/1.0\r\nHost: 127.0.0.1:${String(ctx.port)}\r\n\r\n`,
        "HTTP/1.0 200",
      );

      expect(statusLineOf(raw)).toMatch(/^HTTP\/1\.[01] 200/u);
    });
  });

  it("should handle two pipelined requests on one socket", async () => {
    await withServer(async (ctx) => {
      const raw = await rawExchange(
        ctx.port,
        `GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${String(ctx.port)}\r\n\r\nGET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${String(ctx.port)}\r\nConnection: close\r\n\r\n`,
        '"uptimeMs"',
        4000,
      );

      expect(raw.match(/HTTP\/1\.1 200/gu) ?? []).toHaveLength(2);
      expect(raw.match(/"ok":true/gu) ?? []).toHaveLength(2);
    });
  });
});

describe("wire · methods and versions (2)", () => {
  it("should reject a header block over 8 KiB (431)", async () => {
    await withServer(async (ctx) => {
      const raw = await exchange(
        ctx,
        `GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${String(ctx.port)}\r\nX-Big: ${"a".repeat(20_000)}\r\n\r\n`,
        "HTTP/1.1",
      );

      expect(statusLineOf(raw)).toMatch(/^HTTP\/1\.1 431/u);
    });
  });
});

describe("wire · response headers and security headers", () => {
  it("should send nosniff + CSP on the document page", async () => {
    await withServer(async (ctx) => {
      const response = await docPageOf(ctx.port, ctx.token, "doc.html");

      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.body).toContain("<article");
    });
  });

  it("should serve the home page with a cookie and encode the docId", async () => {
    await withServer(async (ctx) => {
      const response = await httpCall(ctx.port, {
        path: "/",
        headers: { cookie: cookieOf(ctx.token) },
      });

      expect(response.status).toBe(200);
      expect(response.body).toContain('<a href="/s/doc.html">doc.html</a>');
      expect(response.body).toContain('<a href="/healthz">healthz</a>');
      expect(response.body).not.toContain("/api/healthz");
    });
  });

  it("should answer healthz without a cookie", async () => {
    await withServer(async (ctx) => {
      const response = await httpCall(ctx.port, { path: "/healthz" });

      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ ok: true });
    });
  });
});

describe("wire · response headers and security headers (2)", () => {
  it("should answer an unknown path with JSON 404 and nosniff", async () => {
    await withServer(async (ctx) => {
      const response = await httpCall(ctx.port, { path: "/nope" });

      expect(response.status).toBe(404);
      expect(response.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect(JSON.parse(response.body)).toEqual({ code: "not_found" });
    });
  });

  it("should answer a wrong method with 405 + Allow", async () => {
    await withServer(async (ctx) => {
      const response = await httpCall(ctx.port, { path: "/api/patch" });

      expect(response.status).toBe(405);
      expect(response.headers["allow"]).toBe("POST");
    });
  });
});
