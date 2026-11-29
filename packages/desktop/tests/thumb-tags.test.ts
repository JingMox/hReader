// Card tag chips in the thumbnail grid: lazy meta fetch gated on card
// visibility (injectable IntersectionObserver), 3-chips-plus-"+N" rendering with
// textContent only, doc.meta SSE refetch for the matching rendered card, silent
// empty render on fetch failure, and the G52 Map-based frame dispatch that
// ignores prototype-named event types.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Element } from "happy-dom";

import { assertNoElementsFromData } from "../../../tests/adversarial/no-elements-from-data.ts";
import { XSS_PAYLOADS } from "../../../tests/adversarial/xss.ts";
import { createSandbox, mustGet } from "./harness.ts";
import type { HrdWindow, Sandbox, TreeNode } from "./harness.ts";

const VIEW_KEY = "hrd_tree_view_/tmp/ws";

const metaBody = (tags: readonly string[]): Record<string, unknown> => ({
  tags: [...tags],
  sourceUrl: null,
  createdBy: null,
  savedAt: null,
});

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

/** URL → status/body table; every call is recorded for counting and init assertions. */
const metaFetch = (
  s: Sandbox,
  table: Record<string, { status: number; body: unknown }>,
): { mock: ReturnType<typeof vi.fn>; calls: FetchCall[] } => {
  const calls: FetchCall[] = [];
  const mock = vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const hit = table[url];
    if (hit === undefined) {
      return Promise.resolve(new s.window.Response(JSON.stringify(metaBody([])), { status: 200 }));
    }
    return Promise.resolve(new s.window.Response(JSON.stringify(hit.body), { status: hit.status }));
  });
  Object.assign(s.window, { fetch: mock });
  return { mock, calls };
};

interface TagEntry {
  target: Element;
  isIntersecting: boolean;
}

// happy-dom's IntersectionObserver never fires (no layout engine): the product
// code accepts `window.__hrdTagObserver` as the observer constructor so tests
// decide when a card "becomes visible".
class FakeTagObserver {
  static instances: FakeTagObserver[] = [];
  readonly observed = new Set<Element>();
  private readonly cb: (entries: TagEntry[]) => void;
  constructor(cb: (entries: TagEntry[]) => void) {
    this.cb = cb;
    FakeTagObserver.instances.push(this);
  }
  observe(el: Element): void {
    this.observed.add(el);
  }
  unobserve(el: Element): void {
    this.observed.delete(el);
  }
  disconnect(): void {
    this.observed.clear();
  }
  intersect(el: Element, on = true): void {
    this.cb([{ target: el, isIntersecting: on }]);
  }
}

type SseListener = (event: { data?: string | undefined; lastEventId?: string }) => void;

// Same frame contract as the server: every frame lands as `message` and the
// event type lives inside the JSON payload.
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  closed = false;
  private readonly listeners = new Map<string, SseListener[]>();
  constructor(
    public readonly url: string,
    public readonly opts: unknown,
  ) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: SseListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: SseListener): void {
    const list = this.listeners.get(type) ?? [];
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  close(): void {
    this.closed = true;
  }
  emit(type: string, event: { data?: string | undefined; lastEventId?: string }): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  emitServerFrame(id: number, payload: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify(payload), lastEventId: String(id) });
  }
}

const withFakes = (win: HrdWindow): void => {
  Object.assign(win, {
    EventSource: FakeEventSource,
    __hrdTagObserver: FakeTagObserver,
  });
};

type SandboxOptions = Parameters<typeof createSandbox>[0];

const tagSandbox = (overrides: SandboxOptions = {}): Sandbox => {
  const parent = overrides.beforeLoad;
  const beforeLoad = (win: HrdWindow): void => {
    win.localStorage.setItem(VIEW_KEY, "grid");
    withFakes(win);
    parent?.(win);
  };
  return createSandbox({ ...overrides, beforeLoad });
};

const panel = (s: Sandbox): Element => mustGet(s.document, "#hr-files-panel");

const cards = (s: Sandbox): Element[] => [...panel(s).querySelectorAll(".hrd-thumb-card")];

const tagChips = (card: Element): Element[] => [...card.querySelectorAll(".hrd-thumb-tag")];

const mustIndex = (list: readonly Element[], i: number): Element => {
  const el = list[i];
  if (el === undefined) throw new Error(`no element at index ${String(i)}`);
  return el;
};

const cardAt = (s: Sandbox, i: number): Element => mustIndex(cards(s), i);

const tagHost = (card: Element): Element => {
  const host = card.querySelector(".hrd-thumb-tags");
  if (!host) throw new Error("card is missing .hrd-thumb-tags");
  return host;
};

// Each renderThumbGrid builds a fresh observer over the new card set — the
// live one is always the most recently constructed instance.
const observer = (): FakeTagObserver => {
  const inst = FakeTagObserver.instances[FakeTagObserver.instances.length - 1];
  if (!inst) throw new Error("no tag observer was created");
  return inst;
};

const source = (): FakeEventSource => {
  const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
  if (!es) throw new Error("no EventSource was created");
  return es;
};

