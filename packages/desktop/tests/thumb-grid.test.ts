// Thumbnail grid view: per-workspace toggle persistence, tree-order grouping,
// open parity with the file tree, hostile-name safety, img lifecycle, doc.changed
// refresh, the 1000-card page cap, and the .hreader/ exclusion.
import { describe, expect, it } from "vitest";
import type { Element, HTMLElement, KeyboardEvent } from "happy-dom";

import { assertNoElementsFromData } from "../../../tests/adversarial/no-elements-from-data.ts";
import { createSandbox, mustGet } from "./harness.ts";
import type { HrdWindow, Sandbox, TreeNode } from "./harness.ts";

const VIEW_KEY = "hrd_tree_view_/tmp/ws";

type SandboxOptions = Parameters<typeof createSandbox>[0];

function panel(s: Sandbox): Element {
  return mustGet(s.document, "#hr-files-panel");
}

function cards(s: Sandbox): Element[] {
  return [...panel(s).querySelectorAll(".hrd-thumb-card")];
}

function cardDocs(s: Sandbox): (string | null)[] {
  return cards(s).map((c) => c.getAttribute("data-hrd-file"));
}

function cardImg(card: Element): Element {
  const img = card.querySelector(".hrd-thumb-img");
  if (!img) throw new Error("card is missing .hrd-thumb-img");
  return img;
}

function cardAt(s: Sandbox, index: number): Element {
  const card = cards(s)[index];
  if (!card) throw new Error(`expected a thumbnail card at index ${String(index)}`);
  return card;
}

function gridSandbox(overrides: SandboxOptions = {}): Sandbox {
  const parent = overrides.beforeLoad;
  const beforeLoad = (win: HrdWindow) => {
    win.localStorage.setItem(VIEW_KEY, "grid");
    parent?.(win);
  };
  return createSandbox({ ...overrides, beforeLoad });
}

function pressKeyOn(el: Element, s: Sandbox, key: string): KeyboardEvent {
  const event = new s.window.KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  el.dispatchEvent(event);
  return event;
}

type SseListener = (event: { data?: string | undefined; lastEventId?: string }) => void;

// happy-dom has no EventSource; this stub mirrors the server contract exactly:
// every frame arrives as `message`, with `id:` exposed as lastEventId and the
// event type living inside the JSON payload (frameOf never writes `event:`).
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

function withFakeEventSource(win: HrdWindow): void {
  Object.assign(win, { EventSource: FakeEventSource });
}

// Same ordering the Rust scanner emits: directories first at every level, then
// case-insensitive alpha — so a subfolder's section precedes its parent's files.
const GROUPED_TREE: TreeNode[] = [
  {
    name: "a",
    path: "a",
    kind: "dir",
    children: [
      {
        name: "deep",
        path: "a/deep",
        kind: "dir",
        children: [{ name: "y.html", path: "a/deep/y.html", kind: "file" }],
      },
      { name: "w.html", path: "a/w.html", kind: "file" },
      { name: "x.html", path: "a/x.html", kind: "file" },
    ],
  },
  {
    name: "b",
    path: "b",
    kind: "dir",
    children: [{ name: "z.html", path: "b/z.html", kind: "file" }],
  },
  { name: "root.html", path: "root.html", kind: "file" },
];

