// The service-worker seam: chromeApiOf adapts the real chrome.* surface into
// ExtensionApi, wireBackground routes capture-tab messages through the real
// pipeline (real fetch + real crypto.subtle), and the entry guards on the
// chrome global existing.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, describe, expect, it } from "vitest";

import type { ChromeLike } from "../src/api.ts";
import { chromeApiOf } from "../src/api.ts";
import { wireBackground } from "../src/background.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

type Listener = (
  message: unknown,
  sender: unknown,
  sendResponse: (reply: unknown) => void,
) => unknown;

const chromeOf = (over: {
  readonly nativeReply?: unknown;
  readonly nativeError?: Error;
  readonly scriptResult?: unknown;
  readonly scriptError?: Error;
  readonly tabs?: { id?: number; title?: string }[];
  readonly contains?: boolean;
  readonly storage?: Record<string, unknown>;
}) => {
  const calls = {
    native: [] as { host: string; message: unknown }[],
    injections: [] as { tabId: number; files: readonly string[]; world?: string }[],
    runtime: [] as unknown[],
    stored: [] as Record<string, unknown>[],
    queried: [] as unknown[],
  };
  const listeners: Listener[] = [];
  const chrome: ChromeLike = {
    runtime: {
      sendNativeMessage: (host, message) => {
        calls.native.push({ host, message });
        if (over.nativeError !== undefined) return Promise.reject(over.nativeError);
        return Promise.resolve(over.nativeReply);
      },
      sendMessage: (message) => {
        calls.runtime.push(message);
        return Promise.resolve(undefined);
      },
      onMessage: {
        addListener: (cb) => {
          listeners.push(cb);
        },
      },
    },
    scripting: {
      executeScript: (injection) => {
        calls.injections.push({
          tabId: injection.target.tabId,
          files: injection.files,
          ...(injection.world === undefined ? {} : { world: injection.world }),
        });
        if (over.scriptError !== undefined) return Promise.reject(over.scriptError);
        return Promise.resolve([{ result: over.scriptResult }]);
      },
    },
    permissions: {
      request: () => Promise.resolve(false),
      contains: () => Promise.resolve(over.contains ?? false),
    },
    storage: {
      local: {
        get: () => Promise.resolve(over.storage ?? {}),
        set: (items) => {
          calls.stored.push(items);
          return Promise.resolve();
        },
      },
    },
    tabs: {
      query: (query) => {
        calls.queried.push(query);
        return Promise.resolve(over.tabs ?? []);
      },
    },
  };
  return { chrome, calls, listeners };
};

const sendResponseOf = () => {
  let resolve: ((reply: unknown) => void) | undefined;
  const replied = new Promise<unknown>((r) => {
    resolve = r;
  });
  return { replied, sendResponse: (reply: unknown) => resolve?.(reply) };
};

const PAGE = (port: number) => `http://127.0.0.1:${String(port)}/page.html`;

describe("chromeApiOf", () => {
  it("should map each chrome surface onto the ExtensionApi", async () => {
    const { chrome, calls } = chromeOf({
      nativeReply: { ok: true },
      scriptResult: { made: "result" },
      tabs: [{ id: 3, title: "t" }],
      contains: true,
    });
    const api = chromeApiOf(chrome);
    expect(await api.sendNativeMessage("h", { a: 1 })).toEqual({ ok: true });
    expect(await api.executeScript(9, "serialize.js")).toEqual({ made: "result" });
    expect(await api.containsPermissions({ origins: ["<all_urls>"] })).toBe(true);
    expect(await api.requestPermissions({ origins: ["<all_urls>"] })).toBe(false);
    expect(await api.storageGet("k")).toEqual({});
    await api.storageSet({ k: 1 });
    expect(await api.queryActiveTab()).toEqual([{ id: 3, title: "t" }]);
    await api.sendRuntimeMessage({ x: 1 });
    api.onRuntimeMessage(() => Promise.resolve("r"));
    expect(calls.native[0]).toEqual({ host: "h", message: { a: 1 } });
    expect(calls.injections[0]).toEqual({ tabId: 9, files: ["serialize.js"], world: "ISOLATED" });
    expect(calls.stored[0]).toEqual({ k: 1 });
    expect(calls.runtime[0]).toEqual({ x: 1 });
    expect(calls.queried[0]).toEqual({ active: true, currentWindow: true });
  });

  it("should return the completion value of the injected file", async () => {
    const { chrome } = chromeOf({ scriptResult: "completion" });
    const api = chromeApiOf(chrome);
    expect(await api.executeScript(1, "serialize.js")).toBe("completion");
  });
});

describe("wireBackground", () => {
  let server: Server | undefined;
  let port = 0;

  const up = async () => {
    if (server !== undefined) return;
    server = createServer((_req, res) => {
      res.setHeader("content-type", "image/png");
      res.end(PNG);
    });
    const bound = server;
    await new Promise<void>((resolve) => {
      bound.listen(0, "127.0.0.1", resolve);
    });
    port = (bound.address() as AddressInfo).port;
  };

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server?.close(() => {
        resolve();
      });
    });
  });

  it("should answer capture-tab messages through the real pipeline", async () => {
    await up();
    const { chrome, calls, listeners } = chromeOf({
      nativeReply: { ok: true, path: "web/p/index.html" },
      contains: true,
      scriptResult: {
        html: `<img src="http://127.0.0.1:${String(port)}/i.png">`,
        title: "T",
        url: PAGE(port),
        canvases: {},
      },
    });
    wireBackground(chrome);
    expect(listeners.length).toBe(1);
    const { replied, sendResponse } = sendResponseOf();
    const keepAlive = listeners[0]?.(
      { type: "capture-tab", tabId: 4, workspace: "w1", dir: "web", title: "T" },
      {},
      sendResponse,
    );
    expect(keepAlive).toBe(true);
    const reply = (await replied) as { ok: boolean; path?: string; skipped?: number };
    expect(reply).toEqual({ ok: true, path: "web/p/index.html", skipped: 0 });
    const message = calls.native[0]?.message as { html: string; assets: { path: string }[] };
    expect(message.html).toMatch(/src="assets\/[0-9a-f]{16}\.png"/u);
    expect(message.assets.length).toBe(1);
  });

  it("should reject unknown runtime messages", async () => {
    const { chrome, listeners } = chromeOf({});
    wireBackground(chrome);
    const { replied, sendResponse } = sendResponseOf();
    listeners[0]?.({ type: "mystery" }, {}, sendResponse);
    expect(await replied).toMatchObject({ ok: false, code: "unknown_type" });
  });

  it("should surface an executeScript rejection as unscriptable", async () => {
    const { chrome, listeners } = chromeOf({
      scriptError: new Error("Cannot access a chrome:// URL"),
    });
    wireBackground(chrome);
    const { replied, sendResponse } = sendResponseOf();
    listeners[0]?.({ type: "capture-tab", tabId: 1, dir: "", title: "" }, {}, sendResponse);
    expect(await replied).toMatchObject({ ok: false, code: "unscriptable" });
  });

  it("should expose the capture entry for direct calls", async () => {
    const { chrome } = chromeOf({ scriptError: new Error("no page") });
    const capture = wireBackground(chrome);
    const r = await capture({ tabId: 1, dir: "", title: "" });
    expect(r).toMatchObject({ ok: false, code: "unscriptable" });
  });
});
