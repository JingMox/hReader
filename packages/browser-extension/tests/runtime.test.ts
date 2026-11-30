// The runtime layer against a fake ExtensionApi: every host reply shape the
// protocol can produce (ok, ok:false codes, malformed, transport rejections),
// the full serialize→fetch→gate→send capture flow, and the popup's pure
// helpers (dir flattening, code copy, request guards).

import { describe, expect, it } from "vitest";

import type { ExtensionApi } from "../src/api.ts";
import { toBase64 } from "../src/assets.ts";
import {
  capturePage,
  copyForCode,
  flattenDirs,
  helloHost,
  HOST_NAME,
  isCaptureRequest,
  listTargets,
} from "../src/runtime.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const A = "https://a.example";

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

describe("helloHost", () => {
  it("should accept a protocol-1 reply", async () => {
    const api = apiOf({
      sendNativeMessage: (host, message) => {
        expect(host).toBe(HOST_NAME);
        expect(message).toEqual({ type: "hello" });
        return Promise.resolve({ ok: true, protocol: 1, capabilities: { capture: true } });
      },
    });
    expect(await helloHost(api)).toEqual({ ok: true });
  });

  it.each([
    "Specified native messaging host not found.",
    "Access to the specified native messaging host is forbidden.",
  ])("should map '%s' to host_missing", async (text) => {
    const api = apiOf({ sendNativeMessage: () => Promise.reject(new Error(text)) });
    const r = await helloHost(api);
    expect(r).toMatchObject({ ok: false, code: "host_missing" });
  });

  it("should stringify a non-Error transport rejection", async () => {
    const reason = "plain rejection" as unknown as Error;
    const api = apiOf({ sendNativeMessage: () => Promise.reject(reason) });
    const r = await helloHost(api);
    expect(r).toMatchObject({ ok: false, code: "host_failed", message: "plain rejection" });
  });

  it("should map other transport failures to host_failed", async () => {
    const api = apiOf({
      sendNativeMessage: () => Promise.reject(new Error("Message port closed")),
    });
    const r = await helloHost(api);
    expect(r).toMatchObject({ ok: false, code: "host_failed" });
  });

  it.each([{ ok: true, protocol: 2 }, { ok: true }, "garbage", null])(
    "should report protocol_mismatch for %j",
    async (reply) => {
      const api = apiOf({ sendNativeMessage: () => Promise.resolve(reply) });
      const r = await helloHost(api);
      expect(r).toMatchObject({ ok: false, code: "protocol_mismatch" });
    },
  );

  it("should report a protocol mismatch when ok but the version is foreign", async () => {
    const api = apiOf({ sendNativeMessage: () => Promise.resolve({ ok: true, protocol: 99 }) });
    expect(await helloHost(api)).toMatchObject({ ok: false, code: "protocol_mismatch" });
  });

  it("should default missing fields on a bare ok:false hello reply", async () => {
    const api = apiOf({ sendNativeMessage: () => Promise.resolve({ ok: false }) });
    expect(await helloHost(api)).toMatchObject({ ok: false, code: "host_failed", message: "" });
  });

  it("should pass an ok:false host reply's code through", async () => {
    const api = apiOf({
      sendNativeMessage: () =>
        Promise.resolve({ ok: false, code: "not_configured", message: "cfg" }),
    });
    const r = await helloHost(api);
    expect(r).toMatchObject({ ok: false, code: "not_configured" });
  });
});

describe("listTargets", () => {
  it("should return the workspace list", async () => {
    const workspaces = [{ id: "w1", label: "主库", dirs: [] }];
    const api = apiOf({ sendNativeMessage: () => Promise.resolve({ ok: true, workspaces }) });
    expect(await listTargets(api)).toEqual({ ok: true, workspaces });
  });

  it("should treat a missing workspaces field as empty", async () => {
    const api = apiOf({ sendNativeMessage: () => Promise.resolve({ ok: true }) });
    expect(await listTargets(api)).toEqual({ ok: true, workspaces: [] });
  });

  it("should pass an ok:false code through and refuse malformed replies", async () => {
    const api = apiOf({
      sendNativeMessage: () => Promise.resolve({ ok: false, code: "io_failure" }),
    });
    expect(await listTargets(api)).toMatchObject({ ok: false, code: "io_failure" });
    const bad = apiOf({ sendNativeMessage: () => Promise.resolve(42) });
    expect(await listTargets(bad)).toMatchObject({ ok: false, code: "host_failed" });
    const bare = apiOf({ sendNativeMessage: () => Promise.resolve({ ok: false }) });
    expect(await listTargets(bare)).toMatchObject({ ok: false, code: "host_failed", message: "" });
    const detailed = apiOf({
      sendNativeMessage: () => Promise.resolve({ ok: false, code: "denied", message: "no access" }),
    });
    expect(await listTargets(detailed)).toMatchObject({
      ok: false,
      code: "denied",
      message: "no access",
    });
  });
});