/** Let the fetch promise chain settle (microtask hops + one macrotask). */
const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
  FakeTagObserver.instances = [];
  FakeEventSource.instances = [];
});

describe("lazy tag fetching", () => {
  it("should observe every rendered card and fetch only for visible ones", async () => {
    const s = tagSandbox({ ctx: { files: ["a.html", "b.html", "c.html"] } });
    const { calls } = metaFetch(s, {
      "/api/doc/a.html/meta": { status: 200, body: metaBody(["ta"]) },
    });
    s.hrd.renderFilesPanel("");

    const obs = observer();
    const all = cards(s);
    expect(obs.observed.size).toBe(3);
    expect(calls.length).toBe(0);

    obs.intersect(mustIndex(all, 0));
    expect(calls.length).toBe(1);
    expect(calls[0]?.url).toBe("/api/doc/a.html/meta");
    expect(calls[0]?.init?.credentials).toBe("same-origin");
    await vi.waitFor(() => {
      expect(tagChips(mustIndex(all, 0)).length).toBe(1);
    });
    obs.intersect(mustIndex(all, 2));
    expect(calls.length).toBe(2);
    expect(calls[1]?.url).toBe("/api/doc/c.html/meta");
    // Card b stayed out of view — still no request for it.
    await flush();
    expect(calls.length).toBe(2);
    s.dispose();
  });

  it("should fetch at most once per card per render", async () => {
    const s = tagSandbox({ ctx: { files: ["a.html"] } });
    const { calls } = metaFetch(s, {
      "/api/doc/a.html/meta": { status: 200, body: metaBody(["x"]) },
    });
    s.hrd.renderFilesPanel("");
    const card = cardAt(s, 0);
    observer().intersect(card);
    observer().intersect(card);
    await flush();
    expect(calls.length).toBe(1);

    // A re-render creates fresh cards that may fetch again.
    s.hrd.renderFilesPanel("");
    const fresh = cardAt(s, 0);
    expect(fresh === card).toBe(false);
    observer().intersect(fresh);
    await flush();
    expect(calls.length).toBe(2);
    s.dispose();
  });

  it("should encode a nested docId into a single route segment", async () => {
    const s = tagSandbox({
      ctx: {
        files: ["a/b.html"],
        tree: [
          {
            name: "a",
            path: "a",
            kind: "dir",
            children: [{ name: "b.html", path: "a/b.html", kind: "file" }],
          },
        ] satisfies TreeNode[],
      },
    });
    const { calls } = metaFetch(s, {});
    s.hrd.renderFilesPanel("");
    observer().intersect(cardAt(s, 0));
    await flush();
    expect(calls.length).toBe(1);
    expect(calls[0]?.url).toBe("/api/doc/a%2Fb.html/meta");
    s.dispose();
  });
});

describe("tag chips", () => {
  it("should render three chips plus a +N overflow chip for five tags", async () => {
    const s = tagSandbox({ ctx: { files: ["a.html"] } });
    metaFetch(s, {
      "/api/doc/a.html/meta": {
        status: 200,
        body: metaBody(["alpha", "beta", "gamma", "delta", "epsilon"]),
      },
    });
    s.hrd.renderFilesPanel("");
    const card = cardAt(s, 0);
    observer().intersect(card);
    await vi.waitFor(() => {
      expect(tagChips(card).length).toBe(4);
    });
    expect(tagChips(card).map((c) => c.textContent)).toEqual(["alpha", "beta", "gamma", "+2"]);
    const more = card.querySelector(".hrd-thumb-tag-more");
    expect(more?.textContent).toBe("+2");
    s.dispose();
  });

  it("should render exactly three chips and no overflow for three tags", async () => {
    const s = tagSandbox({ ctx: { files: ["a.html"] } });
    metaFetch(s, {
      "/api/doc/a.html/meta": { status: 200, body: metaBody(["一", "二", "三"]) },
    });
    s.hrd.renderFilesPanel("");
    const card = cardAt(s, 0);
    observer().intersect(card);
    await vi.waitFor(() => {
      expect(tagChips(card).length).toBe(3);
    });
    expect(card.querySelector(".hrd-thumb-tag-more")).toBeNull();
    s.dispose();
  });

  it("should render no chips for a doc with empty or missing tags", async () => {
    const s = tagSandbox({ ctx: { files: ["a.html"] } });
    metaFetch(s, {
      "/api/doc/a.html/meta": { status: 200, body: metaBody([]) },
    });
    s.hrd.renderFilesPanel("");
    const card = cardAt(s, 0);
    observer().intersect(card);
    await flush();
    expect(tagChips(card).length).toBe(0);
    s.dispose();
  });

  it("should render every XSS payload as literal text", async () => {
    for (const payload of XSS_PAYLOADS) {
      const s = tagSandbox({ ctx: { files: ["a.html"] } });
      metaFetch(s, {
        "/api/doc/a.html/meta": { status: 200, body: metaBody([payload.payload]) },
      });
      s.hrd.renderFilesPanel("");
      const card = cardAt(s, 0);
      observer().intersect(card);
      await vi.waitFor(() => {
        expect(tagChips(card).length).toBe(1);
      });
      // The chip subtree must contain exactly the payload as one text node —
      // no element may spring out of it.
      assertNoElementsFromData(tagHost(card), [payload.payload]);
      s.dispose();
    }
  });

  it("should show no tags and no error when the fetch fails", async () => {
    const s = tagSandbox({ ctx: { files: ["a.html"] } });
    const { calls } = metaFetch(s, {
      "/api/doc/a.html/meta": { status: 500, body: { message: "boom" } },
    });
    s.hrd.renderFilesPanel("");
    const card = cardAt(s, 0);
    observer().intersect(card);
    await flush();
    expect(calls.length).toBe(1);
    expect(tagChips(card).length).toBe(0);
    assertNoElementsFromData(tagHost(card), []);
    s.dispose();
  });

  it("should show no tags when fetch rejects outright", async () => {
    const s = tagSandbox({ ctx: { files: ["a.html"] } });
    Object.assign(s.window, {
      fetch: vi.fn(() => Promise.reject(new Error("offline"))),
    });
    s.hrd.renderFilesPanel("");
    const card = cardAt(s, 0);
    observer().intersect(card);
    await flush();
    expect(tagChips(card).length).toBe(0);
    s.dispose();
  });
});

