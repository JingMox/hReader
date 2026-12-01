// This layer covers `runtime.dispatch`'s defense against hand-built request
// objects — a missing `req.url` gets a 400, rather than leaving an unreachable
// `?? "/"` default in production code (an explicit guard). Real
// `createRuntime` + real fs; only `req` is swapped for an `IncomingMessage`
// without `url`.

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { createEventRing } from "../../src/server/event-ring";
import { createHub } from "../../src/server/hub";
import { nodePatchDeps } from "../../src/io/node-fs";
import { createRuntime } from "../../src/server/runtime";
import { nodeStyleDeps } from "../../src/style";
import { disposeWatchers, requestLike, watcherLike } from "./casts";

const roots: string[] = [];
afterAll(() => {
  disposeWatchers();
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const runtimeOf = (): { dispose: () => void; runtime: ReturnType<typeof createRuntime> } => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "hr-nourl-")));
  roots.push(workspace);
  writeFileSync(join(workspace, "doc.html"), "<!doctype html><article id='a'>x</article>", "utf8");
  const hub = createHub({ ring: createEventRing(4), heartbeatMs: 60_000 });
  const runtime = createRuntime(
    { workspace, docId: "doc.html", bodyMs: 200 },
    { patch: nodePatchDeps, style: nodeStyleDeps(workspace), watch: () => watcherLike() },
    hub,
  );
  return {
    runtime,
    dispose: () => {
      runtime.close();
      hub.close();
    },
  };
};

describe("runtime · static route missing req.url → 400 invalid_request", () => {
  it.each(["home", "assets", "theme", "themes"] as const)(
    "should reject a %s route without a URL",
    async (kind) => {
      const { runtime, dispose } = runtimeOf();
      const reply = await runtime.dispatch(
        { method: "GET", segments: [], auth: "none", kind },
        {},
        requestLike({ url: undefined }),
      );
      dispose();

      expect(reply.status).toBe(400);
      expect(String(reply.body)).toContain("invalid_request");
      expect(String(reply.body)).toContain("请求行缺少 URL");
    },
  );

  it("should reject a /api/search route without a URL", async () => {
    const { runtime, dispose } = runtimeOf();
    const reply = await runtime.dispatch(
      { method: "GET", segments: ["api", "search"], auth: "cookie", kind: "search" },
      {},
      requestLike({ url: undefined }),
    );
    dispose();

    expect(reply.status).toBe(400);
    expect(String(reply.body)).toContain("invalid_request");
    expect(String(reply.body)).toContain("请求行缺少 URL");
  });

  it("should reject a /f/ asset route without a URL", async () => {
    const { runtime, dispose } = runtimeOf();
    const reply = await runtime.dispatch(
      { method: "GET", segments: ["f", ":cap", "*"], auth: "capability", kind: "docAsset" },
      { cap: "any", path: "doc.html" },
      requestLike({ url: undefined }),
    );
    dispose();

    expect(reply.status).toBe(400);
    expect(String(reply.body)).toContain("invalid_request");
    expect(String(reply.body)).toContain("请求行缺少 URL");
  });

  it("should still serve a normal home request that carries a URL", async () => {
    const { runtime, dispose } = runtimeOf();

    {
      const req = requestLike({
        url: "/?doc=doc.html",
        method: "GET",
        headers: { host: "127.0.0.1:1" },
      });
      const reply = await runtime.dispatch(
        { method: "GET", segments: [], auth: "none", kind: "home" },
        {},
        req,
      );

      expect(reply.status).toBe(200);
      dispose();
    }
  });
});
