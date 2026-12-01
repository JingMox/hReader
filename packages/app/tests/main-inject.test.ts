// This layer tests: the wiring and guards of the **injectable entry** (`@internal main` / `bootWith`) —
// seam rule: enter through the real entry and take the real routing code; never call
// `settleTheme` / `store.dispatch({kind:"themeSelected"})` at a middle layer.
// It is separate from `main.test.ts` because both share `support/main-stubs.ts`'s global stubs and would fight,
// and to keep each describe's body under the lint line cap.

import { describe, expect, it, vi } from "vitest";

import type { Host } from "../src/dom.ts";
import type { AppIo } from "../src/main.ts";
import { fakeElement, withBlocks } from "./support/fake-dom.ts";
import {
  ARTICLE,
  CSS,
  flush,
  installGlobals,
  model,
  outline,
  stubs,
  themes,
} from "./support/main-stubs.ts";

interface ValueCarrier {
  readonly value?: string;
}

/** Event shape guard: DOM events can only be used here as "objects with a value" (same convention as `packages/app/src/dom.ts`). */
const isValueCarrier = (event: unknown): event is ValueCarrier =>
  typeof event === "object" && event !== null;

const valueCarrierOf = (event: unknown): ValueCarrier => (isValueCarrier(event) ? event : {});

interface RecordedHost {
  readonly texts: [string, string][];
  readonly host: Host;
  readonly fireChange: (value: string) => void;
  readonly fire: (selector: string, type: string, event: unknown) => void;
}

const recordingHostOf = (): RecordedHost => {
  const texts: [string, string][] = [];
  const handlers = new Map<string, (target: { value?: string }) => void>();
  const noop = (): void => undefined;
  const host: Host = {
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
      return () => undefined;
    },
    scrollTo: noop,
    all: () => [],
    destroy: noop,
  };
  return {
    texts,
    host,
    fireChange: (value) => {
      handlers.get("#hr-root #hr-theme-select|change")?.({ value });
    },
    fire: (selector, type, event) => {
      handlers.get(`${selector}|${type}`)?.(valueCarrierOf(event));
    },
  };
};

/** Injectable IO: replays `themes` / `model` / `outline` by path, theme CSS via `css`; `asked` records which paths were fetched. */
const ioOf = (css: string, asked: string[] = []): AppIo => ({
  text: (path) => {
    asked.push(path);
    return Promise.resolve(path.startsWith("/api/theme/") ? css : ARTICLE);
  },
  json: (path, guard) => {
    asked.push(path);
    const candidate: unknown =
      path === "/api/theme"
        ? themes
        : path.endsWith("/info")
          ? { revision: "r1", cls: "managed" }
          : path.endsWith("/model")
            ? model
            : path.endsWith("/outline")
              ? outline
              : path.endsWith("/annotations")
                ? {
                    annotations: [
                      {
                        id: "an-1a2b3c4d",
                        nodeId: "hr-a",
                        note: "批注",
                        status: "pending",
                        anchor: { exact: "一", prefix: "", suffix: "", start: 0 },
                        createdAt: "2024-01-01T00:00:00.000Z",
                      },
                    ],
                    lost: [],
                  }
                : { chunks: [{ kind: "ins", text: "新段落" }], degraded: false };
    return guard(candidate)
      ? Promise.resolve(candidate)
      : Promise.reject(new Error(`${path} → 响应形状不符`));
  },
});

/** Theme-CSS read for a designated path must fail while the rest works — asserts "failure does not rewrite `<style>`". */
const failingIoOf = (broken: string): AppIo => ({
  text: (path) =>
    path === broken ? Promise.reject(new Error(`${path} → 500`)) : Promise.resolve(ARTICLE),
  json: (path, guard) => {
    const candidate: unknown =
      path === "/api/theme"
        ? themes
        : path.endsWith("/info")
          ? { revision: "r1", cls: "managed" }
          : path.endsWith("/model")
            ? model
            : outline;
    return guard(candidate)
      ? Promise.resolve(candidate)
      : Promise.reject(new Error(`${path} → 响应形状不符`));
  },
});

describe("main · injectable surface (@internal bootWith / main) · entry and guards", () => {
  it("should explain how to open a document when the injected source has no id", async () => {
    installGlobals("doc.html", "http://x/");
    const { texts, host } = recordingHostOf();

    const { main } = await import("../src/main.ts");

    await main({ host, io: ioOf(CSS), docIdSource: { attr: null, href: "http://x/" } });

    expect(texts).toEqual([["#hr-doc", "没有指定文档：用 /?doc=<docId> 打开"]]);
  });

  it("should reject when an injected insight payload fails its guard", async () => {
    installGlobals("doc.html", "http://x/?doc=doc.html");
    const { host } = recordingHostOf();

    const { main } = await import("../src/main.ts");

    await expect(
      main({
        host,
        docIdSource: { attr: "doc.html", href: "http://x/" },
        io: {
          text: () => Promise.resolve(ARTICLE),
          json: () => Promise.reject(new Error("assertThemeList: 响应形状不符")),
        },
      }),
    ).rejects.toThrow("响应形状不符");
  });
});