describe("flattenDirs", () => {
  it("should flatten a tree with depth labels and selectable defaults", () => {
    const flat = flattenDirs([
      {
        name: "a",
        path: "a",
        children: [
          { name: "b", path: "a/b", children: [] },
          { name: "c", path: "a/c", selectable: false, children: [{ name: "d", path: "a/c/d" }] },
        ],
      },
    ]);
    expect(flat).toEqual([
      { path: "a", label: "a", selectable: true },
      { path: "a/b", label: "　b", selectable: true },
      { path: "a/c", label: "　c", selectable: false },
      { path: "a/c/d", label: "　　d", selectable: true },
    ]);
  });
});

describe("isCaptureRequest", () => {
  it.each([
    [{ type: "capture-tab", tabId: 1, dir: "", title: "t" }, true],
    [{ type: "capture-tab", tabId: 1, workspace: "w", dir: "d", title: "t" }, true],
    [{ type: "capture-tab", tabId: "1", dir: "", title: "t" }, false],
    [{ type: "capture-tab", tabId: 1, dir: 0, title: "t" }, false],
    [{ type: "capture-tab", tabId: 1, dir: "", title: "t", workspace: 3 }, false],
    [{ type: "other", tabId: 1, dir: "", title: "t" }, false],
    [null, false],
    [[{ type: "capture-tab" }], false],
  ])("should accept %j -> %s", (message, expected) => {
    expect(isCaptureRequest(message)).toBe(expected);
  });
});

describe("copyForCode", () => {
  it.each([
    "host_missing",
    "host_failed",
    "protocol_mismatch",
    "unscriptable",
    "too_large",
    "not_configured",
    "invalid_input",
    "invalid_payload",
    "unknown_origin",
    "forbidden_content",
  ])("should have dedicated copy for %s", (code) => {
    const copy = copyForCode(code);
    expect(copy).not.toContain(code);
    expect(copy).not.toContain("保存失败（");
  });

  it("should name the audit refusal verbatim for unsafe_output", () => {
    expect(copyForCode("unsafe_output")).toBe("页面内容异常，已停止保存（unsafe_output）");
  });

  it("should fall back to the generic code copy for unknown codes", () => {
    expect(copyForCode("surprise")).toBe("保存失败（surprise）");
  });
});

// ---- capturePage ----

const PAGE_URL = `${A}/dir/page.html`;
const serialized = (over: Record<string, unknown> = {}) => ({
  html: `<img src="${A}/i.png">`,
  title: "T",
  url: PAGE_URL,
  canvases: [] as [string, string][],
  ...over,
});

const fetchOf = () => {
  const calls: { url: string; credentials: string }[] = [];
  const fetch = (url: string, init: { credentials: "include" | "omit" }) => {
    calls.push({ url, credentials: init.credentials });
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: () => "image/png" },
      arrayBuffer: () => Promise.resolve(PNG.buffer),
    });
  };
  return { fetch, calls };
};