describe("doc.meta refetch", () => {
  it("should refetch only the card named by a doc.meta frame", async () => {
    const s = tagSandbox({ ctx: { docId: "a.html", files: ["a.html", "b.html"] } });
    const { calls } = metaFetch(s, {
      "/api/doc/a.html/meta": { status: 200, body: metaBody(["old-a"]) },
      "/api/doc/b.html/meta": { status: 200, body: metaBody(["old-b"]) },
    });
    s.hrd.renderFilesPanel("");
    const obs = observer();
    const cardA = cardAt(s, 0);
    const cardB = cardAt(s, 1);
    obs.intersect(cardA);
    obs.intersect(cardB);
    await vi.waitFor(() => {
      expect(tagChips(cardA).length).toBe(1);
      expect(tagChips(cardB).length).toBe(1);
    });
    calls.length = 0;

    source().emitServerFrame(9, { type: "doc.meta", docId: "a.html" });
    expect(calls.length).toBe(1);
    expect(calls[0]?.url).toBe("/api/doc/a.html/meta");
    await flush();
    expect(tagChips(cardB).map((c) => c.textContent)).toEqual(["old-b"]);
    s.dispose();
  });

  it("should refetch tags even when the card never became visible", async () => {
    const s = tagSandbox({ ctx: { files: ["a.html"] } });
    const { calls } = metaFetch(s, {
      "/api/doc/a.html/meta": { status: 200, body: metaBody(["fresh"]) },
    });
    s.hrd.renderFilesPanel("");
    source().emitServerFrame(1, { type: "doc.meta", docId: "a.html" });
    expect(calls.length).toBe(1);
    await vi.waitFor(() => {
      expect(tagChips(cardAt(s, 0)).length).toBe(1);
    });
    s.dispose();
  });

  it("should ignore doc.meta frames whose docId has no rendered card", async () => {
    const s = tagSandbox({ ctx: { files: ["a.html"] } });
    const { calls } = metaFetch(s, {});
    s.hrd.renderFilesPanel("");
    source().emitServerFrame(2, { type: "doc.meta", docId: "ghost.html" });
    source().emitServerFrame(3, { type: "doc.meta" });
    source().emitServerFrame(4, { type: "doc.meta", docId: 42 });
    await flush();
    expect(calls.length).toBe(0);
    s.dispose();
  });
});

describe("frame dispatch hardening (G52)", () => {
  it("should ignore frames whose type is a prototype-named key", async () => {
    const s = tagSandbox({ ctx: { docId: "a.html", files: ["a.html", "b.html"] } });
    const { calls } = metaFetch(s, {});
    s.hrd.renderFilesPanel("");
    const imgA = cardAt(s, 0).querySelector(".hrd-thumb-img");
    const es = source();
    for (const type of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
      es.emitServerFrame(1, { type, docId: "a.html", path: "b.html" });
    }
    es.emitServerFrame(2, { type: 42, docId: "a.html" });
    es.emitServerFrame(3, { type: { toString: () => "doc.changed" }, docId: "a.html" });
    await flush();
    expect(calls.length).toBe(0);
    expect(imgA?.getAttribute("src")).toBe("/api/doc/a.html/thumb");
    s.dispose();
  });

  it("should ignore events delivered under a non-message type", async () => {
    const s = tagSandbox({ ctx: { files: ["a.html"] } });
    const { calls } = metaFetch(s, {});
    s.hrd.renderFilesPanel("");
    const es = source();
    // A real server never emits named events — only `message` frames count.
    es.emit("doc.changed", { data: JSON.stringify({ docId: "a.html" }) });
    es.emit("doc.meta", { data: JSON.stringify({ docId: "a.html" }) });
    await flush();
    expect(calls.length).toBe(0);
    const img = cardAt(s, 0).querySelector(".hrd-thumb-img");
    expect(img?.getAttribute("src")).toBe("/api/doc/a.html/thumb");
    s.dispose();
  });
});