describe("main · injectable surface (@internal bootWith / main) · theme wiring", () => {
  it("should write the picked theme's CSS into #hr-theme exactly once", async () => {
    installGlobals("doc.html", "http://x/?doc=doc.html");
    const { texts, host, fireChange } = recordingHostOf();

    const { bootWith } = await import("../src/main.ts");

    const booted = bootWith({
      docId: "doc.html",
      themes: { themes: ["atelier-editorial", "manuscript"], default: "atelier-editorial" },
      documentHtml: ARTICLE,
      io: ioOf(CSS),
      host,
    });
    fireChange("manuscript");
    await flush();

    expect(texts.filter(([selector]) => selector === "#hr-theme")).toEqual([["#hr-theme", CSS]]);
    booted.destroy();
  });

  it("should read live block text when pressing c after bootWith", async () => {
    installGlobals("doc.html", "http://x/?doc=doc.html");
    const box = fakeElement("div");
    const liveP = fakeElement("p");
    liveP.setAttribute("data-hr-id", "hr-a");
    liveP.innerHTML = "动态正文";
    withBlocks(box, [liveP]);
    vi.stubGlobal("document", { ...stubs.doc, createElement: () => box });
    const asked: string[] = [];

    const { main } = await import("../src/main.ts");
    await main({ io: ioOf(CSS, asked), docIdSource: { attr: "doc.html", href: "http://x/" } });
    await flush();
    stubs.keyHandlers[0]?.({ key: "c" });
    await flush();

    expect(asked).toContain("/api/doc/doc.html/model");
  });
});

describe("main · remaining guard and fallback branches", () => {
  it("should reject a non-record theme list before touching its fields", async () => {
    const { isThemeList } = await import("../src/main.ts");

    expect(isThemeList(null)).toBe(false);
    expect(isThemeList("themes")).toBe(false);
    expect(isThemeList([themes])).toBe(false);
    expect(isThemeList(themes)).toBe(true);
  });

  it("should turn a 200 with the wrong shape into a readable error for a own guard", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
      ),
    );
    const { createHttpIo, isModelResponse } = await import("../src/main.ts");

    await expect(createHttpIo().json("/api/doc/doc.html/model", isModelResponse)).rejects.toThrow(
      "/api/doc/doc.html/model → 响应形状不符",
    );
  });

  it("should render a non-Error rejection as text instead of crashing", async () => {
    const { reportFailure } = await import("../src/main.ts");
    const { texts, host } = recordingHostOf();

    reportFailure(host, "boom");

    expect(texts).toEqual([["#hr-doc", "打开失败：boom"]]);
  });
});

describe("main · end-to-end wiring (entry → host event → dispatchIntent → widget)", () => {
  // The seam must enter through the real entry and take the real routing code; never call
  // `settleTheme` / `store.dispatch({kind:"themeSelected"})` at a middle layer — that is exactly what was missed before.
  it("should write the theme CSS when the user changes the select after booting via main()", async () => {
    installGlobals("doc.html", "http://x/?doc=doc.html");
    const { texts, host, fireChange } = recordingHostOf();
    const asked: string[] = [];
    const io = ioOf(CSS, asked);

    const { main } = await import("../src/main.ts");
    await main({ host, io, docIdSource: { attr: "doc.html", href: "http://x/" } });
    await flush();

    // First-paint theme equals the default → CSS must not be written yet (applyFirstTheme goes through unchanged).
    expect(texts.filter(([selector]) => selector === "#hr-theme")).toEqual([]);

    fireChange("manuscript");
    await flush();

    // ① content comes from io (not a constant); ② written exactly once; ③ the request is for the one the user just picked.
    expect(asked).toContain("/api/theme/manuscript");
    expect(texts.filter(([selector]) => selector === "#hr-theme")).toEqual([["#hr-theme", CSS]]);
  });

  it("should keep the previous CSS when the picked theme fails to load", async () => {
    installGlobals("doc.html", "http://x/?doc=doc.html");
    const { texts, host, fireChange } = recordingHostOf();
    const failing = failingIoOf("/api/theme/broken");

    const { main } = await import("../src/main.ts");
    await main({ host, io: failing, docIdSource: { attr: "doc.html", href: "http://x/" } });
    await flush();

    fireChange("broken");
    await flush();

    // Failure does not rewrite `<style>` (applyCss never called); the page keeps the previous CSS.
    expect(texts.filter(([selector]) => selector === "#hr-theme")).toEqual([]);
  });
});
