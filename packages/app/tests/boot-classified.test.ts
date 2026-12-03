// This layer tests: `bootDocument`'s routing contract — info is classified first, managed takes the original `boot`,
// normalizable/foreign take the iframe shell (SSE refresh, normalize re-entry, destroy — all three paths pinned).

import { afterEach, describe, expect, it, vi } from "vitest";

import { bootDocument, type ClassifiedBootDeps, type DocInfo } from "../src/boot.ts";
import type { SseHandlers } from "../src/sse.ts";
import { COPY } from "../src/widgets/copy.ts";
import type { DocPermissions } from "../src/widgets/foreign.ts";
import { flush, harnessOf, type Harness } from "./support/boot-harness.ts";

const ROOT = "#hr-root";
const TEXT = `${ROOT} #hr-foreign-text`;
const ACTION = `${ROOT} #hr-foreign-action`;
const ERROR = `${ROOT} #hr-foreign-error`;
const FRAME = `${ROOT} #hr-foreign-frame`;

const attrsOf = (h: Harness, selector: string, name: string): readonly string[] =>
  h.fake.calls
    .filter((call) => call.op === "attr" && call.args[0] === selector && call.args[1] === name)
    .map((call) => call.args[2] ?? "");

const lastText = (h: Harness, selector: string): string | undefined =>
  h.fake.calls
    .filter((call) => call.op === "text" && call.args[0] === selector)
    .map((call) => call.args[1] ?? "")
    .at(-1);

interface Classified {
  readonly deps: ClassifiedBootDeps;
  readonly handlers: { current?: SseHandlers };
  readonly pageCalls: { count: number };
}

const classifiedOf = (
  h: Harness,
  info: () => DocInfo,
  over: Partial<ClassifiedBootDeps> = {},
): Classified => {
  const handlers: { current?: SseHandlers } = {};
  const pageCalls = { count: 0 };
  const deps: ClassifiedBootDeps = {
    ...h.deps,
    openSse: (next) => {
      handlers.current = next;
      return h.deps.openSse(next);
    },
    fetchInfo: () => Promise.resolve(info()),
    fetchPage: () => {
      pageCalls.count += 1;
      return Promise.resolve({
        themes: ["atelier-editorial"],
        defaultTheme: "atelier-editorial",
        documentHtml: "<article data-hr-id='hr-a'><p>新</p></article>",
      });
    },
    postPermissions: (patch) => Promise.resolve({ ...permsOf(), ...patch }),
    postNormalize: () => Promise.resolve({ revision: "r2", cls: "managed" }),
    fetchThemes: () =>
      Promise.resolve({ themes: ["atelier-editorial"], default: "atelier-editorial" }),
    postStyle: () => Promise.resolve({ changed: true, revision: "r2" }),
    ...over,
  };
  return { deps, handlers, pageCalls };
};

const managedInfo: DocInfo = { revision: "r1", cls: "managed" };
const normalizableInfo: DocInfo = { revision: "r1", cls: "normalizable" };

/** Default fixture of a foreign document's effective view: both dimensions off, per-doc mode. */
const permsOf = (over: Partial<DocPermissions> = {}): DocPermissions => ({
  scripts: false,
  network: false,
  scriptsSource: "doc",
  networkSource: "doc",
  modes: { scripts: "per-doc", network: "per-doc" },
  ...over,
});

