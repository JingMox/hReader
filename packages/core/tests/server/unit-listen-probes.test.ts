// This layer covers `listen.ts`'s two port probes (identity, IPv6 occupancy)
// and `server.ts`'s "v6 busy only warns" arm.
//
// All are branches where "the other end of the port is not ours": really
// bouncing a listener expresses the symptom better than mocking `node:http`.

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { nodePatchDeps } from "../../src/io/node-fs";
import { ipv6Occupied, ownerOfPort } from "../../src/server/listen";
import { startServer } from "../../src/server/server";
import { nodeStyleDeps } from "../../src/style";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tmp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

const listen = async (
  target: number | { readonly port: number; readonly host: string; readonly ipv6Only?: boolean },
): Promise<Server> => {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(typeof target === "number" ? { port: target } : target, resolve);
  });
  return server;
};

const close = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });

describe("ownerOfPort · answers but not our /healthz", () => {
  it("should answer other when the health body is not JSON at all", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("<html>另一个工具的主页</html>");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    try {
      // Non-JSON = not our `/healthz` (pidOfHealth's catch arm), so "not you" is
      // safe to assert.
      expect(await ownerOfPort({ port, token: "t".repeat(32), pid: 12345, workspace: "/ws" })).toBe(
        "other",
      );
    } finally {
      await close(server);
    }
  });
});

describe("ownerOfPort · open but not listening (or not listening HTTP)", () => {
  it("should answer other when the health body is JSON but not an object (e.g. a bare number)", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("42");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    try {
      // Valid JSON but no pid field: another tool can answer JSON too, so it must
      // not be taken for "ours".
      expect(await ownerOfPort({ port, token: "t".repeat(32), pid: 12345, workspace: "/ws" })).toBe(
        "other",
      );
    } finally {
      await close(server);
    }
  });

  it("should answer unknown when nothing is listening (timeout/unreachable never deletes the record)", async () => {
    const probe = await listen(0);
    const address = probe.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    await close(probe);

    expect(await ownerOfPort({ port, token: "t".repeat(32), pid: 1, workspace: "/ws" })).toBe(
      "unknown",
    );
  });
});

describe("ipv6Occupied · informational only", () => {
  it("should be false when the port is free", async () => {
    const probe = await listen({ port: 0, host: "127.0.0.1" });
    const address = probe.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    await close(probe);

    expect(await ipv6Occupied(port)).toBe(false);
  });

  it("should be true when a v6-only listener holds the port", async () => {
    const v6 = await listen({ port: 0, host: "::", ipv6Only: true });
    const address = v6.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    try {
      expect(await ipv6Occupied(port)).toBe(true);
    } finally {
      await close(v6);
    }
  });
});

describe("server · existing :: listener only warns", () => {
  it("should start on v4 and print the IPv6 advisory row", async () => {
    const workspace = tmp("hr-v6-ws-");
    writeFileSync(
      join(workspace, "doc.html"),
      '<article data-hr-id="hr-a"><p data-hr-id="hr-b">x</p></article>',
      "utf8",
    );
    const home = tmp("hr-v6-home-");
    // A v6-only listener holds the port first: v4 can still bind (the probe's
    // premise), but IPv6 traffic gets picked up by it.
    const v6 = await listen({ port: 0, host: "::", ipv6Only: true });
    const address = v6.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const rows: string[] = [];

    const server = await startServer(
      {
        workspace,
        port,
        home,
        docId: "doc.html",
        diagnose: (row: string) => {
          rows.push(row);
        },
      },
      { patch: nodePatchDeps, style: nodeStyleDeps(workspace), now: Date.now },
    );
    try {
      expect(server.port).toBe(port);
      expect(rows.join("")).toContain(`注意：:: 上已有监听，经 IPv6 访问端口 ${String(port)}`);
    } finally {
      await server.close();
      await close(v6);
    }
  });
});
