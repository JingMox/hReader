// This layer covers startServer starting normally on a workspace mixing
// managed/foreign/corrupt/empty/binary-disguised .html files, and all watcher
// handles being released after close() (no leaks, no errors).

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { nodePatchDeps } from "../../src/io/node-fs";
import { startServer } from "../../src/server/server";
import type { WatchFn } from "../../src/server/watcher";
import { nodeStyleDeps } from "../../src/style";
import { cookieOf, DOC, docPageOf, httpCall, jsonBodyOf } from "./harness";

const FOREIGN =
  '<!doctype html><html><body><div class="app"><script>1</script>外来</div></body></html>';

/** Corrupt UTF-8, empty files, a PNG-header file masquerading as .html — any one of them stalling startup or the index page is a regression. */
const mixedSeed = (workspace: string): void => {
  writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
  writeFileSync(join(workspace, "foreign.html"), FOREIGN, "utf8");
  writeFileSync(join(workspace, "corrupt.html"), Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x61]));
  writeFileSync(join(workspace, "empty.html"), "", "utf8");
  writeFileSync(
    join(workspace, "binary.html"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  mkdirSync(join(workspace, "sub"));
  writeFileSync(join(workspace, "sub", "nested.html"), DOC, "utf8");
};

const withMixedServer = async (
  run: (ctx: {
    readonly workspace: string;
    readonly port: number;
    readonly token: string;
    readonly server: Awaited<ReturnType<typeof startServer>>;
  }) => Promise<void>,
  watch?: WatchFn,
): Promise<void> => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "hr-mix-ws-")));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "hr-mix-home-")));
  mixedSeed(workspace);
  const server = await startServer(
    { workspace, port: 0, home, docId: "doc.html" },
    {
      patch: nodePatchDeps,
      style: nodeStyleDeps(workspace),
      now: Date.now,
      ...(watch === undefined ? {} : { watch }),
    },
  );
  try {
    await run({ workspace, port: server.port, token: server.token, server });
  } finally {
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
};

describe("startServer · mixed workspace", () => {
  it("should start and serve healthz/home/doc despite corrupt, empty, and binary siblings", async () => {
    await withMixedServer(async ({ port, token }) => {
      const health = await httpCall(port, { path: "/healthz" });
      expect(health.status).toBe(200);

      const home = await httpCall(port, { path: "/", headers: { cookie: cookieOf(token) } });
      expect(home.status).toBe(200);

      const entry = await httpCall(port, {
        path: "/s/doc.html",
        headers: { cookie: cookieOf(token) },
      });
      expect(entry.status).toBe(302);

      const doc = await docPageOf(port, token, "doc.html");
      expect(doc.status).toBe(200);
      // A managed doc's CSP kills scripts via default-src 'none' and carries no
      // sandbox — the two sandbox tiers only go out to foreign docs.
      const docCsp = String(doc.headers["content-security-policy"]);
      expect(docCsp).toContain("default-src 'none'");
      expect(docCsp).not.toContain("sandbox");

      // Corrupt UTF-8 and binary-disguised .html: status.ts deliberately maps
      // invalid_utf8 to 500 (an error the client cannot fix). What we pin is a
      // **structured error, not a crash** — the server must keep answering.
      const corrupt = await httpCall(port, {
        path: "/s/corrupt.html",
        headers: { cookie: cookieOf(token) },
      });
      expect(corrupt.status).toBe(500);
      expect(jsonBodyOf(corrupt)).toMatchObject({ code: "invalid_utf8" });
      const binary = await httpCall(port, {
        path: "/s/binary.html",
        headers: { cookie: cookieOf(token) },
      });
      expect(binary.status).toBe(500);
      expect(jsonBodyOf(binary)).toMatchObject({ code: "invalid_utf8" });

      const after = await httpCall(port, { path: "/healthz" });
      expect(after.status).toBe(200);
    });
  });
});

describe("startServer · watcher lifecycle", () => {
  it("should close every watch handle when the server closes", async () => {
    const handles: { closed: boolean }[] = [];
    const events: ((event: string, name: string | undefined) => void)[] = [];
    const watch: WatchFn = (_dir, onEvent) => {
      events.push(onEvent);
      const handle = {
        closed: false,
        close: () => {
          handle.closed = true;
        },
      };
      handles.push(handle);
      return handle;
    };

    // The workspace is watched from startup (library tier); the fixture's finally
    // runs a real close().
    await withMixedServer(() => Promise.resolve(), watch);

    expect(handles.length).toBeGreaterThan(0);
    for (const handle of handles) expect(handle.closed).toBe(true);
  });
});
