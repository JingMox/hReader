// The popup state machine driven end-to-end on a fake ExtensionApi and the
// REAL popup.html rendered into happy-dom: every state in the brief — host
// missing, protocol mismatch, empty/target lists, remembered targets, greyed
// non-selectable dirs, title prefill, save outcomes and persistence.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";

import type { ExtensionApi } from "../src/api.ts";
import { popupMain, type PopupDocument } from "../src/runtime.ts";

const POPUP_HTML = readFileSync(fileURLToPath(new URL("../popup.html", import.meta.url)), "utf8");

const docOf = () => {
  const win = new Window({ url: "chrome-extension://x/popup.html" });
  win.document.write(POPUP_HTML);
  return { win, doc: win.document as unknown as PopupDocument };
};

const el = (doc: PopupDocument, id: string) => {
  const found = doc.getElementById(id);
  if (found === null) throw new Error(`missing #${id}`);
  return found;
};

interface Scripted {
  readonly hello?: unknown;
  readonly targets?: unknown;
  readonly capture?: unknown;
  readonly captureReject?: unknown;
  readonly stored?: Record<string, unknown>;
  readonly tabs?: { id?: number; title?: string }[];
  readonly grants?: boolean;
}

const apiOf = (scripted: Scripted) => {
  const calls = {
    native: [] as unknown[],
    runtime: [] as unknown[],
    stored: [] as Record<string, unknown>[],
    permissions: 0,
  };
  const api: ExtensionApi = {
    sendNativeMessage: (_host, message) => {
      calls.native.push(message);
      const type = (message as { type?: string }).type;
      const reply = type === "hello" ? scripted.hello : scripted.targets;
      if (reply instanceof Error) return Promise.reject(reply);
      return Promise.resolve(reply);
    },
    executeScript: () => Promise.resolve(undefined),
    containsPermissions: () => Promise.resolve(scripted.grants ?? false),
    requestPermissions: () => {
      calls.permissions += 1;
      return Promise.resolve(scripted.grants ?? false);
    },
    storageGet: () => Promise.resolve(scripted.stored ?? {}),
    storageSet: (items) => {
      calls.stored.push(items);
      return Promise.resolve();
    },
    queryActiveTab: () => Promise.resolve(scripted.tabs ?? []),
    sendRuntimeMessage: (message) => {
      calls.runtime.push(message);
      if ("captureReject" in scripted) {
        const reason = scripted.captureReject as Error;
        return Promise.reject(reason);
      }
      const reply = scripted.capture;
      if (reply instanceof Error) return Promise.reject(reply);
      return Promise.resolve(reply);
    },
    onRuntimeMessage: () => undefined,
  };
  return { api, calls };
};

const WORKSPACES = [
  {
    id: "w1",
    label: "主库",
    dirs: [
      { name: "web", path: "web", children: [{ name: "deep", path: "web/deep" }] },
      { name: "locked", path: "locked", selectable: false, children: [] },
    ],
  },
  { id: "w2", label: "副库", dirs: [] },
];

const healthy = {
  hello: { ok: true, protocol: 1 },
  targets: { ok: true, workspaces: WORKSPACES },
};

const statusText = (doc: PopupDocument) => el(doc, "status").textContent;

describe("popupMain · boot states", () => {
  it("should show the host-missing state with the install command", async () => {
    const { doc } = docOf();
    const { api } = apiOf({ hello: new Error("Specified native messaging host not found.") });
    await popupMain(api, doc).ready;
    expect(statusText(doc)).toBe("未检测到 hReader 本机组件");
    expect(el(doc, "form").hidden).toBe(true);
    const hint = el(doc, "install-hint");
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toContain("hr install-browser-host --workspace");
    expect(hint.textContent).toContain("重新加载扩展");
  });

  it("should show the mismatch state on a foreign protocol", async () => {
    const { doc } = docOf();
    const { api } = apiOf({ hello: { ok: true, protocol: 2 } });
    await popupMain(api, doc).ready;
    expect(statusText(doc)).toContain("版本不兼容");
  });

  it("should surface a host error code from hello", async () => {
    const { doc } = docOf();
    const { api } = apiOf({ hello: { ok: false, code: "not_configured", message: "cfg gone" } });
    await popupMain(api, doc).ready;
    expect(statusText(doc)).toContain("目标工作区未登记");
  });

  it("should surface a transport failure from listTargets", async () => {
    const { doc } = docOf();
    const { api } = apiOf({ ...healthy, targets: new Error("port closed") });
    await popupMain(api, doc).ready;
    expect(statusText(doc)).toContain("通信失败");
  });

  it("should tell the user when no workspace is registered", async () => {
    const { doc } = docOf();
    const { api } = apiOf({ ...healthy, targets: { ok: true, workspaces: [] } });
    await popupMain(api, doc).ready;
    expect(statusText(doc)).toContain("未登记任何工作区");
  });
});