const foreignInfo: DocInfo = {
  revision: "r1",
  cls: "foreign",
  trust: "off",
  scripts: true,
  permissions: permsOf(),
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("bootDocument · three-way routing", () => {
  it("should run the original boot path unchanged for a managed document", async () => {
    const h = harnessOf(true);
    const { deps, pageCalls } = classifiedOf(h, () => managedInfo);

    const booted = await bootDocument(deps);
    await flush();

    // managed assembly facts: body html injected once, theme dropdown painted, model hydrated, keys bound.
    expect(h.fake.ops()).toContain("html");
    expect(h.fake.ops()).toContain("children");
    expect(h.fetched.model).toBe(1);
    expect(h.keysBound()).toBe(1);
    expect(pageCalls.count).toBe(1);
    // Nothing from the iframe path appeared.
    expect(attrsOf(h, FRAME, "src")).toEqual([]);

    booted.destroy();
    expect(h.closed()).toBe(true);
  });

  it("should mount the iframe shell without touching model-facing features for foreign docs", async () => {
    const h = harnessOf(true);
    const { deps, pageCalls } = classifiedOf(h, () => foreignInfo);

    const booted = await bootDocument(deps);

    expect(attrsOf(h, FRAME, "src")).toEqual(["/s/doc.html"]);
    expect(attrsOf(h, FRAME, "sandbox")).toEqual([""]);
    expect(lastText(h, TEXT)).toContain("这是普通 HTML 页面，脚本和联网默认关闭");
    expect(lastText(h, `${ROOT} #hr-shortcuts`)).toBe("HTML 页面 · i 沉浸");
    // model-side features are not wired: no body injection, no model/outline fetch, no theme selection.
    // Only one key bound (the entry shared by immersive i/Esc and the panel keys; block-nav intents no-op on empty blocks).
    expect(h.fake.ops()).not.toContain("html");
    expect(h.fetched.model).toBe(0);
    expect(h.fetched.outline).toBe(0);
    expect(h.keysBound()).toBe(1);
    expect(pageCalls.count).toBe(0);
    expect(booted.selection).toBeUndefined();

    booted.destroy();
    expect(h.closed()).toBe(true);
  });

  it("should mount the iframe shell with the normalize banner for normalizable docs", async () => {
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => normalizableInfo);

    await bootDocument(deps);

    expect(attrsOf(h, FRAME, "src")).toEqual(["/s/doc.html"]);
    expect(lastText(h, TEXT)).toBe(
      "这份 HTML 可以转换为 hReader 文档，获得目录、旁注和演示（可选）",
    );
    expect(lastText(h, ACTION)).toBe("转换为 hReader 文档");
    expect(h.fetched.model).toBe(0);
  });

  it("should flip data-hr-immersive through i and Escape in the foreign shell", async () => {
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo);
    await bootDocument(deps);

    const attrs = () =>
      h.fake.calls
        .filter(
          (call) =>
            call.op === "attr" && call.args[0] === ROOT && call.args[1] === "data-hr-immersive",
        )
        .map((call) => call.args[2] ?? "<removed>")
        .at(-1);
    // No first dispatch in the foreign shell: syncView has not run, no attr written yet (not immersive = no attribute).
    expect(attrs() ?? "<removed>").toBe("<removed>");

    // Immersive in the foreign shell shares its source with managed: i to enter, Esc to leave, the intent still goes through store.dispatch.
    h.type("i");
    expect(h.store.get().immersive).toBe(true);
    expect(attrs()).toBe("");

    h.type("Escape");
    expect(h.store.get().immersive).toBe(false);
    expect(attrs()).toBe("<removed>");
  });

  // The foreign shell's fallback exit: while the iframe holds focus, Esc/i are eaten by the page and the shell sees no keydown.
  // The "exit immersive" button floated by the top hot zone must emit the same immersiveToggled intent.
  it("should exit immersive through the edge button in the foreign shell", async () => {
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo);
    await bootDocument(deps);

    h.type("i");
    expect(h.store.get().immersive).toBe(true);

    h.fake.fire(`${ROOT} #hr-immersive-exit`, "click", {});
    expect(h.store.get().immersive).toBe(false);
  });
});

describe("bootDocument · frameUrl", () => {
  it("should point the iframe at info.frameUrl when the server provides one", async () => {
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => ({
      ...foreignInfo,
      frameUrl: "/f/capA/page/index.html",
    }));

    await bootDocument(deps);

    expect(attrsOf(h, FRAME, "src")).toEqual(["/f/capA/page/index.html"]);
  });

  it("should reload onto the resynced frameUrl when the cap rotated server-side", async () => {
    const h = harnessOf(true);
    let current: DocInfo = { ...foreignInfo, frameUrl: "/f/capA/doc.html" };
    const { deps, handlers } = classifiedOf(h, () => current);
    const booted = await bootDocument(deps);

    // A restarted daemon mints a new cap; the same doc.changed cycle carries
    // the refresh on the stale URL first, then the resync corrects it.
    current = { ...foreignInfo, frameUrl: "/f/capB/doc.html" };
    handlers.current?.onEvent({ id: 1, type: "doc.changed", payload: { revision: "r2" } });
    await flush();

    expect(attrsOf(h, FRAME, "src")).toEqual([
      "/f/capA/doc.html",
      "/f/capA/doc.html?r=r2",
      "/f/capB/doc.html?r=n1",
    ]);
    booted.destroy();
  });
});

