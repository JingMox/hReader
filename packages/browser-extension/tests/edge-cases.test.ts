// Edge coverage for the boundaries the main suites exercise only implicitly:
// exact reply shapes, exact option values, cap boundaries, tokenizer edges and
// the entry guards run with one global absent at a time.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ChromeLike } from "../src/api.ts";
import { decodeDataUrl, processResources, toBase64, type PipelineDeps } from "../src/assets.ts";
import { tokenizeCssUrls } from "../src/css.ts";
import { isDomElement, propOf, type DomDocument } from "../src/dom.ts";
import { checkCaptureSize, type CaptureMessage } from "../src/gate.ts";
import {
  capturePage,
  copyForCode,
  helloHost,
  HOST_NAME,
  isCaptureRequest,
  listTargets,
  popupMain,
  type PopupDocument,
} from "../src/runtime.ts";
import type { ExtensionApi } from "../src/api.ts";
import { serializePage } from "../src/serialize.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PAGE = "https://a.example/dir/page.html";

const docOf = (html: string, url = PAGE): DomDocument => {
  const win = new Window({ url });
  win.document.write(html);
  return win.document as unknown as DomDocument;
};

const apiOf = (over: Partial<ExtensionApi> = {}): ExtensionApi => ({
  sendNativeMessage: () => Promise.reject(new Error("unimplemented sendNativeMessage")),
  executeScript: () => Promise.reject(new Error("unimplemented executeScript")),
  containsPermissions: () => Promise.resolve(false),
  requestPermissions: () => Promise.resolve(false),
  storageGet: () => Promise.resolve({}),
  storageSet: () => Promise.resolve(),
  queryActiveTab: () => Promise.resolve([]),
  sendRuntimeMessage: () => Promise.reject(new Error("unimplemented sendRuntimeMessage")),
  onRuntimeMessage: () => undefined,
  ...over,
});

describe("entry guards with one global missing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
    Reflect.deleteProperty(globalThis, "__hreaderCapture");
  });

  it("should not boot the popup when document exists but chrome is absent", async () => {
    vi.stubGlobal("document", { getElementById: () => null });
    const mod = await import("../src/popup.ts");
    expect(mod.popupHandle).toBeUndefined();
  });

  it("should not boot the popup when chrome exists but document is absent", async () => {
    const chrome: ChromeLike = {
      runtime: {
        sendNativeMessage: () => Promise.resolve({}),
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
    };
    vi.stubGlobal("chrome", chrome);
    const mod = await import("../src/popup.ts");
    expect(mod.popupHandle).toBeUndefined();
  });
});

describe("dom helpers", () => {
  it("should distinguish elements from text nodes", () => {
    const doc = docOf("<p>x</p>");
    expect(isDomElement(doc.documentElement)).toBe(true);
    expect(isDomElement(doc.createTextNode("t"))).toBe(false);
  });

  it("should read live properties through propOf", () => {
    const doc = docOf("<p>x</p>");
    expect(propOf(doc.documentElement, "tagName")).toBe("HTML");
    expect(propOf(doc.documentElement, "missing")).toBeUndefined();
  });
});

describe("checkCaptureSize boundaries", () => {
  const message: CaptureMessage = {
    type: "capture",
    dir: "",
    title: "t",
    sourceUrl: PAGE,
    html: "x",
    assets: [],
  };

  it("should allow exactly the configured asset count", () => {
    const assets = [
      { path: "a", mime: "image/png", bytes: PNG },
      { path: "b", mime: "image/png", bytes: PNG },
      { path: "c", mime: "image/png", bytes: PNG },
    ];
    expect(checkCaptureSize(message, "x", assets, { assets: 3 }).ok).toBe(true);
    expect(checkCaptureSize(message, "x", assets, { assets: 2 }).ok).toBe(false);
  });
});