describe("view toggle", () => {
  it("should render list and grid buttons with aria-pressed", () => {
    const s = createSandbox();
    s.hrd.renderFilesPanel("");
    const listBtn = mustGet(s.document, '[data-hrd-view="list"]');
    const gridBtn = mustGet(s.document, '[data-hrd-view="grid"]');
    expect(listBtn.getAttribute("aria-pressed")).toBe("true");
    expect(gridBtn.getAttribute("aria-pressed")).toBe("false");
    expect(gridBtn.textContent).toBe("缩略图");
    expect(listBtn.textContent).toBe("列表");
    s.dispose();
  });

  it("should persist the choice per workspace and keep workspaces independent", () => {
    const s = createSandbox({ ctx: { workspace: "/tmp/ws" } });
    s.hrd.renderFilesPanel("");
    (mustGet(s.document, '[data-hrd-view="grid"]') as HTMLElement).click();
    expect(s.window.localStorage.getItem("hrd_tree_view_/tmp/ws")).toBe("grid");
    // A re-render keeps the stored view: the grid replaces the tree rows.
    s.hrd.renderFilesPanel("");
    expect(panel(s).querySelector(".hrd-thumb-card")).not.toBeNull();
    expect(panel(s).querySelector(".hrd-tree-row.file")).toBeNull();
    s.dispose();

    // A different workspace has its own key and stays in list view.
    const other = createSandbox({ ctx: { workspace: "/tmp/other" } });
    other.hrd.renderFilesPanel("");
    expect(other.window.localStorage.getItem("hrd_tree_view_/tmp/other")).toBeNull();
    expect(panel(other).querySelector(".hrd-thumb-card")).toBeNull();
    expect(mustGet(other.document, '[data-hrd-view="list"]').getAttribute("aria-pressed")).toBe(
      "true",
    );
    other.dispose();
  });

  it("should restore the grid view from storage on a fresh load", () => {
    const s = gridSandbox();
    // The bootstrap render already picked up the stored "grid" choice.
    expect(panel(s).querySelector(".hrd-thumb-card")).not.toBeNull();
    expect(mustGet(s.document, '[data-hrd-view="grid"]').getAttribute("aria-pressed")).toBe("true");
    s.dispose();
  });

  it("should fall back to the list view on a corrupt stored value", () => {
    for (const bad of ["banana", "", "GRID", "1", " null", "{}"]) {
      const s = createSandbox({
        beforeLoad: (win) => {
          win.localStorage.setItem(VIEW_KEY, bad);
        },
      });
      s.hrd.renderFilesPanel("");
      expect(
        panel(s).querySelector(".hrd-thumb-card"),
        `stored value ${JSON.stringify(bad)} must not enable grid`,
      ).toBeNull();
      expect(mustGet(s.document, '[data-hrd-view="list"]').getAttribute("aria-pressed")).toBe(
        "true",
      );
      s.dispose();
    }
  });

  it("should switch back to the list view through the same toggle", () => {
    const s = gridSandbox();
    s.hrd.renderFilesPanel("");
    expect(panel(s).querySelector(".hrd-thumb-card")).not.toBeNull();
    (mustGet(s.document, '[data-hrd-view="list"]') as HTMLElement).click();
    expect(s.window.localStorage.getItem(VIEW_KEY)).toBe("list");
    expect(panel(s).querySelector(".hrd-tree-row.file")).not.toBeNull();
    expect(panel(s).querySelector(".hrd-thumb-card")).toBeNull();
    s.dispose();
  });
});

