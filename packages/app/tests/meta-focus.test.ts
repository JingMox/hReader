// This layer covers the meta panel's focus lifecycle — the same #54 semantics as the
// search panel, generalized to every focusable inside the panel: a hidden element must
// never keep DOM focus. The rig drives the real `createDomHost` + `createStore` against
// the fake document's focus scope, so `doc.activeElement` is the same truth a browser
// would report — including a chip × or the source link holding focus at close.

import { describe, expect, it } from "vitest";

import { createDomHost } from "../src/dom.ts";
import type { DocMetaReply } from "../src/guard.ts";
import { intentOf } from "../src/keys.ts";
import { createStore, type Store } from "../src/store.ts";
import { mountMeta } from "../src/widgets/meta.ts";
import { createFakeDocument, type FakeDocument, type FakeElement } from "./support/fake-dom.ts";
import { stateOf } from "./support/fake-host.ts";

const ROOT = "#hr-root";
const PANEL = `${ROOT} #hr-meta-panel`;
const TAG_INPUT = `${ROOT} #hr-meta-tag-input`;
const SOURCE_INPUT = `${ROOT} #hr-meta-source-input`;
const LINK = `${ROOT} #hr-meta-source-link`;
const FOCUSABLES = `${PANEL} input, ${PANEL} button, ${PANEL} a`;

const REPLY: DocMetaReply = {
  tags: ["园艺"],
  sourceUrl: "https://example.com/m",
  createdBy: null,
  savedAt: null,
};

interface Rig {
  readonly doc: FakeDocument;
  readonly store: Store;
  readonly panel: FakeElement;
  readonly tagInput: FakeElement;
  readonly sourceInput: FakeElement;
  readonly link: FakeElement;
  readonly chip: FakeElement;
}

const mountPanel = (
  post: (body: Readonly<Record<string, unknown>>) => Promise<DocMetaReply> = () =>
    Promise.resolve(REPLY),
): Rig => {
  const doc = createFakeDocument();
  const panel = doc.element("div");
  panel.setAttribute("hidden", "");
  const tagInput = doc.element("input");
  const sourceInput = doc.element("input");
  const link = doc.element("a");
  const chip = doc.element("button");
  const parts: readonly (readonly [string, FakeElement])[] = [
    [ROOT, doc.element("div")],
    [PANEL, panel],
    [`${ROOT} #hr-meta-title`, doc.element("h3")],
    [`${ROOT} #hr-meta-error`, doc.element("p")],
    [`${ROOT} #hr-meta-empty`, doc.element("p")],
    [`${ROOT} #hr-meta-tags-title`, doc.element("h4")],
    [`${ROOT} #hr-meta-tags`, doc.element("ul")],
    [TAG_INPUT, tagInput],
    [`${ROOT} #hr-meta-tag-hint`, doc.element("p")],
    [`${ROOT} #hr-meta-source-title`, doc.element("h4")],
    [LINK, link],
    [SOURCE_INPUT, sourceInput],
    [`${ROOT} #hr-meta-source-clear`, doc.element("button")],
  ];
  for (const [selector, element] of parts) doc.bySelector.set(selector, element);
  // `host.all` feeds hide()'s focusable enumeration — chips rendered by `children`
  // live in this list too (the × is what a user can be on when Esc lands).
  doc.bySelectorAll.set(FOCUSABLES, [tagInput, link, sourceInput, chip]);
  const store = createStore(stateOf());
  const widget = mountMeta({
    host: createDomHost(doc),
    parent: ROOT,
    fetch: () => Promise.resolve(REPLY),
    post,
    onIntent: (intent) => {
      store.dispatch(intent);
    },
  });
  store.subscribe((next) => {
    widget.update(next);
  });
  return { doc, store, panel, tagInput, sourceInput, link, chip };
};

/** The window-level `keydown` path exactly as `keySourceOf` sees it: the event targets whatever holds DOM focus right now. */
const keydown = (rig: Rig, key: string): void => {
  const intent = intentOf({ key, target: rig.doc.activeElement }, rig.store.get());
  if (intent !== undefined) rig.store.dispatch(intent);
};

const isOpen = (rig: Rig): boolean => rig.panel.getAttribute("hidden") === null;

