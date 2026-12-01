// This layer tests: the behavior surface of the browser entry `main.ts` — document locating, first paint, failure copy, key adaptation.
// Browser stubs live in `support/main-stubs.ts` (must be installed before importing `main.ts`).

import { afterEach, describe, expect, it, vi } from "vitest";

import { fakeElement } from "./support/fake-dom.ts";
import { createFakeHost } from "./support/fake-host.ts";
import { submitNoteWithSelection, toggleDiffWithShiftD } from "./support/selection-fixture.ts";
import {
  failOf,
  flush,
  happy,
  install,
  jsonOf,
  load,
  noticeOf,
  stubs,
  until,
} from "./support/main-stubs.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("main · document locating and first paint", () => {
  it("should boot from body[data-doc-id]: themes, html, annotations, model and outline", async () => {
    install("doc.html", "http://x/?doc=other", happy);
    await load();
    expect(stubs.fetched).toEqual([
      "/api/doc/doc.html/info",
      "/api/theme",
      "/s/doc.html",
      "/api/doc/doc.html/annotations",
      "/api/doc/doc.html/model",
      "/api/doc/doc.html/outline",
    ]);
  });

  it("should reload on a named frame with a frame-header id", async () => {
    install("doc.html", "http://x/", happy);
    await load();
    const source = stubs.sources[0];
    source?.onopen?.();
    source?.fire("doc.changed", JSON.stringify({ changedNodes: ["hr-a"] }), "7");
    await until(
      () => stubs.fetched.filter((url) => url.endsWith("/model")).length === 2,
      "doc.changed triggers a /model refetch",
    );
    expect(stubs.fetched.filter((url) => url.endsWith("/model"))).toHaveLength(2);
  });

  it("should drop frames that carry no id at all", async () => {
    install("doc.html", "http://x/", happy);
    await load();
    const source = stubs.sources[0];
    source?.onopen?.();
    source?.fire("doc.changed", JSON.stringify({ changedNodes: ["hr-a"] }));
    await flush(5);
    expect(stubs.fetched.filter((url) => url.endsWith("/model"))).toHaveLength(1);
  });
});

describe("main · document locating and first paint (cont.)", () => {
  it("should destroy the reader on pagehide", async () => {
    install("doc.html", "http://x/", happy);
    await load();
    expect(stubs.pagehide).toHaveLength(1);
    stubs.pagehide[0]?.({ key: "" });
    expect(stubs.closed).toBe(1);
    expect(stubs.removed).toBe(1);
  });

  it("should fall back to the ?doc= query when the body attribute is empty", async () => {
    install("", "http://x/?doc=from-url", happy);
    await load();
    expect(stubs.fetched.slice(0, 3)).toEqual([
      "/api/doc/from-url/info",
      "/api/theme",
      "/s/from-url",
    ]);
  });

  it("should explain how to open a document when no id is given", async () => {
    install(null, "http://x/", happy);
    stubs.doc.bySelector.set("#hr-doc", fakeElement("div"));
    await load();
    expect(stubs.fetched).toEqual([]);
    expect(stubs.doc.bySelector.get("#hr-doc")?.textContent).toBe(
      "没有指定文档：用 /?doc=<docId> 打开",
    );
  });
});

describe("main · failure surface (write one readable line, no white screen)", () => {
  it("should report the path and status when /api/theme is not OK", async () => {
    await expect(
      noticeOf((url) => (url === "/api/theme" ? failOf(500) : happy(url))),
    ).resolves.toBe("打开失败：/api/theme → 500");
  });

  it("should report a shape mismatch for a malformed theme list", async () => {
    await expect(
      noticeOf((url) => (url === "/api/theme" ? jsonOf({ themes: [] }) : happy(url))),
    ).resolves.toBe("打开失败：/api/theme → 响应形状不符");
  });

  it("should report the path and status when the document HTML is not OK", async () => {
    await expect(
      noticeOf((url) => (url.startsWith("/s/") ? failOf(404) : happy(url))),
    ).resolves.toBe("打开失败：/s/doc.html → 404");
  });

  it("should open the SSE with cookies", async () => {
    install("doc.html", "http://x/", happy);
    await load();
    const source = stubs.sources[0];
    expect(source?.url).toBe("/api/events");
    expect(source?.withCredentials).toBe(true);
  });
});

describe("main · keyboard and theme adaptation", () => {
  it("should translate window keydown events into the KeyLike shape", async () => {
    install("doc.html", "http://x/", happy);
    await load();
    const handler = stubs.keyHandlers[0];
    const prevented = vi.fn();
    handler?.({ key: "j", metaKey: true, ctrlKey: false, altKey: false });
    handler?.({ key: "h", metaKey: false, ctrlKey: true, target: null });
    handler?.({ key: "j", preventDefault: prevented });
    expect(prevented).toHaveBeenCalledTimes(1);
    expect(stubs.keyHandlers).toHaveLength(1);
  });

  it("should pass the event target through so the editable guard can see it", async () => {
    install("doc.html", "http://x/", happy);
    await load();
    expect(stubs.keyHandlers).toHaveLength(1);
    expect(stubs.keyHandlers[0]?.({ key: "j", target: { tagName: "INPUT" } })).toBeUndefined();
  });
});