describe("grid order, grouping and open parity", () => {
  it("should lay cards out in tree order grouped by folder", () => {
    const s = gridSandbox({
      ctx: {
        docId: "a/x.html",
        files: ["a/x.html", "a/deep/y.html", "a/w.html", "b/z.html", "root.html"],
        tree: GROUPED_TREE,
      },
    });
    s.hrd.renderFilesPanel("");
    expect(cardDocs(s)).toEqual(["a/deep/y.html", "a/w.html", "a/x.html", "b/z.html", "root.html"]);
    const heads = [...panel(s).querySelectorAll(".hrd-thumb-head")].map((h) => h.textContent);
    expect(heads).toEqual(["a/deep", "a", "b", "根目录"]);
    s.dispose();
  });

  it("should label the workspace-root group and name every section by its header", () => {
    const s = gridSandbox({
      ctx: { docId: "root.html", files: ["a/x.html", "root.html"], tree: GROUPED_TREE },
    });
    s.hrd.renderFilesPanel("");
    const secs = [...panel(s).querySelectorAll("section.hrd-thumb-group")];
    const heads = [...panel(s).querySelectorAll(".hrd-thumb-head")];
    expect(heads.map((h) => h.textContent)).toEqual(["a/deep", "a", "b", "根目录"]);
    for (const head of heads) {
      expect(head.textContent).not.toBe(".");
      expect(head.textContent.trim()).not.toBe("");
    }
    for (const sec of secs) {
      const head = sec.querySelector(".hrd-thumb-head");
      expect(head).not.toBeNull();
      expect(sec.getAttribute("aria-labelledby")).toBe(head?.id ?? "");
      expect(head?.id ?? "").not.toBe("");
    }
    s.dispose();
  });

  it("should highlight the active document's card", () => {
    const s = gridSandbox({
      ctx: { docId: "a/x.html", files: ["a/x.html", "root.html"], tree: GROUPED_TREE },
    });
    s.hrd.renderFilesPanel("");
    const active = mustGet(s.document, ".hrd-thumb-card.active");
    expect(active.getAttribute("data-hrd-file")).toBe("a/x.html");
    expect(panel(s).querySelectorAll(".hrd-thumb-card.active").length).toBe(1);
    s.dispose();
  });

  it("should open a doc through the same navigation as the tree row", () => {
    const ctx = { docId: "root.html", files: ["a/x.html", "root.html"], tree: GROUPED_TREE };
    const inList = createSandbox({ ctx });
    inList.hrd.renderFilesPanel("");
    (mustGet(inList.document, '[data-hrd-file="a/x.html"]') as HTMLElement).click();
    const listHref = inList.window.location.href;
    inList.dispose();

    const s = gridSandbox({ ctx });
    s.hrd.renderFilesPanel("");
    (mustGet(s.document, '.hrd-thumb-card[data-hrd-file="a/x.html"]') as HTMLElement).click();
    expect(s.window.location.href).toBe(listHref);
    expect(s.window.location.href).toBe("http://hr-desktop.local/open?doc=a%2Fx.html&t=test-token");
    s.dispose();
  });

  it("should open the doc on Enter and Space just like a click", () => {
    for (const key of ["Enter", " "]) {
      const s = gridSandbox({
        ctx: { docId: "root.html", files: ["a/x.html", "root.html"], tree: GROUPED_TREE },
      });
      s.hrd.renderFilesPanel("");
      const card = mustGet(s.document, '.hrd-thumb-card[data-hrd-file="a/x.html"]');
      pressKeyOn(card, s, key);
      expect(s.window.location.href).toBe(
        "http://hr-desktop.local/open?doc=a%2Fx.html&t=test-token",
      );
      s.dispose();
    }
  });

  it("should show the document title when the tree node has one", () => {
    const s = gridSandbox({
      ctx: {
        docId: "site/index.html",
        files: ["site/index.html"],
        tree: [
          {
            name: "site",
            path: "site",
            kind: "page-folder",
            title: "My Page & More",
            entry: "site/index.html",
            children: [{ name: "index.html", path: "site/index.html", kind: "file" }],
          },
        ],
      },
    });
    s.hrd.renderFilesPanel("");
    expect(cardDocs(s)).toEqual(["site/index.html"]);
    const card = cardAt(s, 0);
    expect(card.querySelector(".hrd-thumb-title")?.textContent).toBe("My Page & More");
    expect(card.querySelector(".hrd-thumb-path")?.textContent).toBe("site/index.html");
    s.dispose();
  });

  it("should fall back to the file name when the tree node has no title", () => {
    const s = gridSandbox({ ctx: { files: ["plain.html"] } });
    s.hrd.renderFilesPanel("");
    const card = cardAt(s, 0);
    expect(card.querySelector(".hrd-thumb-title")?.textContent).toBe("plain");
    s.dispose();
  });
});

describe("hostile file names", () => {
  const HOSTILE: readonly string[] = [
    "<img src=x onerror=alert(1)>.html",
    'x"><img src=x onerror=alert(1)>.html',
    'a"><svg onload=alert(1)>b.html',
    'q"uote.html',
    "a'b.html",
    "%2e%2e.html",
    "%25.html",
    "a#b?c.html",
    "a?b.html",
    "a#b.html",
    "a%2fb.html",
    "a b c.html",
    " spaced .html",
    "trail .html",
    "👩\u200d💻.html",
    "📚.html",
    "a\u202egnp.html",
    "e\u0301.html",
    "__proto__.html",
    "hasOwnProperty.html",
    "a\nb.html",
    "a\u0007b.html",
  ];

  it.each(HOSTILE.map((name) => [name] as const))(
    "should render %s as literal text with an encoded src",
    (name) => {
      const s = gridSandbox({ ctx: { docId: "", files: [name] } });
      s.hrd.renderFilesPanel("");
      const all = cards(s);
      expect(all.length).toBe(1);
      const card = cardAt(s, 0);
      const label = name.replace(/\.html?$/i, "");
      // The card's text subtree must contain exactly the label and the raw path —
      // no element may spring out of the payload.
      const text = card.querySelector(".hrd-thumb-text");
      if (!text) throw new Error("card is missing .hrd-thumb-text");
      assertNoElementsFromData(text, [label, name]);
      const img = cardImg(card);
      expect(img.getAttribute("src")).toBe("/api/doc/" + encodeURIComponent(name) + "/thumb");
      s.dispose();
    },
  );

  it("should encode a nested doc path into a single route segment", () => {
    const s = gridSandbox({
      ctx: {
        files: ["a/x.html"],
        tree: [
          {
            name: "a",
            path: "a",
            kind: "dir",
            children: [{ name: "x.html", path: "a/x.html", kind: "file" }],
          },
        ],
      },
    });
    s.hrd.renderFilesPanel("");
    const img = cardImg(cardAt(s, 0));
    expect(img.getAttribute("src")).toBe("/api/doc/a%2Fx.html/thumb");
    s.dispose();
  });
});