describe("chromeApiOf result unwrap", () => {
  it("should yield undefined when executeScript returns no frames", async () => {
    const { chromeApiOf } = await import("../src/api.ts");
    const chrome: ChromeLike = {
      runtime: {
        sendNativeMessage: () => Promise.resolve({}),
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
    };
    await expect(chromeApiOf(chrome).executeScript(3, "serialize.js")).resolves.toBeUndefined();
  });
});

describe("host reply shape edges", () => {
  it("should report the exact failure for a transport rejection", async () => {
    const api = apiOf({ sendNativeMessage: () => Promise.reject(new Error("boom")) });
    expect(await helloHost(api)).toEqual({ ok: false, code: "host_failed", message: "boom" });
    expect(await listTargets(api)).toEqual({ ok: false, code: "host_failed", message: "boom" });
  });

  it("should default a non-string reply message to empty", async () => {
    const api = apiOf({ sendNativeMessage: () => Promise.resolve({ ok: false, message: 42 }) });
    expect(await helloHost(api)).toEqual({ ok: false, code: "host_failed", message: "" });
    expect(await listTargets(api)).toEqual({ ok: false, code: "host_failed", message: "" });
  });

  it("should pass a string code and message through verbatim", async () => {
    const api = apiOf({
      sendNativeMessage: () => Promise.resolve({ ok: false, code: "x", message: "m" }),
    });
    expect(await helloHost(api)).toEqual({ ok: false, code: "x", message: "m" });
  });

  it("should report the exact mismatch failure on a foreign protocol", async () => {
    const api = apiOf({
      sendNativeMessage: () => Promise.resolve({ ok: true, protocol: 2 }),
    });
    expect(await helloHost(api)).toEqual({
      ok: false,
      code: "protocol_mismatch",
      message: "unexpected protocol reply",
    });
  });

  it("should refuse a non-boolean ok flag as malformed", async () => {
    const api = apiOf({ sendNativeMessage: () => Promise.resolve({ ok: "yes" }) });
    expect(await listTargets(api)).toEqual({
      ok: false,
      code: "host_failed",
      message: "malformed listTargets reply",
    });
  });

  it("should send to the real host name", async () => {
    const seen: string[] = [];
    const api = apiOf({
      sendNativeMessage: (host) => {
        seen.push(host);
        return Promise.resolve({ ok: true, protocol: 1 });
      },
    });
    await helloHost(api);
    expect(seen).toEqual(["app.hreader.capture"]);
    expect(HOST_NAME).toBe("app.hreader.capture");
  });
});

describe("isCaptureRequest guards", () => {
  const base = { type: "capture-tab", tabId: 1, dir: "d", title: "t" };

  it.each([
    [{ ...base }, true],
    [{ ...base, workspace: "w" }, true],
    [{ ...base, workspace: 7 }, false],
    [{ ...base, tabId: "1" }, false],
    [{ ...base, dir: 4 }, false],
    [{ ...base, title: null }, false],
    [{ ...base, type: "capture" }, false],
    [null, false],
    [[], false],
    ["capture-tab", false],
  ])("should return %s for %j", (message, expected) => {
    expect(isCaptureRequest(message)).toBe(expected);
  });
});

describe("copyForCode", () => {
  it.each([
    ["host_missing", "未检测到 hReader 本机组件"],
    ["host_failed", "与 hReader 本机组件通信失败"],
    ["protocol_mismatch", "hReader 本机组件版本不兼容，请升级后重试"],
    ["unscriptable", "这个页面不能保存"],
    ["too_large", "页面或资源超出保存上限"],
    ["not_configured", "目标工作区未登记，请先运行 hr install-browser-host --workspace <目录>"],
    ["invalid_input", "保存参数不合法"],
    ["invalid_payload", "保存参数不合法"],
    ["unknown_origin", "本机组件不信任当前扩展来源"],
    ["forbidden_content", "页面内容被宿主拒绝保存"],
    ["other", "保存失败（other）"],
  ])("should render %s as %s", (code, text) => {
    expect(copyForCode(code)).toBe(text);
  });
});

describe("capturePage reply and request edges", () => {
  const page = { html: "<p>x</p>", title: "t", url: PAGE, canvases: [] };
  const input = { tabId: 1, dir: "", title: "t" };

  const apiFor = (scripted: {
    readonly capture?: unknown;
    readonly script?: unknown;
    readonly contains?: boolean;
  }) => {
    const seen = { permissions: [] as unknown[], host: [] as unknown[] };
    const api = apiOf({
      sendNativeMessage: (_h, m) => {
        seen.host.push(m);
        const type = (m as { type?: string }).type;
        if (type === "capture") return Promise.resolve(scripted.capture);
        return Promise.resolve({ ok: true, protocol: 1 });
      },
      executeScript: () => Promise.resolve("script" in scripted ? scripted.script : page),
      containsPermissions: (q) => {
        seen.permissions.push(q);
        return Promise.resolve(scripted.contains ?? false);
      },
    });
    return { api, seen };
  };

  it("should ask for <all_urls> verbatim", async () => {
    const { api, seen } = apiFor({ capture: { ok: true, path: "x" } });
    await capturePage(api, { fetch: () => Promise.reject(new Error("n")) }, input);
    expect(seen.permissions).toEqual([{ origins: ["<all_urls>"] }]);
  });

  it("should omit the workspace field when the input workspace is empty", async () => {
    const { api, seen } = apiFor({ capture: { ok: true, path: "x" } });
    await capturePage(
      api,
      { fetch: () => Promise.reject(new Error("n")) },
      {
        ...input,
        workspace: "",
      },
    );
    expect("workspace" in (seen.host[0] as object)).toBe(false);
  });

  it("should send the workspace when one is chosen", async () => {
    const { api, seen } = apiFor({ capture: { ok: true, path: "x" } });
    await capturePage(
      api,
      { fetch: () => Promise.reject(new Error("n")) },
      {
        ...input,
        workspace: "w1",
      },
    );
    expect((seen.host[0] as { workspace?: string }).workspace).toBe("w1");
  });

  it.each([
    [{ html: 1, url: PAGE, canvases: [] }],
    [{ html: "<p>x</p>", url: 9, canvases: [] }],
    [{ html: "<p>x</p>", url: PAGE, canvases: "no" }],
    [{ html: "<p>x</p>", url: PAGE, canvases: { c0: "data:,x" } }],
    [{ html: "<p>x</p>", url: PAGE, canvases: ["c0"] }],
    [{ html: "<p>x</p>", url: PAGE, canvases: [["c0"]] }],
    [{ html: "<p>x</p>", url: PAGE, canvases: [["c0", "data:,x", "extra"]] }],
    [{ html: "<p>x</p>", url: PAGE, canvases: [[9, "data:,x"]] }],
    [{ html: "<p>x</p>", url: PAGE, canvases: [["c0", 9]] }],
    [[]],
    [null],
  ])("should report unscriptable for a malformed serialize result: %j", async (script) => {
    const { api } = apiFor({ script, capture: { ok: true } });
    expect(await capturePage(api, { fetch: () => Promise.reject(new Error("n")) }, input)).toEqual({
      ok: false,
      code: "unscriptable",
      message: "this page cannot be saved",
    });
  });

  it("should default a non-string capture error message to empty", async () => {
    const { api } = apiFor({ capture: { ok: false, code: "x", message: 9 } });
    expect(await capturePage(api, { fetch: () => Promise.reject(new Error("n")) }, input)).toEqual({
      ok: false,
      code: "x",
      message: "",
    });
  });

  it("should report a malformed capture reply exactly", async () => {
    const { api } = apiFor({ capture: { ok: "y" } });
    expect(await capturePage(api, { fetch: () => Promise.reject(new Error("n")) }, input)).toEqual({
      ok: false,
      code: "host_failed",
      message: "malformed capture reply",
    });
  });
});

const POPUP_HTML = readFileSync(fileURLToPath(new URL("../popup.html", import.meta.url)), "utf8");

const popupDocOf = () => {
  const win = new Window({ url: "chrome-extension://x/popup.html" });
  win.document.write(POPUP_HTML);
  return { win, doc: win.document as unknown as PopupDocument };
};

const popupEl = (doc: PopupDocument, id: string) => {
  const found = doc.getElementById(id);
  if (found === null) throw new Error(`missing #${id}`);
  return found;
};

const HEALTHY = {
  hello: { ok: true, protocol: 1 },
  targets: {
    ok: true,
    workspaces: [{ id: "w1", label: "主库", dirs: [{ name: "web", path: "web" }] }],
  },
};

const scriptedApi = (scripted: {
  readonly hello?: unknown;
  readonly targets?: unknown;
  readonly capture?: unknown;
  readonly stored?: Record<string, unknown>;
  readonly tabs?: { id?: number; title?: string }[];
}) => {
  const calls = {
    permissions: [] as unknown[],
    storageKeys: [] as string[],
    runtime: [] as unknown[],
  };
  const api = apiOf({
    sendNativeMessage: (_h, m) => {
      const type = (m as { type?: string }).type;
      return Promise.resolve(type === "hello" ? scripted.hello : scripted.targets);
    },
    requestPermissions: (q) => {
      calls.permissions.push(q);
      return Promise.resolve(false);
    },
    storageGet: (key) => {
      calls.storageKeys.push(key);
      return Promise.resolve(scripted.stored ?? {});
    },
    queryActiveTab: () => Promise.resolve(scripted.tabs ?? []),
    sendRuntimeMessage: (m) => {
      calls.runtime.push(m);
      return Promise.resolve(scripted.capture);
    },
  });
  return { api, calls };
};

describe("popupMain state edges", () => {
  it("should hide the status line once the form is shown", async () => {
    const { doc } = popupDocOf();
    const { api } = scriptedApi({ ...HEALTHY, tabs: [{ id: 1, title: "t" }] });
    await popupMain(api, doc).ready;
    expect(popupEl(doc, "status").hidden).toBe(true);
    expect(popupEl(doc, "form").hidden).toBe(false);
  });

  it("should read the remembered target under the real storage key", async () => {
    const { doc } = popupDocOf();
    const { api, calls } = scriptedApi({ ...HEALTHY });
    await popupMain(api, doc).ready;
    expect(calls.storageKeys).toEqual(["hreader.lastTarget"]);
  });

  it("should keep the select empty when no workspace is registered", async () => {
    const { doc } = popupDocOf();
    const { api } = scriptedApi({ ...HEALTHY, targets: { ok: true, workspaces: [] } });
    await popupMain(api, doc).ready;
    expect(popupEl(doc, "workspace").value).toBe("");
  });

  it("should give the root dir option an empty value and the localized root label", async () => {
    const { doc } = popupDocOf();
    const { api } = scriptedApi({ ...HEALTHY });
    await popupMain(api, doc).ready;
    const dir = popupEl(doc, "dir") as unknown as { options: { value: string; text: string }[] };
    expect(dir.options[0]?.value).toBe("");
    expect(dir.options[0]?.text).toBe("根目录");
  });

  it("should show the bare host-missing copy even when the reply carries a message", async () => {
    const { doc } = popupDocOf();
    const { api } = scriptedApi({ hello: { ok: false, code: "host_missing", message: "extra" } });
    await popupMain(api, doc).ready;
    expect(popupEl(doc, "status").textContent).toBe("未检测到 hReader 本机组件");
    expect(popupEl(doc, "status").hidden).toBe(false);
  });

  it("should keep the install hint hidden for a non-host_missing hello failure", async () => {
    const { doc } = popupDocOf();
    const { api } = scriptedApi({ hello: { ok: false, code: "host_failed", message: "x" } });
    await popupMain(api, doc).ready;
    expect(popupEl(doc, "install-hint").hidden).toBe(true);
  });

  it("should suffix the copy with the reply message for ordinary failures", async () => {
    const { doc } = popupDocOf();
    const { api } = scriptedApi({ hello: { ok: false, code: "host_failed", message: "extra" } });
    await popupMain(api, doc).ready;
    expect(popupEl(doc, "status").textContent).toBe("与 hReader 本机组件通信失败：extra");
  });

  it("should request <all_urls> verbatim on save", async () => {
    const { doc } = popupDocOf();
    const { api, calls } = scriptedApi({
      ...HEALTHY,
      tabs: [{ id: 5 }],
      capture: { ok: true, path: "x" },
    });
    const handle = popupMain(api, doc);
    await handle.ready;
    await handle.save();
    expect(calls.permissions).toEqual([{ origins: ["<all_urls>"] }]);
  });

  it("should leave the saving text as the status while hiding it on success", async () => {
    const { doc } = popupDocOf();
    const { api } = scriptedApi({
      ...HEALTHY,
      tabs: [{ id: 5 }],
      capture: { ok: true, path: "x" },
    });
    const handle = popupMain(api, doc);
    await handle.ready;
    await handle.save();
    expect(popupEl(doc, "status").textContent).toBe("保存中…");
    expect(popupEl(doc, "status").hidden).toBe(true);
    expect(popupEl(doc, "form").hidden).toBe(true);
  });

  it("should render the landed path without a skip suffix when nothing was skipped", async () => {
    const { doc } = popupDocOf();
    const { api } = scriptedApi({
      ...HEALTHY,
      tabs: [{ id: 5 }],
      capture: { ok: true, path: "web/x/index.html", skipped: 0 },
    });
    const handle = popupMain(api, doc);
    await handle.ready;
    await handle.save();
    expect(popupEl(doc, "result").textContent).toBe("已保存到 web/x/index.html");
  });

  it("should report an empty runtime reply verbatim", async () => {
    const { doc } = popupDocOf();
    const { api } = scriptedApi({ ...HEALTHY, tabs: [{ id: 5 }], capture: null });
    const handle = popupMain(api, doc);
    await handle.ready;
    await handle.save();
    expect(popupEl(doc, "status").textContent).toBe("与 hReader 本机组件通信失败：empty reply");
  });

  it("should prevent the form's native submit", async () => {
    const { doc, win } = popupDocOf();
    const { api } = scriptedApi({
      ...HEALTHY,
      tabs: [{ id: 5 }],
      capture: { ok: true, path: "x" },
    });
    const handle = popupMain(api, doc);
    await handle.ready;
    const event = new win.Event("submit", { cancelable: true });
    (popupEl(doc, "form") as unknown as { dispatchEvent(e: unknown): void }).dispatchEvent(event);
    await handle.flush();
    expect(event.defaultPrevented).toBe(true);
  });
});

describe("serializePage attribute and tag edges", () => {
  it.each([
    ['<form action="/f"></form>', 'action="https://a.example/f"'],
    ['<button formaction="/bf"></button>', 'formaction="https://a.example/bf"'],
    ['<object data="/o"></object>', 'data="https://a.example/o"'],
    ['<body background="/bg"></body>', 'background="https://a.example/bg"'],
    ['<blockquote cite="/c"></blockquote>', 'cite="https://a.example/c"'],
    ['<img longdesc="/l">', 'longdesc="https://a.example/l"'],
    ['<a ping="/p">x</a>', 'ping="https://a.example/p"'],
    ['<head profile="/pr"><body>x</body></head>', 'profile="https://a.example/pr"'],
  ])("should absolutize %s", (inner, expected) => {
    const r = serializePage(docOf(`<html>${inner}</html>`));
    expect(r.html).toContain(expected);
  });

  it("should drop a base element explicitly", () => {
    const r = serializePage(
      docOf('<html><head><base href="https://b.example/"></head><body>x</body></html>'),
    );
    expect(r.html).not.toContain("<base");
    expect(r.url).toBe(PAGE);
  });

  it("should absolutize srcset candidates around stray commas and whitespace", () => {
    const r = serializePage(docOf('<img srcset=" , , a.png 1x , , b.png 2x, ,">'));
    const rebuilt = /srcset="([^"]*)"/u.exec(r.html)?.[1] ?? "";
    expect(rebuilt).toBe(
      " , , https://a.example/dir/a.png 1x , , https://a.example/dir/b.png 2x, ,",
    );
  });

  it("should leave an empty srcset untouched", () => {
    const r = serializePage(docOf('<img srcset="">'));
    expect(r.html).toContain('srcset=""');
  });

  it("should collapse a whitespace-padded javascript: scheme to #", () => {
    const r = serializePage(docOf('<a href="  javascript :x">y</a>'));
    expect(r.html).toContain('href="#"');
  });

  it("should drop a http-equiv meta regardless of case and padding", () => {
    const r = serializePage(docOf('<head><meta http-equiv=" Refresh " content="0"></head>'));
    expect(r.html).not.toContain("http-equiv");
  });

  it("should absolutize every link href whatever the rel", () => {
    const r = serializePage(
      docOf('<link rel="alternate" href="/a.css"><link rel="  stylesheet  " href="/s.css">'),
    );
    expect(r.html).toContain('href="https://a.example/a.css"');
    expect(r.html).toContain('href="https://a.example/s.css"');
  });

  it("should absolutize input srcs whatever the type", () => {
    const r = serializePage(
      docOf('<input type="IMAGE" src="/i.png"><input type="text" src="/t.png">'),
    );
    expect(r.html).toContain('src="https://a.example/i.png"');
    expect(r.html).toContain('src="https://a.example/t.png"');
  });

  it("should absolutize a source child of video like any other", () => {
    const r = serializePage(docOf('<video><source src="/v.mp4"></video>'));
    expect(r.html).toContain('src="https://a.example/v.mp4"');
  });

  it("should absolutize poster on a non-video element like any other", () => {
    const r = serializePage(docOf('<div poster="/p.png"></div>'));
    expect(r.html).toContain('poster="https://a.example/p.png"');
  });

  it("should clear checked and selected when the live props are false", () => {
    const win = new Window({ url: PAGE });
    win.document.write('<input id="i" checked><option id="o" selected>x</option>');
    const input = win.document.querySelector("#i") as unknown as { checked: boolean };
    const option = win.document.querySelector("#o") as unknown as { selected: boolean };
    input.checked = false;
    option.selected = false;
    const r = serializePage(win.document as unknown as DomDocument);
    expect(r.html).not.toContain("checked");
    expect(r.html).not.toContain("selected");
  });

  it("should count a canvas as skipped when toDataURL yields a non-data url", () => {
    const win = new Window({ url: PAGE });
    win.document.write('<canvas width="9" alt="c"></canvas>');
    const canvas = win.document.querySelector("canvas") as unknown as {
      toDataURL: () => string;
    };
    canvas.toDataURL = () => "https://a.example/not-data";
    const r = serializePage(win.document as unknown as DomDocument);
    expect(r.skipped).toBe(1);
    expect(Object.keys(r.canvases).length).toBe(0);
  });

  it("should copy a canvas alt and only the size attrs present", () => {
    const win = new Window({ url: PAGE });
    win.document.write('<canvas width="9"></canvas>');
    const canvas = win.document.querySelector("canvas") as unknown as {
      toDataURL: () => string;
    };
    canvas.toDataURL = () => "data:image/png;base64,AAAA";
    const r = serializePage(win.document as unknown as DomDocument);
    expect(r.html).toContain('alt=""');
    expect(r.html).toContain('width="9"');
    expect(r.html).not.toContain("height");
  });

  it("should emit an empty style element for a style with empty text and no usable sheet", () => {
    const r = serializePage(docOf("<style></style>"));
    expect(r.html).toContain("<style></style>");
  });

  it("should not add rel=noopener to a non-anchor element with a target", () => {
    const r = serializePage(docOf('<div target="_blank"></div>'));
    expect(r.html).not.toContain("noopener");
  });

  it("should keep exactly one charset meta as the head's first child", () => {
    const r = serializePage(
      docOf('<html><head><title>t</title><meta charset="latin1"></head><body>x</body></html>'),
    );
    const metas = r.html.match(/<meta charset="utf-8">/gu) ?? [];
    expect(metas.length).toBe(1);
    expect(r.html.indexOf('charset="utf-8"')).toBeLessThan(r.html.indexOf("<title>"));
  });

  it("should keep a single head when the document already has one", () => {
    const r = serializePage(docOf("<html><head><title>t</title></head><body>x</body></html>"));
    expect((r.html.match(/<head>/gu) ?? []).length).toBe(1);
    expect((r.html.match(/<\/head>/gu) ?? []).length).toBe(1);
  });

  it("should absolutize a source srcset nested inside a picture wrapper", () => {
    const r = serializePage(docOf('<div><picture><source srcset="/s.png"></picture></div>'));
    expect(r.html).toContain('srcset="https://a.example/s.png"');
  });

  it("should treat an empty currentSrc as not lazy", () => {
    const win = new Window({ url: PAGE });
    win.document.write('<img src="/a.png">');
    const img = win.document.querySelector("img") as unknown as { currentSrc: string };
    Object.defineProperty(img, "currentSrc", { value: "", configurable: true });
    const r = serializePage(win.document as unknown as DomDocument);
    expect(r.html).toContain('src="https://a.example/a.png"');
  });
});

