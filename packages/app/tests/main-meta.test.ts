// This layer covers the meta panel at the injected entry point: `depsCoreOf` wires
// `GET`/`POST /api/doc/<id>/meta` through `createHttpIo` (cookie auth + x-hr-csrf)
// and the source link's `openExternal` arm only exists inside the desktop shell —
// a plain browser keeps the link's `_blank` default.

import { afterEach, describe, expect, it, vi } from "vitest";

import type { TargetLike } from "../src/dom.ts";
import type { DocMetaReply } from "../src/guard.ts";
import {
  ARTICLE,
  CSS,
  flush,
  install,
  installGlobals,
  jsonOf,
  model,
  outline,
  stubs,
  textOf,
  themes,
} from "./support/main-stubs.ts";
import { createFakeHost, type FakeHost } from "./support/fake-host.ts";

const ROOT = "#hr-root";
const BTN = `${ROOT} #hr-meta-btn`;
const TAG_INPUT = `${ROOT} #hr-meta-tag-input`;
const SOURCE_INPUT = `${ROOT} #hr-meta-source-input`;
const LINK = `${ROOT} #hr-meta-source-link`;
const SOURCE_CLEAR = `${ROOT} #hr-meta-source-clear`;
const TAGS = `${ROOT} #hr-meta-tags`;

interface MetaWindow {
  location: { href: string; assign?: (url: string) => void };
  __HR_DESKTOP_CTX__?: { bridgeToken?: string };
}

const winOf = (): MetaWindow => (globalThis as unknown as { window: MetaWindow }).window;

const META_URL = "/api/doc/doc.html/meta";

const metaReply = (over: Partial<DocMetaReply> = {}): DocMetaReply => ({
  tags: [],
  sourceUrl: null,
  createdBy: null,
  savedAt: null,
  ...over,
});

/** `happy` plus the `/meta` route the panel asks for — `over` is the meta reply. */
const respondOf = (over: Partial<DocMetaReply>): ((url: string) => Response) => {
  const reply = metaReply(over);
  return (url) => {
    if (url === META_URL) return jsonOf(reply);
    if (url === "/api/theme") return jsonOf(themes);
    if (url.startsWith("/api/theme/")) return textOf(CSS);
    if (url.endsWith("/model")) return jsonOf(model);
    if (url.endsWith("/outline")) return jsonOf(outline);
    if (url.endsWith("/annotations")) return jsonOf({ annotations: [], lost: [] });
    return textOf(ARTICLE);
  };
};

interface Rig {
  readonly fake: FakeHost;
  readonly posts: () => readonly (typeof stubs.requests)[number][];
}

const bootedPanel = async (meta: Partial<DocMetaReply>): Promise<Rig> => {
  install("doc.html", "http://x/?doc=doc.html", respondOf(meta));
  const fake = createFakeHost();
  const { bootWith, createHttpIo } = await import("../src/main.ts");
  bootWith({
    docId: "doc.html",
    themes: { themes: ["atelier-editorial"], default: "atelier-editorial" },
    documentHtml: ARTICLE,
    io: createHttpIo(),
    host: fake.host,
  });
  await flush();
  return { fake, posts: () => stubs.requests.filter((r) => r.method === "POST") };
};

const openPanel = async (fake: FakeHost): Promise<void> => {
  fake.fire(BTN, "click", {});
  await flush();
};