describe("capturePage", () => {
  it("should run the full pipeline and send the gated capture message", async () => {
    const { fetch, calls } = fetchOf();
    const sent: unknown[] = [];
    const api = apiOf({
      containsPermissions: () => Promise.resolve(true),
      executeScript: (tabId, file) => {
        expect(tabId).toBe(7);
        expect(file).toBe("serialize.js");
        return Promise.resolve(serialized());
      },
      sendNativeMessage: (_host, message) => {
        sent.push(message);
        return Promise.resolve({ ok: true, path: "web/t/index.html" });
      },
    });
    const r = await capturePage(
      api,
      { fetch },
      { tabId: 7, workspace: "w1", dir: "web", title: "T" },
    );
    expect(r).toEqual({ ok: true, path: "web/t/index.html", skipped: 0 });
    const message = sent[0] as {
      type: string;
      workspace: string;
      dir: string;
      title: string;
      sourceUrl: string;
      html: string;
      assets: { path: string; bytes: string }[];
    };
    expect(message.type).toBe("capture");
    expect(message.workspace).toBe("w1");
    expect(message.dir).toBe("web");
    expect(message.title).toBe("T");
    expect(message.sourceUrl).toBe(PAGE_URL);
    expect(message.html).toContain('src="assets/');
    expect(message.html).toMatch(/src="assets\/[0-9a-f]{16}\.png"/u);
    expect(message.assets[0]?.bytes).toBe(toBase64(PNG));
    expect(calls).toEqual([{ url: `${A}/i.png`, credentials: "include" }]);
  });

  it("should omit the workspace field when none is chosen", async () => {
    const { fetch } = fetchOf();
    const sent: unknown[] = [];
    const api = apiOf({
      executeScript: () => Promise.resolve(serialized({ html: "<p>x</p>" })),
      sendNativeMessage: (_h, m) => {
        sent.push(m);
        return Promise.resolve({ ok: true, path: "x/index.html" });
      },
    });
    const r = await capturePage(api, { fetch }, { tabId: 1, dir: "", title: "" });
    expect(r.ok).toBe(true);
    expect("workspace" in (sent[0] as object)).toBe(false);
  });

  it("should report unscriptable when executeScript rejects", async () => {
    const api = apiOf({
      executeScript: () => Promise.reject(new Error("Cannot access a chrome:// URL")),
    });
    const r = await capturePage(api, { fetch: fetchOf().fetch }, { tabId: 1, dir: "", title: "" });
    expect(r).toMatchObject({ ok: false, code: "unscriptable" });
  });

  it("should report unscriptable when the serialize result is malformed", async () => {
    const api = apiOf({ executeScript: () => Promise.resolve({ hello: "world" }) });
    const r = await capturePage(api, { fetch: fetchOf().fetch }, { tabId: 1, dir: "", title: "" });
    expect(r).toMatchObject({ ok: false, code: "unscriptable" });
  });

  it("should refuse oversized captures at the gate without contacting the host", async () => {
    const { fetch } = fetchOf();
    let hostCalled = false;
    const api = apiOf({
      executeScript: () => Promise.resolve(serialized({ html: "<p>big</p>" })),
      sendNativeMessage: () => {
        hostCalled = true;
        return Promise.resolve({ ok: true, path: "x" });
      },
    });
    const r = await capturePage(
      api,
      { fetch, limits: { totalBytes: 4 } },
      { tabId: 1, dir: "", title: "" },
    );
    expect(r).toMatchObject({ ok: false, code: "too_large" });
    expect(hostCalled).toBe(false);
  });

  it("should pass host error replies through and count pipeline skips", async () => {
    const api = apiOf({
      executeScript: () =>
        Promise.resolve(
          serialized({
            html: `<img src="${A}/gone.png"><img src="blob:x">`,
          }),
        ),
      sendNativeMessage: () =>
        Promise.resolve({ ok: false, code: "not_configured", message: "目标工作区未登记" }),
    });
    const fetch = () => Promise.reject(new Error("network down"));
    const r = await capturePage(api, { fetch }, { tabId: 1, dir: "web", title: "T" });
    expect(r).toMatchObject({ ok: false, code: "not_configured" });
  });

  it("should surface skipped-asset counts on a successful capture", async () => {
    const api = apiOf({
      executeScript: () =>
        Promise.resolve(
          serialized({
            html: `<img src="${A}/i.png"><img src="${A}/gone.png">`,
          }),
        ),
      sendNativeMessage: () => Promise.resolve({ ok: true, path: "web/t/index.html" }),
    });
    const fetch = (url: string) =>
      url.endsWith("gone.png")
        ? Promise.reject(new Error("404"))
        : Promise.resolve({
            ok: true,
            status: 200,
            headers: { get: () => "image/png" },
            arrayBuffer: () => Promise.resolve(PNG.buffer),
          });
    const r = await capturePage(api, { fetch }, { tabId: 1, dir: "web", title: "T" });
    expect(r).toEqual({ ok: true, path: "web/t/index.html", skipped: 1 });
  });

  it("should default a missing path on ok and missing fields on host errors", async () => {
    const noPath = apiOf({
      executeScript: () => Promise.resolve(serialized({ html: "<p>x</p>" })),
      sendNativeMessage: () => Promise.resolve({ ok: true }),
    });
    expect(
      await capturePage(noPath, { fetch: fetchOf().fetch }, { tabId: 1, dir: "", title: "" }),
    ).toEqual({
      ok: true,
      path: "",
      skipped: 0,
    });
    const bare = apiOf({
      executeScript: () => Promise.resolve(serialized({ html: "<p>x</p>" })),
      sendNativeMessage: () => Promise.resolve({ ok: false }),
    });
    expect(
      await capturePage(bare, { fetch: fetchOf().fetch }, { tabId: 1, dir: "", title: "" }),
    ).toMatchObject({
      ok: false,
      code: "host_failed",
      message: "",
    });
  });

  it("should map transport rejection and malformed replies on the capture send", async () => {
    const missing = apiOf({
      executeScript: () => Promise.resolve(serialized({ html: "<p>x</p>" })),
      sendNativeMessage: () =>
        Promise.reject(new Error("Specified native messaging host not found.")),
    });
    expect(
      await capturePage(missing, { fetch: fetchOf().fetch }, { tabId: 1, dir: "", title: "" }),
    ).toMatchObject({
      ok: false,
      code: "host_missing",
    });
    const weird = apiOf({
      executeScript: () => Promise.resolve(serialized({ html: "<p>x</p>" })),
      sendNativeMessage: () => Promise.resolve("???"),
    });
    expect(
      await capturePage(weird, { fetch: fetchOf().fetch }, { tabId: 1, dir: "", title: "" }),
    ).toMatchObject({
      ok: false,
      code: "host_failed",
    });
  });
});
