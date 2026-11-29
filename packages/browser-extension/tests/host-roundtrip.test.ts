// The real host round trip: the extension side talks to the actual
// `serveHost` from packages/cli over an in-memory frame pipe — real 4-byte
// framing, real origin gate, real writeCapture onto a temp workspace — so the
// message shapes the extension emits are proven against the shipped host,
// not a reimplementation of it.

import { existsSync } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { nodePatchDeps } from "@hreader/core";
import { mkdtempAt, rmAt } from "../../core/tests/io/harness.ts";
import type { HostConfig } from "../../cli/src/native-host/config.ts";
import { EXTENSION_ORIGIN } from "../../cli/src/native-host/extension-id.ts";
import { serveHost } from "../../cli/src/native-host/protocol.ts";

import type { ExtensionApi } from "../src/api.ts";
import { capturePage, helloHost, listTargets } from "../src/runtime.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** In-memory byte pipe: chunks pushed in are yielded to serveHost's stdin until `end()`. */
const pipeOf = () => {
  const queue: (Uint8Array | "end")[] = [];
  let wake: (() => void) | undefined;
  const stdin = (async function* (): AsyncGenerator<Uint8Array> {
    for (;;) {
      while (queue.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      const next = queue.shift();
      if (next === "end" || next === undefined) return;
      yield next;
    }
  })();
  return {
    stdin,
    push: (bytes: Uint8Array) => {
      queue.push(bytes);
      wake?.();
    },
    end: () => {
      queue.push("end");
      wake?.();
    },
  };
};

const frameOf = (message: unknown): Uint8Array => {
  const body = encoder.encode(JSON.stringify(message));
  const frame = new Uint8Array(4 + body.byteLength);
  new DataView(frame.buffer).setUint32(0, body.byteLength, true);
  frame.set(body, 4);
  return frame;
};

const unframe = (frame: Uint8Array): unknown => {
  const length = new DataView(frame.buffer, frame.byteOffset).getUint32(0, true);
  return JSON.parse(decoder.decode(frame.subarray(4, 4 + length))) as unknown;
};

const dirs: string[] = [];
const ends: (() => void)[] = [];

afterAll(async () => {
  for (const end of ends) end();
  for (const dir of dirs) await rmAt(dir);
});

interface Boot {
  readonly api: ExtensionApi;
  readonly workspace: string;
}

const boot = async (scriptResult?: unknown): Promise<Boot> => {
  const home = await mkdtempAt("hreader-ext-home-");
  const workspace = await mkdtempAt("hreader-ext-ws-");
  dirs.push(home, workspace);
  const realWs = await realpath(workspace);
  const config: HostConfig = {
    version: 1,
    workspaces: [{ id: "w1", path: realWs, realPath: realWs, label: "主库" }],
    defaultWorkspaceId: "w1",
  };
  const pipe = pipeOf();
  const pending: ((reply: unknown) => void)[] = [];
  ends.push(pipe.end);
  const serving = serveHost({
    stdin: pipe.stdin,
    stdout: (frame) => {
      const resolve = pending.shift();
      if (resolve === undefined) return;
      resolve(unframe(frame));
    },
    origin: EXTENSION_ORIGIN,
    config,
    deps: nodePatchDeps,
    roots: [home, workspace],
    diagnose: () => undefined,
  });
  const api: ExtensionApi = {
    sendNativeMessage: (_host, message) => {
      const reply = new Promise<unknown>((resolve) => {
        pending.push(resolve);
      });
      pipe.push(frameOf(message));
      return reply;
    },
    executeScript: () =>
      scriptResult === undefined
        ? Promise.reject(new Error("no page"))
        : Promise.resolve(scriptResult),
    containsPermissions: () => Promise.resolve(true),
    requestPermissions: () => Promise.resolve(false),
    storageGet: () => Promise.resolve({}),
    storageSet: () => Promise.resolve(),
    queryActiveTab: () => Promise.resolve([]),
    sendRuntimeMessage: () => Promise.resolve(undefined),
    onRuntimeMessage: () => undefined,
  };
  void serving;
  return { api, workspace: realWs };
};

describe("host round trip through the real serveHost", () => {
  it("should answer hello with ok", async () => {
    const { api } = await boot();
    expect(await helloHost(api)).toEqual({ ok: true });
  });

  it("should list the configured workspaces and dirs", async () => {
    const { api } = await boot();
    const targets = await listTargets(api);
    expect(targets).toMatchObject({
      ok: true,
      workspaces: [{ id: "w1", label: "主库", dirs: [] }],
    });
  });

  it("should land the capture as real files on disk", async () => {
    const { api, workspace } = await boot({
      html: `<html><body><p>正文</p><img data-hr-canvas="c0" alt=""></body></html>`,
      title: "标题",
      url: "https://example.com/page",
      canvases: {
        c0: "data:image/png;base64," + Buffer.from(PNG).toString("base64"),
      },
    });
    const reply = await capturePage(
      api,
      { fetch: () => Promise.reject(new Error("no fetch in this test")) },
      { tabId: 1, workspace: "w1", dir: "docs/web", title: "标题" },
    );
    expect(reply).toMatchObject({ ok: true });
    const path = (reply as { path?: string }).path ?? "";
    expect(path.endsWith("/index.html")).toBe(true);
    expect(path.startsWith("docs/web/")).toBe(true);
    const indexAbs = join(workspace, path);
    expect(existsSync(indexAbs)).toBe(true);
    const html = (await import("node:fs")).readFileSync(indexAbs, "utf8");
    expect(html).toMatch(/<img[^>]*src="assets\/[0-9a-f]{16}\.png"/u);
    expect(html).not.toContain("data-hr-canvas");
    const assetNames = await readdir(join(dirname(indexAbs), "assets"));
    expect(assetNames.length).toBe(1);
  });

  it("should surface the host's own error replies verbatim", async () => {
    const { api } = await boot({
      html: "<p>x</p>",
      title: "",
      url: "https://x/",
      canvases: {},
    });
    const reply = await capturePage(
      api,
      { fetch: () => Promise.reject(new Error("no fetch in this test")) },
      { tabId: 1, workspace: "unknown-ws", dir: "", title: "" },
    );
    expect(reply).toMatchObject({ ok: false });
  });
});