describe("bootDocument · desktop-bridge gate reporting", () => {
  const stubBridge = (token?: string): string[] => {
    const assigned: string[] = [];
    vi.stubGlobal("window", {
      ...(token === undefined ? {} : { __HR_DESKTOP_CTX__: { bridgeToken: token } }),
      location: { assign: (url: string) => assigned.push(url) },
    });
    return assigned;
  };

  it("should push the doc gate through the bridge when a token exists", async () => {
    const assigned = stubBridge("tok");
    const h = harnessOf(true);
    let info: DocInfo = foreignInfo;
    const { deps, handlers } = classifiedOf(h, () => info);
    const booted = await bootDocument(deps);

    expect(assigned).toEqual([
      "http://hr-desktop.local/doc-state?doc=doc.html&foreign=1&net=0&t=tok",
    ]);

    // Gate re-pushed once effective network turns on: net goes 0 → 1 and the desktop shell immediately relaxes external navigation.
    info = { ...foreignInfo, permissions: permsOf({ network: true }) };
    handlers.current?.onEvent({ id: 1, type: "doc.changed", payload: { revision: "r2" } });
    await flush();
    expect(assigned.at(-1)).toBe(
      "http://hr-desktop.local/doc-state?doc=doc.html&foreign=1&net=1&t=tok",
    );

    // On teardown the gate is cleared to "non-foreign": the desktop shell restores its default open-external rules.
    booted.destroy();
    expect(assigned.at(-1)).toBe(
      "http://hr-desktop.local/doc-state?doc=doc.html&foreign=0&net=0&t=tok",
    );
  });

  it("should not navigate the bridge when the desktop context is absent", async () => {
    const assigned = stubBridge();
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo);
    const booted = await bootDocument(deps);
    booted.destroy();

    expect(assigned).toEqual([]);
  });

  it("should not navigate the bridge when the token is an empty string", async () => {
    const assigned = stubBridge("");
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo);
    const booted = await bootDocument(deps);
    booted.destroy();

    expect(assigned).toEqual([]);
  });
});

describe("bootDocument · SSE and state", () => {
  it("should reload the iframe on doc.changed / doc.reloaded and ignore other events", async () => {
    const h = harnessOf(true);
    const { deps, handlers } = classifiedOf(h, () => foreignInfo);
    await bootDocument(deps);

    handlers.current?.onEvent({ id: 1, type: "library.changed", payload: {} });
    handlers.current?.onEvent({
      id: 2,
      type: "doc.changed",
      payload: { revision: "r2", changedNodes: [] },
    });
    handlers.current?.onEvent({ id: 3, type: "doc.reloaded", payload: {} });
    handlers.current?.onEvent({ id: 4, type: "doc.changed", payload: { revision: "r3" } });

    expect(attrsOf(h, FRAME, "src")).toEqual([
      "/s/doc.html",
      "/s/doc.html?r=r2",
      "/s/doc.html?r=n1",
      "/s/doc.html?r=r3",
    ]);
  });

  it("should route doc.annotations for this doc into the annotate widget only", async () => {
    let lists = 0;
    const annotate = {
      io: {
        mint: () => Promise.resolve("/f/cap/frame?at=t1"),
        list: () => {
          lists += 1;
          return Promise.resolve([]);
        },
        add: () => Promise.resolve(),
      },
      env: {
        onMessage: () => () => undefined,
        frameWindow: () => ({}),
        postToFrame: () => undefined,
        frameRect: () => undefined,
        viewport: () => ({ width: 1024, height: 768 }),
      },
    };
    const h = harnessOf(true);
    const { deps, handlers } = classifiedOf(h, () => foreignInfo, { annotate });
    await bootDocument(deps);

    // Annotate mode must be active for the widget to re-list.
    h.fake.fire(`${ROOT} #hr-annotate-btn`, "click", {});
    await flush();

    handlers.current?.onEvent({ id: 1, type: "doc.annotations", payload: { docId: "other.html" } });
    handlers.current?.onEvent({ id: 2, type: "doc.annotations", payload: { docId: "doc.html" } });
    await flush();
    expect(lists).toBe(1);
  });

  it("should refetch meta on a doc.meta SSE event for the current foreign doc only", async () => {
    let fetches = 0;
    const reply = { tags: ["t"], sourceUrl: null, createdBy: null, savedAt: null };
    const h = harnessOf(true);
    const { deps, handlers } = classifiedOf(h, () => foreignInfo, {
      meta: {
        fetch: () => {
          fetches += 1;
          return Promise.resolve(reply);
        },
        post: () => Promise.resolve(reply),
        // The defined arm of the foreign mount's openExternal spread.
        openExternal: () => undefined,
      },
    });
    await bootDocument(deps);

    // The panel only fetches while open — a doc.meta for a closed panel costs nothing.
    handlers.current?.onEvent({ id: 1, type: "doc.meta", payload: { docId: "doc.html" } });
    await flush();
    expect(fetches).toBe(0);

    h.fake.fire(`${ROOT} #hr-meta-btn`, "click", {});
    await flush();
    expect(fetches).toBe(1);

    handlers.current?.onEvent({ id: 2, type: "doc.meta", payload: { docId: "other.html" } });
    await flush();
    expect(fetches).toBe(1);
    handlers.current?.onEvent({ id: 3, type: "doc.meta", payload: { docId: "doc.html" } });
    await flush();
    expect(fetches).toBe(2);
  });

  it("should write the unavailable hint on the meta button when the meta dep is absent", async () => {
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo);
    await bootDocument(deps);

    h.fake.fire(`${ROOT} #hr-meta-btn`, "click", {});
    await flush();
    expect(lastText(h, `${ROOT} #hr-hint`)).toBe(COPY.metaUnavailable);
  });

  it("should paint the SSE connection state through the statusbar", async () => {
    const h = harnessOf(true);
    const { deps, handlers } = classifiedOf(h, () => foreignInfo);
    await bootDocument(deps);

    handlers.current?.onState("live");

    expect(h.store.get().conn).toBe("live");
    expect(lastText(h, `${ROOT} #hr-conn`)).toBe(COPY.statusLive);
  });
});