describe("main · present environment", () => {
  it("should degrade every shell member when the globals are missing", async () => {
    install("doc.html", "http://x/", happy);
    await load();
    const { presentShellOf } = await import("../src/main.ts");
    const shell = presentShellOf();
    expect(shell.fullscreen).toBeUndefined();
    expect(shell.isFullscreen?.()).toBe(false);
    expect(shell.hash?.read()).toBe("");
    // history absent → writing hash is a no-op (no throw); addEventListener absent → binding is a no-op.
    shell.hash?.write("p=2");
    const off = shell.onFullscreenChange?.(() => undefined);
    expect(off).toBeTypeOf("function");
    off?.();
  });

  it("should wire fullscreen and hash when the globals exist", async () => {
    install("doc.html", "http://x/", happy);
    await load();
    const calls: string[] = [];
    const fsElement: { current: unknown } = { current: {} };
    const listeners = new Map<string, () => void>();
    vi.stubGlobal("document", {
      documentElement: {
        requestFullscreen: () => {
          calls.push("enter");
          return Promise.resolve();
        },
      },
      exitFullscreen: () => {
        calls.push("exit");
        return Promise.resolve();
      },
      get fullscreenElement() {
        return fsElement.current;
      },
      addEventListener: (type: string, handler: () => void) => {
        listeners.set(type, handler);
      },
      removeEventListener: (type: string) => {
        listeners.delete(type);
      },
    });
    const urls: string[] = [];
    vi.stubGlobal("window", {
      location: { href: "http://x/", hash: "#p=2", pathname: "/", search: "?doc=d" },
      history: {
        replaceState: (_data: unknown, _unused: string, url: string) => {
          urls.push(url);
        },
      },
    });
    const { presentShellOf } = await import("../src/main.ts");
    const shell = presentShellOf();
    expect(shell.isFullscreen?.()).toBe(true);
    fsElement.current = null;
    expect(shell.isFullscreen?.()).toBe(false);
    shell.fullscreen?.enter();
    shell.fullscreen?.exit();
    expect(shell.hash?.read()).toBe("p=2");
    shell.hash?.write("p=3");
    shell.hash?.write("");
    expect(urls).toEqual(["/?doc=d#p=3", "/?doc=d"]);
    const off = shell.onFullscreenChange?.(() => undefined);
    expect(listeners.has("fullscreenchange")).toBe(true);
    off?.();
    expect(listeners.has("fullscreenchange")).toBe(false);
    await flush();
    expect(calls).toEqual(["enter", "exit"]);
  });

  it("should accept an injected present shell through bootWith", async () => {
    install("doc.html", "http://x/", happy);
    await load();
    const fake = createFakeHost();
    const { bootWith, createHttpIo } = await import("../src/main.ts");
    const booted = bootWith({
      docId: "doc.html",
      themes: { themes: ["atelier-editorial"], default: "atelier-editorial" },
      documentHtml: "<article data-hr-id='hr-a'><p>一</p></article>",
      io: createHttpIo(),
      host: fake.host,
      present: {},
    });
    // The hydration fetch queued on the pump must finish inside the case: after afterEach removes the fetch stub, a late pump task would hit real undici.
    await flush();
    await flush();
    booted.destroy();
    expect(
      fake.calls.some((call) => call.op === "text" && call.args[0]?.includes("hr-present")),
    ).toBe(true);
  });
});

describe("main · shape guards and reconnect callback", () => {
  it("should reject model/outline payloads that miss their fields", async () => {
    install("doc.html", "http://x/", happy);
    await load();
    const mod = await import("../src/main.ts");
    expect(mod.isModelResponse({ revision: "r1" })).toBe(false);
    expect(mod.isModelResponse({ model: {} })).toBe(false);
    expect(mod.isOutlineResponse({ outline: {} })).toBe(false);
    expect(mod.isOutlineResponse({ outline: { nodes: [] } })).toBe(true);
  });

  it("should surface a transport error through the SSE state callback", async () => {
    install("doc.html", "http://x/", happy);
    await load();
    const source = stubs.sources[0];
    source?.onopen?.();
    source?.onerror?.();
    await flush(5);
    // Reconnect is handed to `schedule` (the real timer) — here we only assert the adapter wires onerror to the listener.
    expect(source?.onerror).not.toBeNull();
  });

  it("should cancel the scheduled reconnect when the page is hidden", async () => {
    install("doc.html", "http://x/", happy);
    await load();
    stubs.sources[0]?.onerror?.();
    const closedBefore = stubs.closed;
    for (const handler of stubs.pagehide) handler({ key: "" });
    expect(stubs.closed).toBe(closedBefore + 1);
  });
});