describe("popupMain · target picker", () => {
  const optionTexts = (doc: PopupDocument) => {
    const select = el(doc, "dir") as unknown as { options: { text: string; disabled: boolean }[] };
    return [...select.options].map((o) => ({ text: o.text, disabled: o.disabled }));
  };

  it("should fill workspaces, flatten dirs with indent, grey non-selectable ones and prefill title", async () => {
    const { doc } = docOf();
    const { api } = apiOf({ ...healthy, tabs: [{ id: 1, title: "页面标题" }] });
    await popupMain(api, doc).ready;
    expect(el(doc, "form").hidden).toBe(false);
    const ws = el(doc, "workspace") as unknown as {
      options: { value: string; text: string }[];
      value: string;
    };
    expect([...ws.options].map((o) => o.text)).toEqual(["主库", "副库"]);
    expect(ws.value).toBe("w1");
    const dirs = optionTexts(doc);
    expect(dirs.map((d) => d.text)).toEqual(["根目录", "web", "　deep", "locked"]);
    expect(dirs.map((d) => d.disabled)).toEqual([false, false, false, true]);
    expect(el(doc, "title").value).toBe("页面标题");
  });

  it("should restore a remembered target when it still exists", async () => {
    const { doc } = docOf();
    const { api } = apiOf({
      ...healthy,
      stored: { "hreader.lastTarget": { workspaceId: "w1", dir: "web/deep" } },
    });
    await popupMain(api, doc).ready;
    expect(el(doc, "workspace").value).toBe("w1");
    expect(el(doc, "dir").value).toBe("web/deep");
  });

  it("should fall back to the first workspace when the remembered one is gone", async () => {
    const { doc } = docOf();
    const { api } = apiOf({
      ...healthy,
      stored: { "hreader.lastTarget": { workspaceId: "w9", dir: "web" } },
    });
    await popupMain(api, doc).ready;
    expect(el(doc, "workspace").value).toBe("w1");
    expect(el(doc, "dir").value).toBe("");
  });

  it("should fall back to root when the remembered dir is gone or unselectable", async () => {
    const { doc } = docOf();
    const { api } = apiOf({
      ...healthy,
      stored: { "hreader.lastTarget": { workspaceId: "w1", dir: "locked" } },
    });
    await popupMain(api, doc).ready;
    expect(el(doc, "dir").value).toBe("");
  });

  it("should ignore a malformed stored target", async () => {
    const { doc } = docOf();
    const { api } = apiOf({ ...healthy, stored: { "hreader.lastTarget": "junk" } });
    await popupMain(api, doc).ready;
    expect(el(doc, "workspace").value).toBe("w1");
    expect(el(doc, "dir").value).toBe("");
  });

  it("should rebuild the dir list on workspace change", async () => {
    const { doc, win } = docOf();
    const { api } = apiOf({ ...healthy });
    await popupMain(api, doc).ready;
    const ws = el(doc, "workspace");
    ws.value = "w2";
    (ws as unknown as { dispatchEvent(e: unknown): void }).dispatchEvent(new win.Event("change"));
    const dirs = optionTexts(doc);
    expect(dirs.map((d) => d.text)).toEqual(["根目录"]);
    expect(el(doc, "dir").value).toBe("");
  });
});