describe("bootDocument · permission toggles", () => {
  it("should POST the scripts patch and re-sandbox + reload the iframe", async () => {
    const h = harnessOf(true);
    const asked: { scripts?: boolean; network?: boolean }[] = [];
    const { deps } = classifiedOf(h, () => foreignInfo, {
      postPermissions: (patch) => {
        asked.push(patch);
        return Promise.resolve({ ...permsOf(), ...patch });
      },
    });
    await bootDocument(deps);

    h.fake.fire(ACTION, "click", {});
    await flush();

    expect(asked).toEqual([{ scripts: true }]);
    expect(attrsOf(h, FRAME, "sandbox").at(-1)).toBe("allow-scripts");
    expect(attrsOf(h, FRAME, "src").at(-1)).toBe("/s/doc.html?r=n1");
  });
});

describe("bootDocument · normalize re-entry", () => {
  it("should re-boot as managed after a successful normalize", async () => {
    const h = harnessOf(true);
    let info = normalizableInfo;
    let posted = 0;
    const { deps } = classifiedOf(h, () => info, {
      postNormalize: () => {
        posted += 1;
        info = { revision: "r2", cls: "managed" };
        return Promise.resolve({ revision: "r2", cls: "managed" });
      },
    });
    const booted = await bootDocument(deps);

    h.fake.fire(ACTION, "click", {});
    await flush();
    await flush();

    expect(posted).toBe(1);
    // Re-enter managed: body injected, model hydrated, keys bound, foreign shell torn down (attr removed + iframe hidden).
    expect(h.fetched.model).toBe(1);
    expect(h.keysBound()).toBe(1);
    expect(h.fake.ops()).toContain("html");
    expect(attrsOf(h, ROOT, "data-hr-doc").at(-1)).toBe("<removed>");
    expect(attrsOf(h, FRAME, "hidden").at(-1)).toBe("");
    // destroy is forwarded to the managed instance: the SSE closed is the one opened by the re-entry.
    booted.destroy();
    expect(h.closed()).toBe(true);
  });

  it("should keep the foreign shell and show the error when normalize fails", async () => {
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => normalizableInfo, {
      postNormalize: () => Promise.reject(new Error("normalize: locked")),
    });
    await bootDocument(deps);

    h.fake.fire(ACTION, "click", {});
    await flush();

    expect(lastText(h, ERROR)).toBe("normalize: locked");
    // The shell stays: the iframe is not hidden and no managed assembly happened.
    expect(attrsOf(h, FRAME, "hidden")).toEqual(["<removed>"]);
    expect(h.fake.ops()).not.toContain("html");
  });

  it("should destroy the re-booted reader when destroyed mid-normalize", async () => {
    const h = harnessOf(true);
    let info = normalizableInfo;
    let release: () => void = () => undefined;
    const { deps } = classifiedOf(h, () => info, {
      postNormalize: () =>
        new Promise((resolve) => {
          release = () => {
            info = { revision: "r2", cls: "managed" };
            resolve({ revision: "r2", cls: "managed" });
          };
        }),
    });
    const booted = await bootDocument(deps);
    h.fake.fire(ACTION, "click", {});
    await flush();

    // destroy while normalize is in flight: tear down the shell; once re-entry completes the new instance must be destroyed at once (no orphan SSE).
    booted.destroy();
    expect(h.closed()).toBe(true);
    release();
    await flush();
    await flush();

    expect(h.fake.ops()).toContain("html");
    expect(h.fake.ops().at(-1)).toBe("destroy");
  });

  it("should not tear down twice on a second destroy", async () => {
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo);
    const booted = await bootDocument(deps);

    booted.destroy();
    const callsAfterFirst = h.fake.calls.length;
    booted.destroy();

    expect(h.fake.calls.length).toBe(callsAfterFirst);
  });
});