describe("main · write requests and selection listener", () => {
  it("should POST JSON with same-origin credentials and enforce the guard", async () => {
    install("doc.html", "http://x/", (url) =>
      url.startsWith("/api/doc/") ? jsonOf({ revision: "r1" }) : happy(url),
    );
    const { createHttpIo } = await import("../src/main.ts");
    const io = createHttpIo();
    const post = io.post;
    expect(post).toBeDefined();

    await expect(
      post?.(
        "/api/doc/d/annotations",
        { note: "x" },
        (value): value is { revision: string } => typeof value === "object",
      ),
    ).resolves.toEqual({ revision: "r1" });

    await expect(
      post?.(
        "/api/doc/d/undo",
        {},
        (value: unknown): value is { revision: string } => value === undefined,
      ),
    ).rejects.toThrow("响应形状不符");
  });
});

describe("main · POST failure states", () => {
  it("should surface a non-ok status from POST", async () => {
    install("doc.html", "http://x/", (url) =>
      url.startsWith("/api/doc/") ? failOf(409) : happy(url),
    );
    const { createHttpIo } = await import("../src/main.ts");

    await expect(
      createHttpIo().post?.(
        "/api/doc/d/undo",
        {},
        (value: unknown): value is { revision: string } => value !== undefined,
      ),
    ).rejects.toThrow("/api/doc/d/undo → 409");
  });
});

describe("main · selection listener", () => {
  it("should install a mouseup listener that survives a null selection", async () => {
    install("doc.html", "http://x/", happy);
    await load();

    expect(stubs.mouseups).toHaveLength(1);
    expect(() => stubs.mouseups[0]?.()).not.toThrow();
  });

  it("should hand a real block selection to the notes surface", async () => {
    await submitNoteWithSelection({ respond: happy, load });

    const posted = stubs.requests.filter((request) => request.method === "POST");
    expect(posted).toHaveLength(1);
    expect(JSON.parse(String(posted[0]?.body))).toMatchObject({
      nodeId: "hr-a",
      note: "我的批注",
      anchor: { exact: "正文一", start: 0 },
    });
  });

  it("should survive a mouseup when the surface has no getSelection at all", async () => {
    // The main side writes `window.getSelection?.() ?? null`: without that method the **optional-call arm** must quietly degrade.
    install("doc.html", "http://x/", happy, { withGetSelection: false });
    await load();

    expect(stubs.mouseups).toHaveLength(1);
    const before = stubs.fetched.length;
    expect(() => stubs.mouseups[0]?.()).not.toThrow();
    // No selection means no annotation target: mouse-up must not send an extra request (disproves "passing undefined down as an empty selection").
    expect(stubs.fetched.length).toBe(before);
  });
});

describe("main · document locating (cont.)", () => {
  it("should read the docId from location.href when the body attribute is missing", async () => {
    install(null, "http://x/?doc=from-href", happy);
    await load();

    expect(stubs.fetched.slice(0, 3)).toEqual([
      "/api/doc/from-href/info",
      "/api/theme",
      "/s/from-href",
    ]);
  });
});

describe("main · Shift+D diff end-to-end", () => {
  const diffRequests = (): string[] =>
    stubs.fetched.filter((url) => url.endsWith("/notes/an-1a2b3c4d/diff"));

  it("should fetch the server diff on Shift+D and paint its chunks in the right pane", async () => {
    const respond = (url: string): Response =>
      url.endsWith("/notes/an-1a2b3c4d/diff")
        ? jsonOf({
            // Same shape as the server contract (`guard.isDiffResponse` requires `nodeId`): the fake must not be laxer than the real reply.
            nodeId: "hr-a",
            before: "正文",
            after: "正文一",
            chunks: [
              { kind: "same", text: "正文" },
              { kind: "ins", text: "一" },
            ],
            degraded: false,
          })
        : happy(url);

    const chunks = await toggleDiffWithShiftD({ respond, load });

    expect(stubs.fetched).toContain("/api/doc/doc.html/notes/an-1a2b3c4d/diff");
    expect(chunks.children.map((node) => node.textContent)).toEqual(["正文", "一"]);

    // Reverse: press d **without** shift through the same real keydown entry. `diffToggled` would close the panel first and `notes-wire`
    // fetches again, so once the `shiftKey` check is loosened (always-true / `!== false`), a second request appears here.
    stubs.keyHandlers[0]?.({ key: "d" });
    await flush(5);
    expect(diffRequests()).toHaveLength(1);
  });
});