describe("thumbnail load states", () => {
  it("should show a placeholder until the img loads, then reveal it", () => {
    const s = gridSandbox({ ctx: { files: ["a.html"] } });
    s.hrd.renderFilesPanel("");
    const card = cardAt(s, 0);
    const media = card.querySelector(".hrd-thumb-media");
    if (!media) throw new Error("card is missing .hrd-thumb-media");
    expect(media.querySelector(".hrd-thumb-ph")).not.toBeNull();
    expect(media.classList.contains("is-ok")).toBe(false);
    cardImg(card).dispatchEvent(new s.window.Event("load"));
    expect(media.classList.contains("is-ok")).toBe(true);
    expect(media.classList.contains("is-err")).toBe(false);
    s.dispose();
  });

  it("should swap in a generic placeholder with a tooltip on error", () => {
    const s = gridSandbox({ ctx: { files: ["a.html"] } });
    s.hrd.renderFilesPanel("");
    const card = cardAt(s, 0);
    const media = card.querySelector(".hrd-thumb-media");
    if (!media) throw new Error("card is missing .hrd-thumb-media");
    const ph = media.querySelector(".hrd-thumb-ph");
    if (!ph) throw new Error("media is missing .hrd-thumb-ph");
    cardImg(card).dispatchEvent(new s.window.Event("error"));
    expect(media.classList.contains("is-err")).toBe(true);
    expect(ph.getAttribute("title")).toBe("缩略图暂时无法生成");
    // The placeholder is aria-hidden, so the failure copy must also land in the
    // visually-hidden span for assistive tech.
    const sr = media.querySelector(".hrd-thumb-sr");
    if (!sr) throw new Error("media is missing .hrd-thumb-sr");
    expect(sr.textContent).toBe("缩略图暂时无法生成");
    // No raw error detail leaks into the card text.
    const text = card.querySelector(".hrd-thumb-text");
    if (!text) throw new Error("card is missing .hrd-thumb-text");
    assertNoElementsFromData(text, ["a", "a.html"]);
    s.dispose();
  });

  it("should clear the accessible failure text when the image loads", () => {
    const s = gridSandbox({ ctx: { files: ["a.html"] } });
    s.hrd.renderFilesPanel("");
    const card = cardAt(s, 0);
    const media = card.querySelector(".hrd-thumb-media");
    if (!media) throw new Error("card is missing .hrd-thumb-media");
    const sr = media.querySelector(".hrd-thumb-sr");
    if (!sr) throw new Error("media is missing .hrd-thumb-sr");
    cardImg(card).dispatchEvent(new s.window.Event("error"));
    expect(sr.textContent).toBe("缩略图暂时无法生成");
    cardImg(card).dispatchEvent(new s.window.Event("load"));
    expect(sr.textContent).toBe("");
    s.dispose();
  });
});