const SELECT = `${ROOT} #hr-theme-select`;
const THEME_LABEL = `${ROOT} #hr-theme-label`;

interface OptionSpec {
  readonly attrs?: { readonly value?: string; readonly selected?: string };
}

const optionSpecsOf = (h: Harness): readonly OptionSpec[] => {
  const call = h.fake.calls.find((c) => c.op === "children" && c.args[0] === SELECT);
  return call === undefined ? [] : (JSON.parse(call.args[1] ?? "[]") as OptionSpec[]);
};

describe("bootDocument · permission reconciliation", () => {
  it("should re-pull info on doc.changed and re-sandbox when the grant dropped server-side", async () => {
    let current: DocInfo = {
      revision: "r1",
      cls: "foreign",
      trust: "local",
      scripts: true,
      permissions: permsOf({ scripts: true }),
    };
    const h = harnessOf(true);
    const { deps, handlers } = classifiedOf(h, () => current);
    const booted = await bootDocument(deps);
    expect(attrsOf(h, FRAME, "sandbox").at(-1)).toBe("allow-scripts");

    // External disk change (e.g. a rename): the path-keyed grant is invalidated.
    current = {
      revision: "r2",
      cls: "foreign",
      trust: "off",
      scripts: true,
      permissions: permsOf(),
    };
    handlers.current?.onEvent({ id: 1, type: "doc.changed", payload: { revision: "r2" } });
    await flush();

    expect(attrsOf(h, FRAME, "sandbox").at(-1)).toBe("");
    expect(lastText(h, TEXT)).toContain(COPY.foreignScriptsOff);
    // One event refresh + a tightened sandbox must trigger one reload.
    expect(attrsOf(h, FRAME, "src")).toEqual([
      "/s/doc.html",
      "/s/doc.html?r=r2",
      "/s/doc.html?r=n1",
    ]);
    booted.destroy();
  });

  it("should restore the banner and sandbox when the grant is back server-side", async () => {
    let current: DocInfo = {
      revision: "r1",
      cls: "foreign",
      trust: "off",
      scripts: true,
      permissions: permsOf(),
    };
    const h = harnessOf(true);
    const { deps, handlers } = classifiedOf(h, () => current);
    await bootDocument(deps);

    current = {
      revision: "r2",
      cls: "foreign",
      trust: "local",
      scripts: true,
      permissions: permsOf({ scripts: true }),
    };
    handlers.current?.onEvent({ id: 1, type: "doc.changed", payload: { revision: "r2" } });
    await flush();

    expect(attrsOf(h, FRAME, "sandbox").at(-1)).toBe("allow-scripts");
    expect(lastText(h, TEXT)).toContain(COPY.foreignScriptsOn);
    expect(lastText(h, ACTION)).toBe(COPY.foreignDisallow);
  });

  it("should swap the banner when the doc re-classifies normalizable → foreign", async () => {
    let current: DocInfo = { revision: "r1", cls: "normalizable" };
    const h = harnessOf(true);
    const { deps, handlers } = classifiedOf(h, () => current);
    await bootDocument(deps);
    expect(lastText(h, TEXT)).toBe(
      "这份 HTML 可以转换为 hReader 文档，获得目录、旁注和演示（可选）",
    );

    current = {
      revision: "r2",
      cls: "foreign",
      trust: "off",
      scripts: true,
      permissions: permsOf(),
    };
    handlers.current?.onEvent({ id: 1, type: "doc.changed", payload: { revision: "r2" } });
    await flush();

    expect(lastText(h, TEXT)).toContain("这是普通 HTML 页面，脚本和联网默认关闭");
    expect(lastText(h, ACTION)).toBe(COPY.foreignAllow);
    expect(attrsOf(h, FRAME, "sandbox").at(-1)).toBe("");
  });

  it("should re-boot as managed when the file was overwritten into a managed doc", async () => {
    let current: DocInfo = {
      revision: "r1",
      cls: "foreign",
      trust: "off",
      scripts: true,
      permissions: permsOf(),
    };
    const h = harnessOf(true);
    const { deps, handlers, pageCalls } = classifiedOf(h, () => current);
    await bootDocument(deps);

    current = managedInfo;
    handlers.current?.onEvent({ id: 1, type: "doc.changed", payload: { revision: "r2" } });
    await flush();

    expect(pageCalls.count).toBe(1);
    expect(h.fake.ops()).toContain("html");
    expect(h.closed()).toBe(true);
  });

  it("should re-pull info on permissions.changed without reloading on its own", async () => {
    const current: DocInfo = {
      revision: "r1",
      cls: "foreign",
      trust: "off",
      scripts: true,
      permissions: permsOf(),
    };
    const h = harnessOf(true);
    let pulls = 0;
    const { deps, handlers } = classifiedOf(h, () => current, {
      fetchInfo: () => {
        pulls += 1;
        return Promise.resolve(current);
      },
    });
    await bootDocument(deps);
    expect(pulls).toBe(1);

    // Global-mode change: only re-fetch info; syncInfo decides a reload only if the effective combo really changed (it did not here).
    handlers.current?.onEvent({
      id: 1,
      type: "permissions.changed",
      payload: { modes: { scripts: "per-doc", network: "per-doc" } },
    });
    await flush();

    expect(pulls).toBe(2);
    expect(attrsOf(h, FRAME, "src")).toEqual(["/s/doc.html"]);
  });

  it("should reload through syncInfo when permissions.changed flips the effective combo", async () => {
    let current: DocInfo = {
      revision: "r1",
      cls: "foreign",
      trust: "off",
      scripts: true,
      permissions: permsOf(),
    };
    const h = harnessOf(true);
    const { deps, handlers } = classifiedOf(h, () => current);
    await bootDocument(deps);

    // Global scripts set to "allow all": effective combo 0 → 1, syncInfo must reload the iframe.
    current = {
      ...current,
      permissions: permsOf({
        scripts: true,
        scriptsSource: "global",
        modes: { scripts: "allow", network: "per-doc" },
      }),
    };
    handlers.current?.onEvent({
      id: 1,
      type: "permissions.changed",
      payload: { modes: { scripts: "allow", network: "per-doc" } },
    });
    await flush();

    expect(attrsOf(h, FRAME, "sandbox").at(-1)).toBe("allow-scripts");
    expect(attrsOf(h, FRAME, "src")).toEqual(["/s/doc.html", "/s/doc.html?r=n1"]);
  });

  it("should settle to the latest server state across rapid consecutive changes", async () => {
    const queue: DocInfo[] = [
      { revision: "r2", cls: "foreign", trust: "off", scripts: true, permissions: permsOf() },
      {
        revision: "r3",
        cls: "foreign",
        trust: "local",
        scripts: true,
        permissions: permsOf({ scripts: true }),
      },
    ];
    const h = harnessOf(true);
    let pulls = 0;
    const { deps, handlers } = classifiedOf(h, () => foreignInfo, {
      fetchInfo: () => {
        pulls += 1;
        // The first one was the routing call; every later reconciliation takes the queue head.
        return Promise.resolve(
          queue.shift() ?? {
            revision: "r3",
            cls: "foreign",
            trust: "local",
            scripts: true,
            permissions: permsOf({ scripts: true }),
          },
        );
      },
    });
    await bootDocument(deps);

    handlers.current?.onEvent({ id: 1, type: "doc.changed", payload: { revision: "r2" } });
    handlers.current?.onEvent({ id: 2, type: "doc.changed", payload: { revision: "r3" } });
    await flush();

    // Both reconciliations ran to completion; the final state follows the last server value.
    expect(pulls).toBe(3);
    expect(attrsOf(h, FRAME, "sandbox").at(-1)).toBe("allow-scripts");
    expect(lastText(h, TEXT)).toContain(COPY.foreignScriptsOn);
  });
});