describe("css tokenizer boundaries", () => {
  const urls = (text: string): string[] => tokenizeCssUrls(text, 100).map((t) => t.url);

  it.each([
    ["url( x)", "x"],
    ["url(\tx)", "x"],
    ["url(\nx)", "x"],
    ["url(\rx)", "x"],
    ["url(\fx)", "x"],
    ["url( x )", "x"],
    ["url('x' )", "x"],
    ["url( 'x' )", "x"],
  ])("should skip whitespace inside %s", (css, expected) => {
    expect(urls(css)).toEqual([expected]);
  });

  it("should treat a slash that does not open a comment as ordinary text", () => {
    expect(urls("a/ url(b)")).toEqual(["b"]);
  });

  it("should skip comments between the url keyword and the parenthesis", () => {
    expect(urls("url /*c*/ /*d*/ (x)")).toEqual(["x"]);
  });

  it("should resume at the argument end on an unterminated url(", () => {
    expect(urls("url(a")).toEqual(["a"]);
  });

  it("should not tokenize a url( inside a quoted string even when escaped", () => {
    expect(urls('"a\\"url(x)" url(y)')).toEqual(["y"]);
    expect(urls("'a\\'url(x)' url(z)")).toEqual(["z"]);
  });

  it.each([
    ["a\\\nb", "ab"],
    ["a\\\fb", "ab"],
    ["a\\\rb", "ab"],
    ["a\\\r\nb", "ab"],
    ["a\\z", "az"],
    ["a\\", "a"],
    ["\\41 x", "Ax"],
    ["\\000041z", "Az"],
    ["\\10ffff", "\u{10ffff}"],
    ["\\110000", "�"],
    ["\\0 ", "�"],
  ])("should decode %s to %s", async (raw, expected) => {
    const { decodeCssEscapes } = await import("../src/css.ts");
    expect(decodeCssEscapes(raw)).toBe(expected);
  });

  it("should read @import urls through comments and stop cleanly at EOF", () => {
    expect(urls('@import /*c*/ "x.css";')).toEqual(["x.css"]);
    expect(urls("@import url/*c*/(y.css);")).toEqual(["y.css"]);
    expect(urls("@import foo; url(z)")).toEqual(["z"]);
    expect(urls("@import foo")).toEqual([]);
    expect(urls("@import;")).toEqual([]);
  });

  it("should not take url-ish idents as the url keyword", () => {
    expect(urls("xurl(a) url(b)")).toEqual(["b"]);
    expect(urls("url2(a) url(b)")).toEqual(["b"]);
    expect(urls("URL(a)")).toEqual(["a"]);
  });
});