describe("doc.changed refresh", () => {
  it("should update only the changed document's img src", () => {
    const s = gridSandbox({ ctx: { files: ["a.html", "b.html"] } });
    s.hrd.renderFilesPanel("");
    const cardA = cardAt(s, 0);
    const cardB = cardAt(s, 1);
    const srcB = cardImg(cardB).getAttribute("src");
    s.hrd.applyDocChanged({ docId: "a.html", revision: "rev1" });
    const srcA = cardImg(cardA).getAttribute("src");
    expect(srcA).not.toBe("/api/doc/a.html/thumb");
    expect(srcA ?? "").toContain("/api/doc/a.html/thumb?v=");
    expect(cardImg(cardB).getAttribute("src")).toBe(srcB);
    s.dispose();
  });

  it("should keep changing the src on repeated events", () => {
    const s = gridSandbox({ ctx: { files: ["a.html"] } });
    s.hrd.renderFilesPanel("");
    const img = cardImg(cardAt(s, 0));
    s.hrd.applyDocChanged({ docId: "a.html" });
    const first = img.getAttribute("src");
    s.hrd.applyDocChanged({ docId: "a.html" });
    const second = img.getAttribute("src");
    expect(first).not.toBe(second);
    expect(second ?? "").toContain("/api/doc/a.html/thumb?v=");
    s.dispose();
  });

  it("should ignore events for documents without a card", () => {
    const s = gridSandbox({ ctx: { files: ["a.html"] } });
    s.hrd.renderFilesPanel("");
    const img = cardImg(cardAt(s, 0));
    s.hrd.applyDocChanged({ docId: "ghost.html", revision: "x" });
    expect(img.getAttribute("src")).toBe("/api/doc/a.html/thumb");
    s.hrd.applyDocChanged({});
    s.hrd.applyDocChanged("nope");
    expect(img.getAttribute("src")).toBe("/api/doc/a.html/thumb");
    s.dispose();
  });
});

describe("SSE refresh channel", () => {
  it("should refresh only the active document's card on a doc.changed frame", () => {
    FakeEventSource.instances = [];
    const s = gridSandbox({
      ctx: { docId: "a.html", files: ["a.html", "b.html"] },
      beforeLoad: withFakeEventSource,
    });
    s.hrd.renderFilesPanel("");
    const es = FakeEventSource.instances[0];
    expect(es?.url).toBe("/api/events");
    const imgA = cardImg(cardAt(s, 0));
    const imgB = cardImg(cardAt(s, 1));
    const srcB = imgB.getAttribute("src");
    es?.emitServerFrame(1, { type: "doc.changed", docId: "a.html", revision: "abc" });
    expect(imgA.getAttribute("src") ?? "").toContain("/api/doc/a.html/thumb?v=");
    expect(imgB.getAttribute("src")).toBe(srcB);
    s.dispose();
  });

  it("should refresh a non-active document's card on a library.changed frame", () => {
    FakeEventSource.instances = [];
    const s = gridSandbox({
      ctx: { docId: "a.html", files: ["a.html", "b.html"] },
      beforeLoad: withFakeEventSource,
    });
    s.hrd.renderFilesPanel("");
    const es = FakeEventSource.instances[0];
    const imgA = cardImg(cardAt(s, 0));
    const imgB = cardImg(cardAt(s, 1));
    const srcA = imgA.getAttribute("src");
    es?.emitServerFrame(2, { type: "library.changed", path: "b.html" });
    expect(imgB.getAttribute("src") ?? "").toContain("/api/doc/b.html/thumb?v=");
    expect(imgA.getAttribute("src")).toBe(srcA);
    s.dispose();
  });

  it("should ignore malformed frames and unknown event types", () => {
    FakeEventSource.instances = [];
    const s = gridSandbox({
      ctx: { files: ["a.html"] },
      beforeLoad: withFakeEventSource,
    });
    s.hrd.renderFilesPanel("");
    const es = FakeEventSource.instances[0];
    const img = cardImg(cardAt(s, 0));
    es?.emit("message", { data: "not json" });
    es?.emit("message", { data: undefined });
    es?.emitServerFrame(3, {});
    es?.emitServerFrame(4, { type: "doc.changed" });
    es?.emitServerFrame(5, { type: "doc.changed", docId: 42 });
    es?.emitServerFrame(6, { type: "library.changed", path: null });
    es?.emitServerFrame(7, { type: "doc.reloaded", docId: "a.html" });
    es?.emitServerFrame(8, { docId: "a.html" });
    expect(img.getAttribute("src")).toBe("/api/doc/a.html/thumb");
    s.dispose();
  });

  it("should not open the channel while the list view is shown", () => {
    FakeEventSource.instances = [];
    const s = createSandbox({
      ctx: { files: ["a.html"] },
      beforeLoad: withFakeEventSource,
    });
    s.hrd.renderFilesPanel("");
    expect(FakeEventSource.instances.length).toBe(0);
    s.hrd.setTreeView("grid");
    s.hrd.renderFilesPanel("");
    expect(FakeEventSource.instances.length).toBe(1);
    s.dispose();
  });

  it("should close the channel when switching back to the list view", () => {
    FakeEventSource.instances = [];
    const s = gridSandbox({
      ctx: { files: ["a.html"] },
      beforeLoad: withFakeEventSource,
    });
    s.hrd.renderFilesPanel("");
    const es = FakeEventSource.instances[0];
    expect(es?.closed).toBe(false);
    s.hrd.setTreeView("list");
    s.hrd.renderFilesPanel("");
    expect(es?.closed).toBe(true);
    s.dispose();
  });

  it("should close the channel when the files panel unmounts", () => {
    FakeEventSource.instances = [];
    const s = gridSandbox({
      ctx: { files: ["a.html"] },
      beforeLoad: withFakeEventSource,
    });
    s.hrd.renderFilesPanel("");
    const es = FakeEventSource.instances[0];
    expect(es?.closed).toBe(false);
    panel(s).remove();
    s.hrd.renderFilesPanel("");
    expect(es?.closed).toBe(true);
    s.dispose();
  });

  it("should close the channel when the sidebar hides the files tab", () => {
    FakeEventSource.instances = [];
    const s = gridSandbox({
      ctx: { files: ["a.html"] },
      beforeLoad: withFakeEventSource,
    });
    s.hrd.renderFilesPanel("");
    const es = FakeEventSource.instances[0];
    s.hrd.setSidebarMode("toc");
    expect(es?.closed).toBe(true);
    s.dispose();
  });

  it("should not double-open the channel on repeated grid renders", () => {
    FakeEventSource.instances = [];
    const s = gridSandbox({
      ctx: { files: ["a.html"] },
      beforeLoad: withFakeEventSource,
    });
    s.hrd.renderFilesPanel("");
    s.hrd.renderFilesPanel("");
    expect(FakeEventSource.instances.length).toBe(1);
    s.dispose();
  });
});

