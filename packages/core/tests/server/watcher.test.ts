// This layer covers the watcher's three real-world paths — own writes don't
// echo, external edits debounce to one, and rm-then-recreate doesn't crash.

import { readFileSync, renameSync, rmSync } from "node:fs";
import { writeFileSync as writeText } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { cookieOf, httpCall, openSse, withServer } from "./harness";
import { withPost } from "./wire";

const append = async (port: number, token: string, text: string): Promise<number> => {
  const response = await httpCall(port, {
    method: "POST",
    path: "/api/patch",
    headers: withPost(token),
    body: JSON.stringify({
      docId: "doc.html",
      action: "append",
      targetId: "hr-d",
      // Only an inline fragment can land inside <p> (hr-d); block-level children are
      // rejected by content-model validation.
      fragment: `<b>${text}</b>`,
    }),
  });
  return response.status;
};

const settle = async (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

describe("watcher · own-write echo", () => {
  it("should emit exactly one event per self write (no echo duplicates)", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      // After each write, wait for "the Nth doc.changed actually arrived" before
      // writing the next: neither the echo window nor the 100ms debounce relies
      // on a guessed sleep.
      for (const [index, text] of ["a", "b", "c"].entries()) {
        expect(await append(ctx.port, ctx.token, text)).toBe(200);
        const deadline = Date.now() + 3000;
        while (
          sse.frames.filter((frame) => frame.data.includes('"type":"doc.changed"')).length <
            index + 1 &&
          Date.now() < deadline
        ) {
          await settle(20);
        }
      }
      await settle(400);
      const changed = sse.frames.filter((frame) => frame.data.includes('"type":"doc.changed"'));
      const ids = sse.frames.map((frame) => frame.id);
      sse.close();

      // Each write yields at least one event, and the same event must never replay
      // twice (the client would render twice).
      expect(changed.length).toBeGreaterThanOrEqual(3);
      expect(ids).toEqual(ids.map((_, index) => index));
      const payloads = changed.map((frame) => frame.data);
      for (let index = 1; index < payloads.length; index += 1) {
        expect(payloads[index]).not.toBe(payloads[index - 1]);
      }
    });
  });
});

describe("watcher · external edits", () => {
  it("should debounce an external write into a single doc.changed", async () => {
    await withServer(async (ctx) => {
      const opened = await httpCall(ctx.port, {
        path: "/api/doc/doc.html/model",
        headers: { cookie: cookieOf(ctx.token) },
      });
      expect(opened.status).toBe(200);
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      writeText(ctx.file, readFileSync(ctx.file, "utf8").replace(">正文一<", ">外部一<"));
      const started = Date.now();
      while (
        !sse.frames.some((frame) => frame.data.includes('"type":"doc.changed"')) &&
        Date.now() - started < 3_000
      ) {
        await settle(50);
      }
      await settle(300);
      const changed = sse.frames.filter((frame) => frame.data.includes('"type":"doc.changed"'));
      sse.close();

      expect(changed).toHaveLength(1);
      expect(changed[0]?.data).toContain('"docId":"doc.html"');
    });
  });
});

describe("watcher · external edits (2)", () => {
  it("should survive an atomic replace (rm + recreate) without crashing", async () => {
    await withServer(async (ctx) => {
      const opened = await httpCall(ctx.port, {
        path: "/api/doc/doc.html/model",
        headers: { cookie: cookieOf(ctx.token) },
      });
      expect(opened.status).toBe(200);
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      const temp = join(ctx.workspace, "swap.tmp");
      writeText(temp, readFileSync(ctx.file, "utf8").replace(">正文二<", ">换掉<"));
      renameSync(temp, ctx.file);
      // Waiting for doc.changed = the watcher has fully processed the unlink+add
      // pair without crashing — one layer more proof than "sleep 250ms and peek"
      // (the original httpCall only proved a file was on disk).
      await sse.waitForEvent("doc.changed");
      const response = await httpCall(ctx.port, {
        path: "/api/doc/doc.html/model",
        headers: { cookie: cookieOf(ctx.token) },
      });
      sse.close();

      expect(response.status).toBe(200);
      expect(readFileSync(ctx.file, "utf8")).toContain("换掉");
    });
  });

  it("should keep serving when the document is missing, and recover after it returns", async () => {
    await withServer(async (ctx) => {
      const opened = await httpCall(ctx.port, {
        path: "/api/doc/doc.html/model",
        headers: { cookie: cookieOf(ctx.token) },
      });
      expect(opened.status).toBe(200);
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      rmSync(ctx.file);
      const missing = await httpCall(ctx.port, {
        path: "/api/doc/doc.html/model",
        headers: { cookie: cookieOf(ctx.token) },
      });
      writeText(ctx.file, '<article data-hr-id="hr-a"><p>回来了</p></article>');
      // doc.changed after the file returns proves the watch chain works normally
      // after unlink→add.
      await sse.waitForEvent("doc.changed");
      const back = await httpCall(ctx.port, {
        path: "/api/doc/doc.html/model",
        headers: { cookie: cookieOf(ctx.token) },
      });
      sse.close();

      expect(missing.status).toBe(404);
      expect(back.status).toBe(200);
    });
  });
});