describe("bootDocument · foreign theme", () => {
  it("should list the server themes in the select for foreign docs", async () => {
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo, {
      fetchThemes: () =>
        Promise.resolve({
          themes: ["atelier-editorial", "deck-noir"],
          default: "atelier-editorial",
        }),
    });
    await bootDocument(deps);

    expect(lastText(h, THEME_LABEL)).toBe(COPY.controlsTheme);
    expect(optionSpecsOf(h).map((spec) => spec.attrs?.value)).toEqual([
      "atelier-editorial",
      "deck-noir",
    ]);
    expect(attrsOf(h, SELECT, "value").at(-1)).toBe("atelier-editorial");
  });

  it("should POST /api/style and reload the iframe after a theme switch", async () => {
    const posted: string[] = [];
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo, {
      fetchThemes: () =>
        Promise.resolve({
          themes: ["atelier-editorial", "deck-noir"],
          default: "atelier-editorial",
        }),
      postStyle: (id) => {
        posted.push(id);
        return Promise.resolve({ changed: true, revision: "r2" });
      },
    });
    await bootDocument(deps);

    h.fake.fire(SELECT, "change", { value: "deck-noir" });
    await flush();

    expect(posted).toEqual(["deck-noir"]);
    // Reload the iframe after the write succeeds: the new theme enters the shell with the /s/ document.
    expect(attrsOf(h, FRAME, "src")).toEqual(["/s/doc.html", "/s/doc.html?r=n1"]);
  });

  it("should roll the select back and surface the error when the write fails", async () => {
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo, {
      fetchThemes: () =>
        Promise.resolve({
          themes: ["atelier-editorial", "deck-noir"],
          default: "atelier-editorial",
        }),
      postStyle: () => Promise.reject(new Error("disk write failed")),
    });
    await bootDocument(deps);

    h.fake.fire(SELECT, "change", { value: "deck-noir" });
    await flush();

    expect(attrsOf(h, SELECT, "value").at(-1)).toBe("atelier-editorial");
    expect(lastText(h, ERROR)).toBe("disk write failed");
    // The failure path does not reload the iframe.
    expect(attrsOf(h, FRAME, "src")).toEqual(["/s/doc.html"]);
  });

  it("should leave the select unwired when the theme list is empty", async () => {
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo, {
      fetchThemes: () => Promise.resolve({ themes: [], default: "" }),
    });
    await bootDocument(deps);

    expect(optionSpecsOf(h)).toEqual([]);
    h.fake.fire(SELECT, "change", { value: "deck-noir" });
    await flush();
    expect(attrsOf(h, FRAME, "src")).toEqual(["/s/doc.html"]);
  });
});

