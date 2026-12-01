// This layer tests: the `main` entry's "classify by info first" end-to-end —
// foreign only fetches /info + /api/theme before entering the iframe shell (body and model/outline are never fetched),
// normalizable re-enters managed after one-click normalization (theme and body fetched only then).

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Host } from "../src/dom.ts";
import type { AppIo } from "../src/main.ts";
import { bootDocumentWith, isDocInfo } from "../src/main.ts";
import { REQUIRED_ANCHORS } from "../src/anchors.ts";
import { COPY } from "../src/widgets/copy.ts";
import { fakeElement, type FakeElement } from "./support/fake-dom.ts";
import { flush, happy, install, jsonOf, load, stubs } from "./support/main-stubs.ts";

const ROOT = "#hr-root";
const FRAME = `${ROOT} #hr-foreign-frame`;
const ACTION = `${ROOT} #hr-foreign-action`;
const ERROR = `${ROOT} #hr-foreign-error`;
const TEXT = `${ROOT} #hr-foreign-text`;
const PERMS = `${ROOT} #hr-perms`;
const PERM_SCRIPTS = `${ROOT} #hr-perm-scripts`;
const PERM_NETWORK = `${ROOT} #hr-perm-network`;

/** Every selector the foreign shell touches gets a fake element; a `#hr-root`-prefixed selector and the bare id share the same element. */
const installForeignDom = (): FakeElement => {
  const root = fakeElement("div");
  for (const id of REQUIRED_ANCHORS) {
    const element = id === ROOT ? root : fakeElement("div");
    stubs.doc.bySelector.set(id, element);
    if (id !== ROOT) stubs.doc.bySelector.set(`${ROOT} ${id}`, element);
  }
  return root;
};

const el = (selector: string): FakeElement | undefined => stubs.doc.bySelector.get(selector);

/** Fixture for a foreign document's effective view: both dimensions off, per-doc mode (same as the core default). */
const permsOff = {
  scripts: false,
  network: false,
  scriptsSource: "doc",
  networkSource: "doc",
  modes: { scripts: "per-doc", network: "per-doc" },
};
const foreignInfo = {
  revision: "r1",
  cls: "foreign",
  trust: "off",
  scripts: true,
  permissions: permsOff,
};
const normalizableInfo = { revision: "r1", cls: "normalizable" };

const foreignDoc =
  (payload: Readonly<Record<string, unknown>> = foreignInfo) =>
  (url: string): Response =>
    url.endsWith("/info") ? jsonOf(payload) : happy(url);

const requestBodies = (url: string): readonly Record<string, unknown>[] =>
  stubs.requests
    .filter((request) => request.method === "POST" && request.url === url)
    .map((request) => JSON.parse(String(request.body)) as Record<string, unknown>);

