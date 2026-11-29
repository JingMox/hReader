// The entry files' wiring paths: importing background.ts/popup.ts under a
// stubbed chrome global must attach the listener, expose the worker capture
// hook, and boot the popup — while importing with no chrome in scope must do
// nothing.

import { Window } from "happy-dom";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ChromeLike } from "../src/api.ts";

const POPUP_HTML = readFileSync(fileURLToPath(new URL("../popup.html", import.meta.url)), "utf8");

const chromeStub = (nativeReply: unknown): ChromeLike => ({
  runtime: {
    sendNativeMessage: () => Promise.resolve(nativeReply),
    sendMessage: () => Promise.resolve(undefined),
    onMessage: { addListener: () => undefined },
  },
  scripting: { executeScript: () => Promise.resolve([]) },
  permissions: {
    request: () => Promise.resolve(false),
    contains: () => Promise.resolve(false),
  },
  storage: { local: { get: () => Promise.resolve({}), set: () => Promise.resolve() } },
  tabs: { query: () => Promise.resolve([]) },
});

describe("entry modules", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
    Reflect.deleteProperty(globalThis, "__hreaderCapture");
  });

  it("should expose the capture hook and attach the listener on import", async () => {
    vi.stubGlobal("chrome", chromeStub({ ok: true }));
    let attached = false;
    const chrome = chromeStub({ ok: true });
    chrome.runtime.onMessage.addListener = () => {
      attached = true;
    };
    vi.stubGlobal("chrome", chrome);
    await import("../src/background.ts");
    expect(attached).toBe(true);
    expect(typeof (globalThis as { __hreaderCapture?: unknown }).__hreaderCapture).toBe("function");
  });

  it("should stay inert without a chrome global", async () => {
    await import("../src/background.ts");
    expect((globalThis as { __hreaderCapture?: unknown }).__hreaderCapture).toBeUndefined();
  });

  it("should boot the popup against the stubbed document", async () => {
    vi.stubGlobal("chrome", chromeStub({ ok: false, code: "not_configured" }));
    const win = new Window({ url: "chrome-extension://x/popup.html" });
    win.document.write(POPUP_HTML);
    vi.stubGlobal("document", win.document);
    const mod = await import("../src/popup.ts");
    await mod.popupHandle?.ready;
    const status = win.document.getElementById("status");
    expect(status?.textContent).toContain("目标工作区未登记");
  });
});