const chipTarget = (tag: string): TargetLike => ({
  closest: (selector: string) =>
    selector === "[data-hr-meta-tag]" ? { getAttribute: () => tag } : null,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("main-meta · meta io through createHttpIo", () => {
  it("should GET /api/doc/<id>/meta when the panel opens", async () => {
    const { fake } = await bootedPanel({ tags: ["甲"] });
    await openPanel(fake);
    expect(stubs.fetched).toContain(META_URL);
  });

  it("should POST delta bodies with the CSRF header — add, remove, source, clear", async () => {
    const { fake, posts } = await bootedPanel({ tags: ["旧"] });
    await openPanel(fake);

    fake.fire(TAG_INPUT, "keydown", { key: "Enter", value: "新" });
    await flush();
    expect(posts().at(-1)?.url).toBe(META_URL);
    expect(JSON.parse(String(posts().at(-1)?.body))).toEqual({ addTags: ["新"] });
    expect(posts().at(-1)?.headers["x-hr-csrf"]).toBe("1");

    fake.fire(TAGS, "click", chipTarget("旧"));
    await flush();
    expect(JSON.parse(String(posts().at(-1)?.body))).toEqual({ removeTags: ["旧"] });
    expect(posts().at(-1)?.headers["x-hr-csrf"]).toBe("1");

    fake.fire(SOURCE_INPUT, "keydown", { key: "Enter", value: "https://example.com/s" });
    await flush();
    expect(JSON.parse(String(posts().at(-1)?.body))).toEqual({
      sourceUrl: "https://example.com/s",
    });

    fake.fire(SOURCE_CLEAR, "click", {});
    await flush();
    expect(JSON.parse(String(posts().at(-1)?.body))).toEqual({ sourceUrl: null });

    // No write ever carries a full `tags` list.
    for (const req of posts()) {
      const body = JSON.parse(String(req.body)) as Record<string, unknown>;
      expect("tags" in body).toBe(false);
    }
  });
});

describe("main-meta · openExternal (desktop bridge)", () => {
  /** Boot the app against a given desktop ctx — mirrors the shell's init_script ordering. */
  const bootWithCtx = async (
    ctx: { bridgeToken?: string } | undefined,
    sourceUrl: string,
  ): Promise<{ fake: FakeHost; assign: ReturnType<typeof vi.fn> }> => {
    installGlobals("doc.html", "http://x/?doc=doc.html");
    if (ctx !== undefined) winOf().__HR_DESKTOP_CTX__ = ctx;
    const assign = vi.fn();
    winOf().location.assign = assign;
    const fake = createFakeHost();
    const { bootWith, createHttpIo } = await import("../src/main.ts");
    const respond = respondOf({ sourceUrl });
    vi.stubGlobal("fetch", (url: string) => {
      stubs.fetched.push(url);
      return Promise.resolve(respond(url));
    });
    bootWith({
      docId: "doc.html",
      themes: { themes: ["atelier-editorial"], default: "atelier-editorial" },
      documentHtml: ARTICLE,
      io: createHttpIo(),
      host: fake.host,
    });
    await openPanel(fake);
    return { fake, assign };
  };

  const clickLink = (fake: FakeHost): { prevented: () => number } => {
    let prevented = 0;
    fake.fire(LINK, "click", {
      preventDefault: () => {
        prevented += 1;
      },
    });
    return { prevented: () => prevented };
  };

  it("should route the source link click through /open-external with the bridge token", async () => {
    const { fake, assign } = await bootWithCtx(
      { bridgeToken: "tk 1" },
      "https://example.com/src?a=1",
    );
    const { prevented } = clickLink(fake);
    expect(assign).toHaveBeenCalledWith(
      `http://hr-desktop.local/open-external?url=${encodeURIComponent("https://example.com/src?a=1")}&t=${encodeURIComponent("tk 1")}`,
    );
    expect(prevented()).toBe(1);
  });

  it("should read the bridge token lazily — the real shell injects it empty and assigns it after load", async () => {
    // The real order: init_script injects `__HR_DESKTOP_CTX__` with bridgeToken:""
    // at document start; the PageLoadEvent::Finished eval assigns the real token
    // only after boot deps are already built.
    const ctx: { bridgeToken?: string } = { bridgeToken: "" };
    const { fake, assign } = await bootWithCtx(ctx, "https://example.com/src");
    ctx.bridgeToken = "tk-late";
    const { prevented } = clickLink(fake);
    expect(assign).toHaveBeenCalledWith(
      `http://hr-desktop.local/open-external?url=${encodeURIComponent("https://example.com/src")}&t=${encodeURIComponent("tk-late")}`,
    );
    expect(prevented()).toBe(1);
  });

  it("should preventDefault but not navigate when the token is still empty at click time", async () => {
    const { fake, assign } = await bootWithCtx({ bridgeToken: "" }, "https://example.com/src");
    const { prevented } = clickLink(fake);
    // Inside the shell a _blank click silently fails — it must still be
    // prevented; only the bridge navigation is skipped while the token is empty.
    expect(prevented()).toBe(1);
    expect(assign).not.toHaveBeenCalled();
  });

  it("should treat a ctx without bridgeToken the same as an empty one", async () => {
    const { fake, assign } = await bootWithCtx({}, "https://example.com/src");
    const { prevented } = clickLink(fake);
    expect(prevented()).toBe(1);
    expect(assign).not.toHaveBeenCalled();
  });

  it("should keep the plain _blank default in a browser (no bridge token, no assign)", async () => {
    const assign = vi.fn();
    const { fake } = await bootedPanel({ sourceUrl: "https://example.com/src" });
    winOf().location.assign = assign;
    await openPanel(fake);
    let prevented = 0;
    fake.fire(LINK, "click", {
      preventDefault: () => {
        prevented += 1;
      },
    });
    expect(assign).not.toHaveBeenCalled();
    expect(prevented).toBe(0);
  });
});