describe("bootDocument · foreign theme (extra branches)", () => {
  it("should restore the select value and skip the write on no-op changes", async () => {
    const posted: string[] = [];
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo, {
      postStyle: (id) => {
        posted.push(id);
        return Promise.resolve({ changed: true, revision: "r2" });
      },
    });
    await bootDocument(deps);

    // Neither an empty value nor "still the current one" should write: the reply snaps the displayed value back to selected.
    h.fake.fire(SELECT, "change", { value: "" });
    h.fake.fire(SELECT, "change", { value: "atelier-editorial" });
    await flush();

    expect(posted).toEqual([]);
    expect(attrsOf(h, SELECT, "value").at(-1)).toBe("atelier-editorial");
    expect(attrsOf(h, FRAME, "src")).toEqual(["/s/doc.html"]);
  });

  it("should treat a missing permissions field as fully off on resync", async () => {
    let current: DocInfo = {
      revision: "r1",
      cls: "foreign",
      trust: "local",
      scripts: true,
      permissions: permsOf({ scripts: true }),
    };
    const h = harnessOf(true);
    const { deps, handlers } = classifiedOf(h, () => current);
    await bootDocument(deps);
    expect(attrsOf(h, FRAME, "sandbox").at(-1)).toBe("allow-scripts");

    // When server info omits the permissions field, fall back to the most conservative level.
    current = { revision: "r2", cls: "foreign" };
    handlers.current?.onEvent({ id: 1, type: "doc.changed", payload: { revision: "r2" } });
    await flush();

    expect(attrsOf(h, FRAME, "sandbox").at(-1)).toBe("");
  });

  it("should stop the resync pump once destroyed", async () => {
    const h = harnessOf(true);
    const { deps, handlers } = classifiedOf(h, () => foreignInfo);
    const booted = await bootDocument(deps);
    booted.destroy();

    // A doc.changed arriving after destroy: the pump runs but exits early — no syncInfo/reload/error.
    handlers.current?.onEvent({ id: 1, type: "doc.changed", payload: { revision: "r2" } });
    await flush();

    expect(attrsOf(h, FRAME, "src").at(-1)).toBe("about:blank");
  });
});

const SEARCH_INPUT = `${ROOT} #hr-search-input`;

