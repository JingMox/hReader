// This layer covers adversarial watcher/runtime state cases —
// a write-only-never-read subdirectory doc losing external edits, `active`
// being re-pointed after a remember failure, doc.error from an external
// unlink/rename, and debounce converging to a single doc.changed.

import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { nodePatchDeps } from "../../src/io/node-fs";
import { DOC, cookieOf, defaultSeed, httpCall, openSse, withServer } from "./harness";
import { withPost } from "./wire";

const subSeed = (workspace: string): void => {
  defaultSeed(workspace);
  mkdirSync(join(workspace, "sub"));
  writeFileSync(join(workspace, "sub", "inner.html"), DOC, "utf8");
};

const binSeed = (workspace: string): void => {
  defaultSeed(workspace);
  writeFileSync(join(workspace, "bin.html"), Buffer.from([0xff, 0xfe, 0x41]));
};

describe("watcher · subdirectory doc written but never read", () => {
  it("should publish doc.changed when a write-only subdirectory doc is edited externally", async () => {
    const now = Date.now();
    await withServer(
      async (ctx) => {
        const patch = await httpCall(ctx.port, {
          method: "POST",
          path: "/api/patch",
          headers: withPost(ctx.token),
          body: JSON.stringify({
            docId: "sub/inner.html",
            action: "append",
            targetId: "hr-d",
            fragment: "<b>x</b>",
          }),
        });
        expect(patch.status).toBe(200);
        const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
        await sse.waitFor(1);
        writeFileSync(
          join(ctx.workspace, "sub", "inner.html"),
          `${DOC}\r\n<!-- external -->`,
          "utf8",
        );
        const frame = await sse.waitForEvent("doc.changed");
        sse.close();

        expect(frame.data).toContain('"docId":"sub/inner.html"');
      },
      subSeed,
      { patch: { ...nodePatchDeps, clock: { now: () => new Date(now) } } },
    );
  });
});

describe("watcher · remember failure", () => {
  it("should keep tracking the previous active doc after remember fails on a binary doc", async () => {
    await withServer(async (ctx) => {
      const ok = await httpCall(ctx.port, {
        path: "/api/doc/doc.html/model",
        headers: { cookie: cookieOf(ctx.token) },
      });
      const bad = await httpCall(ctx.port, {
        path: "/api/doc/bin.html/model",
        headers: { cookie: cookieOf(ctx.token) },
      });
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      writeFileSync(ctx.file, `${DOC}\r\n<!-- still active -->`, "utf8");
      const frame = await sse.waitForEvent("doc.changed");
      sse.close();

      expect(ok.status).toBe(200);
      expect(bad.status).toBe(500);
      expect(frame.data).toContain('"docId":"doc.html"');
    }, binSeed);
  });
});

describe("watcher · external delete and rename", () => {
  it("should publish doc.error when the active file is unlinked externally", async () => {
    await withServer(async (ctx) => {
      await httpCall(ctx.port, {
        path: "/api/doc/doc.html/model",
        headers: { cookie: cookieOf(ctx.token) },
      });
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      unlinkSync(ctx.file);
      const frame = await sse.waitForEvent("doc.error");
      sse.close();

      expect(frame.data).toContain('"path":"doc.html"');
    });
  });

  it("should publish doc.error on rename-away and doc.changed on a byte-different recreate", async () => {
    await withServer(async (ctx) => {
      await httpCall(ctx.port, {
        path: "/api/doc/doc.html/model",
        headers: { cookie: cookieOf(ctx.token) },
      });
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      const moved = join(ctx.workspace, "moved.html");
      renameSync(ctx.file, moved);
      const errorFrame = await sse.waitForEvent("doc.error");
      // Moving identical bytes back gets swallowed by revision debounce ("not
      // changed, not sent"); an editor-style atomic save swaps in new bytes.
      writeFileSync(ctx.file, `${DOC}\r\n<!-- recreated -->`, "utf8");
      const changed = await sse.waitForEvent("doc.changed");
      sse.close();

      expect(errorFrame.data).toContain('"path":"doc.html"');
      expect(changed.data).toContain('"docId":"doc.html"');
    });
  });
});

describe("watcher · rapid consecutive edits", () => {
  it("should coalesce a burst of external edits into a single doc.changed carrying the final revision", async () => {
    await withServer(async (ctx) => {
      await httpCall(ctx.port, {
        path: "/api/doc/doc.html/model",
        headers: { cookie: cookieOf(ctx.token) },
      });
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      const finalText = `${DOC}\r\n<!-- burst-final -->`;
      writeFileSync(ctx.file, `${DOC}\r\n<!-- burst-1 -->`, "utf8");
      writeFileSync(ctx.file, `${DOC}\r\n<!-- burst-2 -->`, "utf8");
      writeFileSync(ctx.file, finalText, "utf8");
      const frame = await sse.waitForEvent("doc.changed");
      sse.close();

      const { createHash } = await import("node:crypto");
      const revision = createHash("sha256").update(finalText, "utf8").digest("hex").slice(0, 16);
      expect(frame.data).toContain(`"revision":"${revision}"`);
      expect(sse.frames.filter((item) => item.event === "doc.changed")).toHaveLength(1);
    });
  });
});