describe("pipeline byte and budget edges", () => {
  const run = (
    html: string,
    table: Record<string, { mime?: string; bytes: Uint8Array | "error" }> = {},
    deps: Partial<PipelineDeps> = {},
  ) =>
    processResources(
      { html, pageUrl: PAGE },
      {
        fetch: (url) => {
          const s = table[url];
          if (s === undefined || s.bytes === "error") return Promise.reject(new Error("boom"));
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: {
              get: (n: string) => (n.toLowerCase() === "content-type" ? (s.mime ?? null) : null),
            },
            arrayBuffer: () =>
              Promise.resolve(s.bytes === "error" ? new ArrayBuffer(0) : s.bytes.slice().buffer),
          });
        },
        ...deps,
      },
    );

  it("should encode base64 with exact padding", () => {
    expect(toBase64(new Uint8Array([]))).toBe("");
    expect(toBase64(new Uint8Array([0xfb]))).toBe("+w==");
    expect(toBase64(new Uint8Array([0xfb, 0xff]))).toBe("+/8=");
    expect(toBase64(new Uint8Array([0xfb, 0xff, 0xef]))).toBe("+//v");
  });

  it("should decode data urls byte-exact on percent edges", () => {
    expect(decodeDataUrl("data:,a")).toEqual({ mime: "", bytes: new Uint8Array([97]) });
    expect(decodeDataUrl("data:,%20")).toEqual({ mime: "", bytes: new Uint8Array([32]) });
    expect(decodeDataUrl("data:,%2")).toEqual({ mime: "", bytes: new Uint8Array([37, 50]) });
    expect(decodeDataUrl("data:,%zz")).toEqual({ mime: "", bytes: new Uint8Array([37, 122, 122]) });
    expect(decodeDataUrl("data:,%2G")).toEqual({ mime: "", bytes: new Uint8Array([37, 50, 71]) });
    expect(decodeDataUrl("data:")).toBeUndefined();
    expect(decodeDataUrl("https://x")).toBeUndefined();
    expect(decodeDataUrl("data:IMAGE/PNG;x;base64,iVBORw==")?.mime).toBe("image/png");
    expect(decodeDataUrl("data:;base64,a G 9")?.bytes).toEqual(new Uint8Array([104, 111]));
  });

  it("should land a webp via the RIFF/WEBP pair only", async () => {
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);
    const riff = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x41, 0x56, 0x49, 0x20]);
    const good = await run(`<img src="${PAGE}/w.webp">`, {
      [`${PAGE}/w.webp`]: { bytes: webp },
    });
    expect(good.html).toContain('src="assets/');
    expect(good.html).toContain(".webp");
    const bad = await run(`<img src="${PAGE}/w.webp">`, {
      [`${PAGE}/w.webp`]: { bytes: riff },
    });
    expect(bad.html).toContain(".bin");
  });

  it("should refuse an xml prolog without an svg root as markup", async () => {
    const bytes = new TextEncoder().encode('<?xml version="1.0"?><html></html>');
    const r = await run(`<img src="${PAGE}/x.svg">`, {
      [`${PAGE}/x.svg`]: { bytes, mime: "image/svg+xml" },
    });
    expect(r.html).toContain(`src="${PAGE}/x.svg"`);
    expect(r.skipped).toEqual([{ url: `${PAGE}/x.svg`, reason: "sniffed" }]);
  });

  it("should land a byte size exactly at the per-asset cap", async () => {
    const eight = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const r = await run(
      `<img src="${PAGE}/a.png">`,
      { [`${PAGE}/a.png`]: { bytes: eight, mime: "image/png" } },
      { limits: { perAssetBytes: 8 } },
    );
    expect(r.assets.length).toBe(1);
    const over = await run(
      `<img src="${PAGE}/a.png">`,
      { [`${PAGE}/a.png`]: { bytes: eight, mime: "image/png" } },
      { limits: { perAssetBytes: 7 } },
    );
    expect(over.skipped[0]?.reason).toBe("too_large");
  });

  it("should keep a data url exactly at the inline cap inline", async () => {
    const inline = "data:image/png;base64," + "QUJD".repeat(8);
    const r = await run(`<img src="${inline}">`, {}, { limits: { inlineDataMaxBytes: 24 } });
    expect(r.assets.length).toBe(0);
    expect(r.html).toContain(`src="${inline}"`);
    const over = await run(`<img src="${inline}">`, {}, { limits: { inlineDataMaxBytes: 23 } });
    expect(over.assets.length).toBe(1);
    expect(over.html).toContain('src="assets/');
  });

  it("should reuse the landed name for identical bytes from a second url", async () => {
    const r = await run(`<img src="${PAGE}/a.png"><img src="${PAGE}/b.png">`, {
      [`${PAGE}/a.png`]: { bytes: PNG, mime: "image/png" },
      [`${PAGE}/b.png`]: { bytes: PNG, mime: "image/png" },
    });
    expect(r.assets.length).toBe(1);
    const name = r.assets[0]?.path ?? "n/a";
    expect(r.html).toContain(`<img src="assets/${name}"><img src="assets/${name}">`);
  });

  it("should parse a parameterized content-type down to the bare mime", async () => {
    const r = await run(`<img src="${PAGE}/a.png">`, {
      [`${PAGE}/a.png`]: { bytes: PNG, mime: "IMAGE/PNG; charset=binary" },
    });
    expect(r.assets[0]?.path.endsWith(".png")).toBe(true);
    expect(r.assets[0]?.mime).toBe("image/png");
  });

  it("should clear the timeout after the fetch resolves", async () => {
    const cleared: unknown[] = [];
    const r = await run(
      `<img src="${PAGE}/a.png">`,
      { [`${PAGE}/a.png`]: { bytes: PNG, mime: "image/png" } },
      {
        timer: {
          set: () => "h1",
          clear: (h) => {
            cleared.push(h);
          },
        },
      },
    );
    expect(r.assets.length).toBe(1);
    expect(cleared).toEqual(["h1"]);
  });

  it("should hash through an injected crypto and take the name prefix from it", async () => {
    const digest = new Uint8Array(32).fill(0xde);
    const r = await run(
      `<img src="${PAGE}/a.png">`,
      { [`${PAGE}/a.png`]: { bytes: PNG, mime: "image/png" } },
      {
        crypto: {
          digest: (algo, bytes) => {
            expect(algo).toBe("SHA-256");
            expect(bytes.length).toBe(PNG.length);
            return Promise.resolve(digest.slice().buffer);
          },
        },
      },
    );
    expect(r.assets[0]?.path).toBe("dededededededede.png");
  });

  it("should keep blob: css urls verbatim and neutralize file:/vbscript:", async () => {
    const r = await run(
      "<style>a{background:url(blob:x)}b{background:url(file:///x)}c{background:url(vbscript:y)}</style>",
    );
    expect(r.html).toContain('url("blob:x")');
    expect(r.html).toContain('url("#")');
    expect(r.html).not.toContain("file:///x");
    expect(r.html).not.toContain("vbscript:y");
  });

  it("should keep a relative url verbatim — the worker never resolves what it did not emit", async () => {
    const r = await run('<img src="just/a/path">');
    expect(r.html).toContain('src="just/a/path"');
    expect(r.assets.length).toBe(0);
  });
});