describe("popupMain · save flow", () => {
  const boot = async (scripted: Scripted) => {
    const { doc, win } = docOf();
    const { api, calls } = apiOf(scripted);
    const handle = popupMain(api, doc);
    await handle.ready;
    return { doc, win, calls, handle };
  };

  it("should save through the runtime message and show the landed path", async () => {
    const { doc, calls, handle } = await boot({
      ...healthy,
      tabs: [{ id: 5, title: "t" }],
      capture: { ok: true, path: "web/t/index.html" },
    });
    el(doc, "workspace").value = "w1";
    el(doc, "dir").value = "web";
    el(doc, "title").value = "标题";
    await handle.save();
    expect(calls.permissions).toBe(1);
    expect(calls.runtime[0]).toEqual({
      type: "capture-tab",
      tabId: 5,
      workspace: "w1",
      dir: "web",
      title: "标题",
    });
    const result = el(doc, "result");
    expect(result.hidden).toBe(false);
    expect(result.textContent).toBe("已保存到 web/t/index.html");
    expect(calls.stored[0]).toEqual({ "hreader.lastTarget": { workspaceId: "w1", dir: "web" } });
  });

  it("should report the skipped-asset count on success", async () => {
    const { doc, handle } = await boot({
      ...healthy,
      tabs: [{ id: 5 }],
      capture: { ok: true, path: "t/index.html", skipped: 2 },
    });
    await handle.save();
    expect(el(doc, "result").textContent).toBe("已保存到 t/index.html（跳过 2 个资源）");
  });

  it("should omit the workspace field when the picker is empty", async () => {
    const { doc, calls, handle } = await boot({
      ...healthy,
      tabs: [{ id: 5 }],
      capture: { ok: true, path: "x" },
    });
    el(doc, "workspace").value = "";
    await handle.save();
    expect("workspace" in (calls.runtime[0] as object)).toBe(false);
  });

  it.each([
    ["too_large", "超出保存上限"],
    ["not_configured", "目标工作区未登记"],
    ["unknown_origin", "不信任当前扩展来源"],
    ["forbidden_content", "内容被宿主拒绝"],
    ["host_missing", "未检测到 hReader 本机组件"],
    ["protocol_mismatch", "版本不兼容"],
    ["surprise", "保存失败（surprise）"],
  ])("should show copy for the %s reply", async (code, text) => {
    const { doc, handle } = await boot({
      ...healthy,
      tabs: [{ id: 5 }],
      capture: { ok: false, code, message: "m" },
    });
    await handle.save();
    expect(el(doc, "status").textContent).toContain(text);
    expect(el(doc, "result").hidden).toBe(true);
  });

  it("should show the unscriptable message when there is no active tab", async () => {
    const { doc, handle } = await boot({ ...healthy, tabs: [] });
    await handle.save();
    expect(statusText(doc)).toBe("这个页面不能保存");
  });

  it("should show a communication failure when the runtime message rejects", async () => {
    const { doc, handle } = await boot({
      ...healthy,
      tabs: [{ id: 5 }],
      capture: new Error("message channel closed"),
    });
    await handle.save();
    expect(statusText(doc)).toContain("通信失败");
  });

  it("should show a failure for a malformed runtime reply", async () => {
    const { doc, handle } = await boot({
      ...healthy,
      tabs: [{ id: 5 }],
      capture: "nonsense",
    });
    await handle.save();
    expect(statusText(doc)).toContain("通信失败");
  });

  it("should show a failure when the reply's ok flag is not a boolean", async () => {
    const { doc, handle } = await boot({
      ...healthy,
      tabs: [{ id: 5 }],
      capture: { ok: "yes" },
    });
    await handle.save();
    expect(statusText(doc)).toContain("通信失败");
  });

  it("should stringify a non-Error runtime rejection", async () => {
    const { doc, handle } = await boot({
      ...healthy,
      tabs: [{ id: 5 }],
      captureReject: "channel gone",
    });
    await handle.save();
    expect(statusText(doc)).toContain("channel gone");
  });

  it("should leave the title empty when the active tab reports none", async () => {
    const { doc } = await boot({
      ...healthy,
      tabs: [{ id: 5 }],
    });
    expect(el(doc, "title").value).toBe("");
  });

  it("should resolve a flush with no save in flight", async () => {
    const { handle } = await boot({
      ...healthy,
      tabs: [{ id: 5 }],
    });
    await handle.flush();
    await handle.flush();
  });

  it("should restore a remembered dir that lives in a child", async () => {
    const { doc } = await boot({
      ...healthy,
      stored: { "hreader.lastTarget": { workspaceId: "w1", dir: "web/deep" } },
    });
    expect(el(doc, "dir").value).toBe("web/deep");
  });

  it("should drop a remembered dir that is not selectable", async () => {
    const { doc } = await boot({
      ...healthy,
      stored: { "hreader.lastTarget": { workspaceId: "w1", dir: "locked" } },
    });
    expect(el(doc, "dir").value).toBe("");
  });

  it("should ignore a stored target missing its workspace id", async () => {
    const { doc } = await boot({
      ...healthy,
      stored: { "hreader.lastTarget": { dir: "web" } },
    });
    expect(el(doc, "workspace").value).toBe("w1");
    expect(el(doc, "dir").value).toBe("");
  });

  it("should keep a remembered workspace when its stored dir is absent", async () => {
    const { doc } = await boot({
      ...healthy,
      stored: { "hreader.lastTarget": { workspaceId: "w2" } },
    });
    expect(el(doc, "workspace").value).toBe("w2");
    expect(el(doc, "dir").value).toBe("");
  });

  it("should drop a remembered dir that no longer exists", async () => {
    const { doc } = await boot({
      ...healthy,
      stored: { "hreader.lastTarget": { workspaceId: "w1", dir: "gone" } },
    });
    expect(el(doc, "dir").value).toBe("");
  });

  it("should route the form submit through save()", async () => {
    const { doc, win, calls, handle } = await boot({
      ...healthy,
      tabs: [{ id: 5 }],
      capture: { ok: true, path: "t/index.html" },
    });
    const form = el(doc, "form") as unknown as { dispatchEvent(e: unknown): void };
    form.dispatchEvent(new win.Event("submit", { cancelable: true }));
    await handle.flush();
    expect(calls.runtime.length).toBe(1);
    expect(el(doc, "result").hidden).toBe(false);
  });
});