/** The foreign shell's annotate fixture: `mint` counting proves `focusAnnotation` actually reached enter(). */
const annotateOf = (mints: string[]): ClassifiedBootDeps["annotate"] => ({
  io: {
    mint: () => {
      mints.push("mint");
      return Promise.resolve("/f/cap/frame?annotate=t1");
    },
    list: () => Promise.resolve([]),
    add: () => Promise.resolve(),
  },
  env: {
    onMessage: () => () => undefined,
    frameWindow: () => ({}),
    postToFrame: () => undefined,
    frameRect: () => undefined,
    viewport: () => ({ width: 1024, height: 768 }),
  },
});

const SEARCH_HITS = [
  {
    path: "other.html",
    title: "他文档",
    kind: "doc" as const,
    score: 1,
    snippet: "s",
    highlights: [],
  },
  {
    path: "doc.html",
    title: "同文档",
    kind: "doc" as const,
    score: 1,
    snippet: "s",
    highlights: [],
  },
  {
    path: "doc.html",
    title: "同文档批注",
    kind: "annotation" as const,
    annotationId: "a1",
    score: 1,
    snippet: "s",
    highlights: [],
  },
];

interface SearchRig {
  readonly timers: (() => void)[];
  readonly mints: string[];
}

/** One real `/` → input → manual clock → Enter round-trip in the foreign shell (the panel closes on open, so each case reopens it). */
const enterHitAt = async (h: Harness, rig: SearchRig, index: number): Promise<void> => {
  h.type("/");
  h.fake.fire(SEARCH_INPUT, "input", { value: "词" });
  rig.timers.at(-1)?.();
  await flush();
  for (let i = 0; i < index; i += 1) h.fake.fire(SEARCH_INPUT, "keydown", { key: "ArrowDown" });
  h.fake.fire(SEARCH_INPUT, "keydown", { key: "Enter" });
};

const foreignSearchDeps = (h: Harness, rig: SearchRig): Partial<ClassifiedBootDeps> => ({
  schedule: (_ms, run) => {
    rig.timers.push(run);
    return () => undefined;
  },
  search: {
    fetch: () =>
      Promise.resolve({
        results: SEARCH_HITS,
        total: SEARCH_HITS.length,
        combine: "and" as const,
        truncated: false,
      }),
    navigate: h.deps.search?.navigate ?? (() => undefined),
  },
});

describe("bootDocument · search panel (D61)", () => {
  it("should write the unavailable hint on / when deps.search is absent", async () => {
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo, { search: undefined });
    await bootDocument(deps);

    h.type("/");

    expect(lastText(h, `${ROOT} #hr-hint`)).toBe(COPY.searchUnavailable);
  });

  it("should open the panel on / and navigate cross-doc hits in the foreign shell", async () => {
    const rig: SearchRig = { timers: [], mints: [] };
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo, foreignSearchDeps(h, rig));
    await bootDocument(deps);

    // Flat order = docs group first: 0 cross-doc, 1 same-doc (no-op), 2 same-doc annotation.
    await enterHitAt(h, rig, 0);
    await enterHitAt(h, rig, 1);

    expect(h.navigated).toEqual([{ path: "other.html" }]);
    expect(h.store.get().searchOpen).toBe(false);
  });

  it("should route a same-doc annotation hit into foreign.focusAnnotation (enters annotate mode)", async () => {
    const rig: SearchRig = { timers: [], mints: [] };
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo, {
      ...foreignSearchDeps(h, rig),
      annotate: annotateOf(rig.mints),
    });
    await bootDocument(deps);

    await enterHitAt(h, rig, 2);

    // annotate.focusAnnotation → enter() → exactly one mint (the panel selects the card later via pendingSelect).
    expect(rig.mints).toHaveLength(1);
  });

  it("should apply deps.focusAnnotation through foreign.focusAnnotation", async () => {
    const mints: string[] = [];
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo, {
      annotate: annotateOf(mints),
      focusAnnotation: "a1",
    });
    await bootDocument(deps);

    expect(mints).toHaveLength(1);
  });

  it("should tolerate deps.focusAnnotation without an annotate dep (delegate is absent)", async () => {
    const h = harnessOf(true);
    const { deps } = classifiedOf(h, () => foreignInfo, { focusAnnotation: "a1" });
    const booted = await bootDocument(deps);

    // Without annotate capability, focusAnnotation is a no-op: the shell keeps working.
    expect(attrsOf(h, FRAME, "src")).toEqual(["/s/doc.html"]);
    booted.destroy();
    expect(h.closed()).toBe(true);
  });
});