describe("scale cap", () => {
  it("should render at most 1000 cards and page the rest via the more button", () => {
    const files = Array.from({ length: 2500 }, (_, i) => `doc-${String(i).padStart(4, "0")}.html`);
    const s = gridSandbox({ ctx: { docId: "", files } });
    s.hrd.renderFilesPanel("");
    expect(cards(s).length).toBe(1000);
    const more = mustGet(s.document, "[data-hrd-thumb-more]") as HTMLElement;
    expect(more.textContent).toBe("还有 1500 个文档");
    more.click();
    expect(cards(s).length).toBe(2000);
    const more2 = mustGet(s.document, "[data-hrd-thumb-more]") as HTMLElement;
    expect(more2.textContent).toBe("还有 500 个文档");
    more2.click();
    expect(cards(s).length).toBe(2500);
    expect(panel(s).querySelector("[data-hrd-thumb-more]")).toBeNull();
    s.dispose();
  });
});

describe(".hreader exclusion", () => {
  it("should render no card for paths under .hreader/", () => {
    const s = gridSandbox({
      ctx: {
        files: [".hreader/internal.html", "a.html"],
        tree: [
          {
            name: ".hreader",
            path: ".hreader",
            kind: "dir",
            children: [{ name: "internal.html", path: ".hreader/internal.html", kind: "file" }],
          },
          { name: "a.html", path: "a.html", kind: "file" },
        ],
      },
    });
    s.hrd.renderFilesPanel("");
    expect(cardDocs(s)).toEqual(["a.html"]);
    for (const img of Array.from(panel(s).querySelectorAll(".hrd-thumb-img"))) {
      expect(img.getAttribute("src") ?? "").not.toContain(".hreader");
    }
    s.dispose();
  });

  it("should skip .hreader entries coming through the files fallback", () => {
    const s = gridSandbox({ ctx: { files: [".hreader/x.html", "b.html"], tree: [] } });
    s.hrd.renderFilesPanel("");
    expect(cardDocs(s)).toEqual(["b.html"]);
    s.dispose();
  });
});
