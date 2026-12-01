// This layer anchors the behaviors that kill handlers' surviving mutants — the
// response-header contract, info's kind/trust gates, the normalize error copy
// for foreign docs, managed normalize's zero side effects, and the receipt
// shape of a managed doc's theme switch.

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { cookieOf, defaultSeed, DOC, docPageOf, httpCall, jsonBodyOf, withServer } from "./harness";
import { withPost } from "./wire";

const FOREIGN = '<!doctype html><html><body><div class="app">plain</div></body></html>';
const FOREIGN_MULTI =
  '<article data-hr-kind="report"><p>a</p></article><article data-hr-kind="slides"><p>b</p></article>';
const NORMALIZABLE = "<article><p>没有 id</p></article>";

const seedWith =
  (html: string) =>
  (workspace: string): void => {
    defaultSeed(workspace);
    writeFileSync(join(workspace, "doc.html"), html, "utf8");
  };

const post = (port: number, token: string, path: string, body: unknown = {}) =>
  httpCall(port, {
    method: "POST",
    path,
    headers: withPost(token),
    body: JSON.stringify(body),
  });

const infoOf = (port: number, token: string) =>
  httpCall(port, {
    path: "/api/doc/doc.html/info",
    headers: { cookie: cookieOf(token) },
  }).then((response) => jsonBodyOf(response) as Record<string, unknown>);

describe("handlers · response-header contract", () => {
  it("should answer JSON api routes with the json content-type and nosniff", async () => {
    await withServer(async (ctx) => {
      const response = await httpCall(ctx.port, {
        path: "/api/doc/doc.html/info",
        headers: { cookie: cookieOf(ctx.token) },
      });
      expect(response.status).toBe(200);
      expect(String(response.headers["content-type"])).toContain("application/json");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
    });
  });

  it("should answer the foreign document route with sandbox CSP and nosniff", async () => {
    await withServer(async (ctx) => {
      const response = await docPageOf(ctx.port, ctx.token, "doc.html");
      expect(response.status).toBe(200);
      const csp = String(response.headers["content-security-policy"] ?? "");
      expect(csp).toContain("sandbox");
      expect(csp).not.toContain("allow-same-origin");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["referrer-policy"]).toBe("no-referrer");
      expect(response.headers["cache-control"]).toBe("no-store");
    }, seedWith(FOREIGN));
  });
});

describe("doc info · kind and stale-trust boundaries", () => {
  it("should omit kind when the doc carries multiple articles", async () => {
    await withServer(async (ctx) => {
      const info = await infoOf(ctx.port, ctx.token);
      expect(info["cls"]).toBe("foreign");
      expect(info).not.toHaveProperty("kind");
    }, seedWith(FOREIGN_MULTI));
  });

  it("should report trust off on a doc that turned managed after a grant", async () => {
    await withServer(async (ctx) => {
      const grant = await post(ctx.port, ctx.token, "/api/doc/doc.html/trust", {
        level: "local",
      });
      expect(grant.status).toBe(200);
      // The grant record is still on disk, but the doc is no longer foreign-tier:
      // info must read cls, not the stale record.
      writeFileSync(ctx.file, DOC, "utf8");
      const info = await infoOf(ctx.port, ctx.token);
      expect(info["cls"]).toBe("managed");
      expect(info["trust"]).toBe("off");
    }, seedWith(FOREIGN));
  });
});

describe("doc normalize · foreign error copy and managed zero-side-effects", () => {
  it("should answer invalid_document naming the missing article", async () => {
    await withServer(async (ctx) => {
      const response = await post(ctx.port, ctx.token, "/api/doc/doc.html/normalize");
      const body = jsonBodyOf(response) as { code: string; message: string };
      expect(response.status).toBe(422);
      expect(body.code).toBe("invalid_document");
      expect(body.message).toContain("没有 <article>");
    }, seedWith(FOREIGN));
  });

  it("should answer invalid_document counting the articles", async () => {
    await withServer(async (ctx) => {
      const response = await post(ctx.port, ctx.token, "/api/doc/doc.html/normalize");
      const body = jsonBodyOf(response) as { code: string; message: string };
      expect(response.status).toBe(422);
      expect(body.code).toBe("invalid_document");
      expect(body.message).toContain("2 个 <article>");
    }, seedWith(FOREIGN_MULTI));
  });

  it("should leave no history snapshot when normalizing a managed doc", async () => {
    await withServer(async (ctx) => {
      const response = await post(ctx.port, ctx.token, "/api/doc/doc.html/normalize");
      expect(response.status).toBe(200);
      expect(jsonBodyOf(response)).toMatchObject({ cls: "managed" });
      // If the `cls === "managed"` early return were removed, the call would reach
      // normalizeFile: the file is unchanged but a snapshot gets left behind —
      // that side effect is exactly what this catches.
      const historyDir = join(ctx.workspace, ".hreader", "history");
      const snapshots = existsSync(historyDir)
        ? readdirSync(historyDir, { recursive: true }).length
        : 0;
      expect(snapshots).toBe(0);
    });
  });
});

describe("handlers · theme switch and trust-tier receipts", () => {
  it("should reply the frozen shape when styling a managed doc", async () => {
    await withServer(async (ctx) => {
      const response = await post(ctx.port, ctx.token, "/api/style", {
        docId: "doc.html",
        visualId: "atelier-editorial",
      });
      expect(response.status).toBe(200);
      const body = jsonBodyOf(response) as Record<string, unknown>;
      expect(body["changed"]).toBe(true);
      expect(body["changedNodes"]).toBeInstanceOf(Array);
      expect(response.body).not.toContain("Stryker");
    });
  });

  it("should refuse to style a normalizable doc before it is managed", async () => {
    await withServer(async (ctx) => {
      const before = readFileSync(ctx.file, "utf8");
      const response = await post(ctx.port, ctx.token, "/api/style", {
        docId: "doc.html",
        visualId: "atelier-editorial",
      });
      expect(response.status).toBe(409);
      // Derive first, then allow: a write that 409s must not have hit disk already.
      expect(readFileSync(ctx.file, "utf8")).toBe(before);
    }, seedWith(NORMALIZABLE));
  });

  it("should answer needs_normalize with the trust message on a managed doc", async () => {
    await withServer(async (ctx) => {
      const response = await post(ctx.port, ctx.token, "/api/doc/doc.html/trust", {
        level: "local",
      });
      const body = jsonBodyOf(response) as { code: string; message: string };
      expect(response.status).toBe(409);
      expect(body.code).toBe("needs_normalize");
      expect(body.message).toContain("权限授权只对普通 HTML 页面开放");
    });
  });

  it("should expose status pending on a freshly appended annotation", async () => {
    await withServer(async (ctx) => {
      const created = await post(ctx.port, ctx.token, "/api/annotation", {
        docId: "doc.html",
        start: 0,
        end: 2,
        text: "正文",
        note: "note",
      });
      expect(created.status).toBe(201);
      const list = jsonBodyOf(
        await httpCall(ctx.port, {
          path: "/api/doc/doc.html/annotations",
          headers: { Cookie: cookieOf(ctx.token) },
        }),
      ) as { annotations: { status: string }[] };
      expect(list.annotations).toHaveLength(1);
      expect(list.annotations[0]?.status).toBe("pending");
      expect(readFileSync(ctx.file, "utf8")).toContain("pending");
    });
  });
});