const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("meta widget · focus lifecycle", () => {
  it("should focus the tag input on open and restore the pre-open element on Esc", async () => {
    const rig = mountPanel();
    const before = rig.doc.element("button");
    before.focus?.();

    rig.store.dispatch({ kind: "metaOpened" });
    await flush();
    expect(isOpen(rig)).toBe(true);
    expect(rig.doc.activeElement).toBe(rig.tagInput);

    // Esc inside the input goes through the widget's own keydown binding (the
    // window-level intentOf swallows it via the editable guard).
    rig.tagInput.fire("keydown", rig.tagInput, { key: "Escape" });
    expect(isOpen(rig)).toBe(false);
    expect(rig.doc.activeElement).toBe(before);
  });

  it("should release focus to the body when the pre-open element was detached while open", async () => {
    const rig = mountPanel();
    const before = rig.doc.element("button");
    before.focus?.();
    rig.store.dispatch({ kind: "metaOpened" });
    await flush();
    before.isConnected = false;

    rig.tagInput.fire("keydown", rig.tagInput, { key: "Escape" });
    expect(isOpen(rig)).toBe(false);
    expect(rig.doc.activeElement).not.toBe(rig.tagInput);
    expect(rig.doc.activeElement).toBe(rig.doc.body);
  });

  it("should release focus held by a chip × or the source link at close, not just the inputs", async () => {
    const rig = mountPanel();
    rig.store.dispatch({ kind: "metaOpened" });
    await flush();
    // The user tabbed onto a chip ×: Esc must still move DOM focus out of the
    // hiding panel — the #54 failure shape on a non-input control. A button is
    // not editable, so this Esc goes through the window-level intent.
    rig.chip.focus?.();
    keydown(rig, "Escape");
    expect(isOpen(rig)).toBe(false);
    expect(rig.doc.activeElement).not.toBe(rig.chip);

    rig.store.dispatch({ kind: "metaOpened" });
    await flush();
    rig.link.focus?.();
    keydown(rig, "Escape");
    expect(isOpen(rig)).toBe(false);
    expect(rig.doc.activeElement).not.toBe(rig.link);
  });

  it("should close on Escape pressed inside the source input too", async () => {
    const rig = mountPanel();
    rig.store.dispatch({ kind: "metaOpened" });
    await flush();
    rig.sourceInput.focus?.();
    rig.sourceInput.fire("keydown", rig.sourceInput, { key: "Escape" });
    expect(isOpen(rig)).toBe(false);
    expect(rig.doc.activeElement).not.toBe(rig.sourceInput);
  });

  it("should keep focus outside the panel untouched when it never entered the panel", async () => {
    const rig = mountPanel();
    rig.store.dispatch({ kind: "metaOpened" });
    await flush();
    // Focus moved off the panel before close (the overlay is not modal) — the
    // restore must not yank focus back to the pre-open element.
    const outside = rig.doc.element("button");
    outside.focus?.();
    rig.store.dispatch({ kind: "panelClosed" });
    expect(isOpen(rig)).toBe(false);
    expect(rig.doc.activeElement).toBe(outside);
  });

  it("should reopen with a focused tag input after Esc", async () => {
    const rig = mountPanel();
    rig.store.dispatch({ kind: "metaOpened" });
    await flush();
    rig.tagInput.fire("keydown", rig.tagInput, { key: "Escape" });
    expect(rig.doc.activeElement).not.toBe(rig.tagInput);

    rig.store.dispatch({ kind: "metaOpened" });
    await flush();
    expect(isOpen(rig)).toBe(true);
    expect(rig.doc.activeElement).toBe(rig.tagInput);
  });

  it("should release the focused source input on close so its save-on-blur commit still runs", async () => {
    const posts: unknown[] = [];
    const rig = mountPanel((body) => {
      posts.push(body);
      return Promise.resolve(REPLY);
    });
    rig.store.dispatch({ kind: "metaOpened" });
    await flush();
    rig.sourceInput.value = "https://example.com/blur";
    rig.sourceInput.focus?.();
    rig.store.dispatch({ kind: "panelClosed" });
    // hide() released DOM focus off the input — in real Chrome that fires the
    // blur event, which is the save-on-blur commit path fired here.
    expect(rig.sourceInput.calls).toContain("blur");
    rig.sourceInput.fire("blur", rig.sourceInput);
    await flush();
    expect(posts).toEqual([{ sourceUrl: "https://example.com/blur" }]);
  });
});