/** Minimal recording host: `text`/`on` are the assertion surface, all other ops no-op (for cases where `io` has no `post`). */
const recordHostOf = (): {
  readonly texts: [string, string][];
  readonly host: Host;
  readonly fire: (selector: string) => void;
} => {
  const texts: [string, string][] = [];
  const handlers = new Map<string, (target: { value?: string }) => void>();
  const noop = (): void => undefined;
  return {
    texts,
    host: {
      text: (selector, value) => {
        texts.push([selector, value]);
      },
      attr: noop,
      html: noop,
      cls: noop,
      children: noop,
      blocks: () => new Map(),
      blockHtml: noop,
      removeBlock: noop,
      on: (selector, type, handler) => {
        handlers.set(`${selector}|${type}`, handler);
        return noop;
      },
      scrollTo: noop,
      all: () => [],
      destroy: noop,
    },
    fire: (selector) => {
      handlers.get(`${selector}|click`)?.({});
    },
  };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("main · foreign document first paint", () => {
  it("should mount the sandboxed iframe with only the info request", async () => {
    install("doc.html", "http://x/", foreignDoc());
    const root = installForeignDom();
    await load();

    // The hard boundary of routing: the iframe loads /s/ itself; the reader only fetches the theme list (the dropdown needs options),
    // body and model/outline are never fetched.
    expect(stubs.fetched).toEqual(["/api/doc/doc.html/info", "/api/theme"]);

    const frame = el(FRAME);
    expect(root.attrs.get("data-hr-doc")).toBe("framed");
    expect(frame?.attrs.get("src")).toBe("/s/doc.html");
    expect(frame?.attrs.get("sandbox")).toBe("");
    expect(frame?.attrs.get("referrerpolicy")).toBe("no-referrer");
    expect(frame?.attrs.get("allow")).toBe("fullscreen");
    expect(frame?.attrs.has("hidden")).toBe(false);
    expect(el(TEXT)?.textContent).toContain("这是普通 HTML 页面，脚本和联网默认关闭");
    expect(el(TEXT)?.textContent).toContain(COPY.foreignScriptsOff);
    expect(el(ACTION)?.textContent).toBe(COPY.foreignAllow);
    // The two statusbar permission toggles: only mounted for foreign documents.
    expect(el(PERMS)?.attrs.has("hidden")).toBe(false);
    expect(el(PERM_SCRIPTS)?.textContent).toBe("脚本：关");
    expect(el(PERM_NETWORK)?.textContent).toBe("联网：关");
  });

  it("should not blow up on mouseup since there is no selection surface", async () => {
    install("doc.html", "http://x/", foreignDoc());
    installForeignDom();
    await load();

    expect(stubs.mouseups).toHaveLength(1);
    expect(() => stubs.mouseups[0]?.()).not.toThrow();
  });
});

describe("main · permission toggles (POST /permissions)", () => {
  it("should POST the scripts patch, re-sandbox and reload the iframe", async () => {
    install("doc.html", "http://x/", (url) =>
      url.endsWith("/permissions")
        ? jsonOf({ permissions: { ...permsOff, scripts: true } })
        : foreignDoc()(url),
    );
    installForeignDom();
    await load();

    stubs.doc.fire(PERM_SCRIPTS, "click", {});
    await flush();

    expect(requestBodies("/api/doc/doc.html/permissions")).toEqual([{ scripts: true }]);
    const frame = el(FRAME);
    expect(frame?.attrs.get("sandbox")).toBe("allow-scripts");
    expect(frame?.attrs.get("src")).toBe("/s/doc.html?r=n1");
    expect(el(ACTION)?.textContent).toBe(COPY.foreignDisallow);
    expect(el(PERM_SCRIPTS)?.attrs.get("data-on")).toBe("true");
  });

  it("should POST the network patch through the same channel", async () => {
    install("doc.html", "http://x/", (url) =>
      url.endsWith("/permissions")
        ? jsonOf({ permissions: { ...permsOff, network: true } })
        : foreignDoc()(url),
    );
    installForeignDom();
    await load();

    stubs.doc.fire(PERM_NETWORK, "click", {});
    await flush();

    expect(requestBodies("/api/doc/doc.html/permissions")).toEqual([{ network: true }]);
    // Network is not governed by sandbox, but an effective-combo change must reload (the server CSP changed).
    expect(el(FRAME)?.attrs.get("sandbox")).toBe("");
    expect(el(FRAME)?.attrs.get("src")).toBe("/s/doc.html?r=n1");
    expect(el(PERM_NETWORK)?.textContent).toBe("联网：开");
  });

  it("should surface a shape-mismatched permissions response in the banner", async () => {
    install("doc.html", "http://x/", (url) =>
      url.endsWith("/permissions")
        ? jsonOf({ permissions: { scripts: "bogus" } })
        : foreignDoc()(url),
    );
    installForeignDom();
    await load();

    stubs.doc.fire(PERM_SCRIPTS, "click", {});
    await flush();

    expect(el(ERROR)?.textContent).toBe("/api/doc/doc.html/permissions → 响应形状不符");
    expect(el(FRAME)?.attrs.get("sandbox")).toBe("");
  });

  it("should report a clear error when the injected io has no write channel", async () => {
    install("doc.html", "http://x/", foreignDoc());
    installForeignDom();
    const { texts, host, fire } = recordHostOf();
    const io: AppIo = {
      text: () => Promise.resolve(""),
      json: (path, guard) => {
        const candidate: unknown = path.endsWith("/info")
          ? foreignInfo
          : path === "/api/theme"
            ? { themes: ["atelier-editorial"], default: "atelier-editorial" }
            : {};
        return guard(candidate)
          ? Promise.resolve(candidate)
          : Promise.reject(new Error(`${path} → 响应形状不符`));
      },
    };

    await bootDocumentWith({ docId: "doc.html", io, host });
    fire(ACTION);
    await flush();

    expect(texts.filter(([selector]) => selector === ERROR).at(-1)?.[1]).toBe(
      "当前 IO 未实现写请求（POST）",
    );
  });
});

describe("main · iframe refresh and teardown", () => {
  it("should reload the iframe on a pushed doc.changed", async () => {
    install("doc.html", "http://x/", foreignDoc());
    installForeignDom();
    await load();

    const source = stubs.sources[0];
    source?.onopen?.();
    source?.fire("doc.changed", JSON.stringify({ revision: "r9" }), "1");

    expect(el(FRAME)?.attrs.get("src")).toBe("/s/doc.html?r=r9");
  });

  it("should blank the frame and restore the chrome on pagehide", async () => {
    install("doc.html", "http://x/", foreignDoc());
    const root = installForeignDom();
    await load();

    for (const handler of stubs.pagehide) handler({ key: "" });

    const frame = el(FRAME);
    expect(root.attrs.has("data-hr-doc")).toBe(false);
    expect(frame?.attrs.get("src")).toBe("about:blank");
    expect(frame?.attrs.get("hidden")).toBe("");
    expect(stubs.closed).toBe(1);
  });
});

describe("main · convert to hReader document (POST /normalize)", () => {
  const normalizableFlow = (): ((url: string) => Response) => {
    let cls = "normalizable";
    return (url: string): Response => {
      if (url.endsWith("/info")) {
        return jsonOf(cls === "normalizable" ? normalizableInfo : { revision: "r2", cls });
      }
      if (url.endsWith("/normalize")) {
        cls = "managed";
        return jsonOf({ revision: "r2", cls: "managed" });
      }
      return happy(url);
    };
  };

  it("should re-boot as managed after a successful normalize", async () => {
    install("doc.html", "http://x/", normalizableFlow());
    installForeignDom();
    await load();

    expect(el(TEXT)?.textContent).toBe(
      "这份 HTML 可以转换为 hReader 文档，获得目录、旁注和演示（可选）",
    );
    expect(el(ACTION)?.textContent).toBe("转换为 hReader 文档");

    stubs.doc.fire(ACTION, "click", {});
    await flush();
    await flush();
    await flush();

    expect(requestBodies("/api/doc/doc.html/normalize")).toEqual([{}]);
    // Re-enter managed: info is fetched again; the theme/body/model deps appear only now.
    expect(stubs.fetched.filter((url) => url.endsWith("/info"))).toHaveLength(2);
    expect(stubs.fetched).toContain("/api/doc/doc.html/model");
    expect(stubs.fetched).toContain("/api/doc/doc.html/outline");
    expect(stubs.fetched).toContain("/api/theme");
    expect(stubs.fetched).toContain("/s/doc.html");
    expect(el(FRAME)?.attrs.get("hidden")).toBe("");
  });

  it("should keep the shell and show the error when normalize is refused", async () => {
    install("doc.html", "http://x/", (url) =>
      url.endsWith("/normalize")
        ? jsonOf({ revision: "r2" }) // missing cls: shape mismatch
        : url.endsWith("/info")
          ? jsonOf(normalizableInfo)
          : happy(url),
    );
    installForeignDom();
    await load();

    stubs.doc.fire(ACTION, "click", {});
    await flush();

    expect(el(ERROR)?.textContent).toBe("/api/doc/doc.html/normalize → 响应形状不符");
    expect(el(FRAME)?.attrs.has("hidden")).toBe(false);
  });
});

describe("main · foreign theme (POST /api/style)", () => {
  const SELECT = `${ROOT} #hr-theme-select`;

  it("should POST /api/style through the real deps wiring and reload the iframe", async () => {
    install("doc.html", "http://x/", (url) =>
      url === "/api/style" ? jsonOf({ changed: true, revision: "r2" }) : foreignDoc()(url),
    );
    installForeignDom();
    await load();

    // The theme list comes from the /api/theme stub (atelier-editorial is default): options and the selected state must be painted.
    const select = el(SELECT);
    expect(select?.attrs.get("value")).toBe("atelier-editorial");

    stubs.doc.fire(SELECT, "change", { value: "manuscript" });
    await flush();

    expect(requestBodies("/api/style")).toEqual([{ docId: "doc.html", visualId: "manuscript" }]);
    expect(el(FRAME)?.attrs.get("src")).toBe("/s/doc.html?r=n1");
  });

  it("should roll the select back when the style write is rejected", async () => {
    install("doc.html", "http://x/", (url) =>
      url === "/api/style" ? jsonOf({ bogus: true }) : foreignDoc()(url),
    );
    installForeignDom();
    await load();

    stubs.doc.fire(SELECT, "change", { value: "manuscript" });
    await flush();

    expect(el(SELECT)?.attrs.get("value")).toBe("atelier-editorial");
    expect(el(ERROR)?.textContent).toBe("/api/style → 响应形状不符");
    expect(el(FRAME)?.attrs.get("src")).toBe("/s/doc.html");
  });
});

describe("main · info shape guard", () => {
  it("should reject info payloads without a known cls", () => {
    expect(isDocInfo({ revision: "r1", cls: "managed" })).toBe(true);
    expect(isDocInfo({ revision: "r1", cls: "normalizable" })).toBe(true);
    expect(isDocInfo({ revision: "r1", cls: "foreign" })).toBe(true);
    expect(isDocInfo({ revision: "r1", cls: "bogus" })).toBe(false);
    expect(isDocInfo({ cls: "managed" })).toBe(false);
    expect(isDocInfo(null)).toBe(false);
  });

  it("should accept an optional string frameUrl and reject malformed ones", () => {
    expect(isDocInfo({ revision: "r1", cls: "foreign", frameUrl: "/f/capA/doc.html" })).toBe(true);
    expect(isDocInfo({ revision: "r1", cls: "foreign" })).toBe(true);
    expect(isDocInfo({ revision: "r1", cls: "foreign", frameUrl: 42 })).toBe(false);
    expect(isDocInfo({ revision: "r1", cls: "foreign", frameUrl: null })).toBe(false);
  });

  it("should reject an empty or whitespace-only frameUrl since srcOf emits it verbatim as the iframe src", () => {
    // `srcOf` writes `info.frameUrl` into the iframe src unchanged: an empty src
    // resolves to the embedding reader page itself (a self-embed), and a
    // whitespace-only one resolves the same way after the URL parser strips it.
    expect(isDocInfo({ revision: "r1", cls: "foreign", frameUrl: "" })).toBe(false);
    expect(isDocInfo({ revision: "r1", cls: "foreign", frameUrl: " " })).toBe(false);
    expect(isDocInfo({ revision: "r1", cls: "foreign", frameUrl: "\t\n" })).toBe(false);
    expect(isDocInfo({ revision: "r1", cls: "foreign", frameUrl: "/f/capA/doc.html" })).toBe(true);
  });

  it("should validate the nested permissions view field by field", () => {
    const base = { revision: "r1", cls: "foreign", trust: "off", scripts: true };
    const perms = {
      scripts: true,
      network: false,
      scriptsSource: "doc",
      networkSource: "global",
      modes: { scripts: "allow", network: "per-doc" },
    };
    expect(isDocInfo({ ...base, permissions: perms })).toBe(true);
    for (const bad of [
      { ...perms, scriptsSource: "bogus" },
      { ...perms, networkSource: "bogus" },
      { ...perms, scriptsSource: 1 },
      { ...perms, modes: { scripts: "always", network: "per-doc" } },
      { ...perms, modes: "per-doc" },
      { ...perms, scripts: "yes" },
    ]) {
      expect(isDocInfo({ ...base, permissions: bad }), JSON.stringify(bad)).toBe(false);
    }
  });
});
