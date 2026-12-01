// This layer covers the watcher's three real-world paths — own writes don't
// echo, external edits debounce to one, and rm-then-recreate doesn't crash.
// Counts are asserted by event type and content only: a late fs echo of the
// seed files can take a ring id before the client subscribes, so frame counts
// that include every event type and consecutive-id assumptions are out.

import { readFileSync, renameSync, rmSync } from "node:fs";
import { writeFileSync as writeText } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  actUntilLibraryFrame,
  cookieOf,
  httpCall,
  openSse,
  type SseFrame,
  withServer,
} from "./harness";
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

const isDocChanged = (frame: SseFrame): boolean =>
  frame.event === "doc.changed" && frame.data.includes('"docId":"doc.html"');

describe("watcher · own-write echo", () => {
  it("should emit exactly one event per self write (no echo duplicates)", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      // After each write, wait for "this write's doc.changed actually arrived"
      // before writing the next: neither the echo window nor the debounce relies
      // on a guessed sleep, and an unrelated library.changed never moves the count.
      for (const [index, text] of ["a", "b", "c"].entries()) {
        expect(await append(ctx.port, ctx.token, text)).toBe(200);
        await sse.waitForFrames(isDocChanged, index + 1);
      }
      // The sentinel is written after the last patch: once its library.changed
      // lands, the watcher has dispatched every event the writes caused — a
      // leaked echo duplicate would have had to publish ahead of it.
      const sentinel = await actUntilLibraryFrame(sse, "sentinel.html", () => {
        writeText(join(ctx.workspace, "sentinel.html"), "<p>s</p>", "utf8");
      });
      expect(sentinel.data).toContain('"path":"sentinel.html"');
      const changed = sse.frames.filter(isDocChanged);
      sse.close();

      // Each write yields exactly one event, and the same event must never replay
      // twice (the client would render twice).
      expect(changed).toHaveLength(3);
      const payloads = changed.map((frame) => frame.data);
      expect(new Set(payloads).size).toBe(payloads.length);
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
      const frame = await sse.waitForEvent("doc.changed");
      expect(frame.data).toContain('"docId":"doc.html"');
      // The sentinel's frame proves the watcher dispatched everything the write
      // caused; a second debounced frame would have had to publish ahead of it.
      const sentinel = await actUntilLibraryFrame(sse, "sentinel.html", () => {
        writeText(join(ctx.workspace, "sentinel.html"), "<p>s</p>", "utf8");
      });
      expect(sentinel.data).toContain('"path":"sentinel.html"');
      sse.close();

      const changed = sse.frames.filter(isDocChanged);
      expect(changed).toHaveLength(1);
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
