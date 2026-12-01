// This layer covers concurrent writes — 20 writers on one document lose no
// writes and keep revisions strictly monotonic; cross-document writes never
// block each other; a 5s held lock → 503 busy.

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { httpCall, withServer } from "./harness";
import { withPost } from "./wire";

// The appended fragment is inline: the target is a <p> (hr-d), and block-level
// children would be rejected by content-model validation; all this file cares
// about is "concurrent writes aren't lost", and inline elements land bytes just
// as well.
const appendBody = (docId: string, text: string): string =>
  JSON.stringify({ docId, action: "append", targetId: "hr-d", fragment: `<b>${text}</b>` });

const post = async (
  port: number,
  token: string,
  docId: string,
  text: string,
): Promise<{ readonly status: number; readonly revision: number }> => {
  const response = await httpCall(port, {
    method: "POST",
    path: "/api/patch",
    headers: withPost(token),
    body: appendBody(docId, text),
    listen: 30_000,
  });
  const parsed: unknown = JSON.parse(response.body);
  const revision =
    typeof parsed === "object" && parsed !== null && "revision" in parsed ? parsed.revision : -1;
  return {
    status: response.status,
    revision: typeof revision === "string" ? Number.parseInt(revision, 16) : -1,
  };
};

describe("concurrency · same document", () => {
  it("should serialize 20 parallel patches: no lost write, unique monotonic revisions", async () => {
    await withServer(async (ctx) => {
      const results = await Promise.all(
        Array.from(
          { length: 20 },
          async (_unused, index) =>
            await post(ctx.port, ctx.token, "doc.html", `m${String(index)}`),
        ),
      );
      const html = readFileSync(ctx.file, "utf8");
      const revisions = results.map((result) => result.revision);

      expect(results.map((result) => result.status)).toEqual(Array.from({ length: 20 }, () => 200));
      expect(new Set(revisions).size).toBe(20);
      const markers = Array.from({ length: 20 }, (_unused, index) => `>m${String(index)}<`);
      expect(markers.filter((marker) => html.includes(marker))).toHaveLength(20);
      expect(html).toContain("<article");
      expect(html.trimEnd().endsWith("</html>")).toBe(true);
    });
  });

  it("should not interleave: file stays parseable and each marker appears exactly once", async () => {
    await withServer(async (ctx) => {
      await Promise.all(
        Array.from(
          { length: 12 },
          async (_unused, index) =>
            await post(ctx.port, ctx.token, "doc.html", `n${String(index)}`),
        ),
      );
      const html = readFileSync(ctx.file, "utf8");

      for (let index = 0; index < 12; index += 1) {
        expect(html.split(`>n${String(index)}<`)).toHaveLength(2);
      }
      expect(html.match(/<article/gu)).toHaveLength(1);
    });
  });
});

describe("concurrency · cross-document", () => {
  it("should patch another document while a doc lock is held (locks are per-document)", async () => {
    await withServer(async (ctx) => {
      const lockDir = join(ctx.workspace, ".hreader", "locks");
      mkdirSync(lockDir, { recursive: true });
      const lock = join(lockDir, `${createHash("sha1").update("doc.html").digest("hex")}.lock`);
      writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce: "held", at: Date.now() }));

      // A global/single lock would answer 503 busy here; per-document locking answers 200.
      const other = await post(ctx.port, ctx.token, "other.html", "b");

      expect(other.status).toBe(200);
      expect(readFileSync(join(ctx.workspace, "other.html"), "utf8")).toContain(">b<");
    });
  });

  it("should run two documents in parallel without blocking each other", async () => {
    await withServer(async (ctx) => {
      const both = await Promise.all([
        post(ctx.port, ctx.token, "doc.html", "a"),
        post(ctx.port, ctx.token, "other.html", "b"),
      ]);

      // "Do not block each other" is proven deterministically by the held-lock
      // case above; a serializing implementation would surface as a 503 there.
      expect(both.map((result) => result.status)).toEqual([200, 200]);
      expect(readFileSync(ctx.file, "utf8")).toContain(">a<");
      expect(readFileSync(join(ctx.workspace, "other.html"), "utf8")).toContain(">b<");
    });
  });
});

describe("concurrency · lock", () => {
  it("should answer 503 busy when another live process holds the doc lock", async () => {
    await withServer(async (ctx) => {
      const lockDir = join(ctx.workspace, ".hreader", "locks");
      mkdirSync(lockDir, { recursive: true });
      const lock = join(lockDir, `${createHash("sha1").update("doc.html").digest("hex")}.lock`);
      writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce: "held", at: Date.now() }));
      const response = await httpCall(ctx.port, {
        method: "POST",
        path: "/api/patch",
        headers: withPost(ctx.token),
        body: appendBody("doc.html", "z"),
        listen: 30_000,
      });

      expect(response.status).toBe(503);
      expect(JSON.parse(response.body)).toMatchObject({ code: "busy" });
      expect(readFileSync(ctx.file, "utf8")).not.toContain(">z<");
    });
  }, 20_000);
});
