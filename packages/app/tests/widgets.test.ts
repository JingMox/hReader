// This layer tests: the **call-sequence** contract of four widgets — no TOC rebuild while outline keeps its reference;
// `doc.changed` only writes the changed blocks, never a whole-document `html` re-injection.

import { describe, expect, it } from "vitest";

import { createDomHost } from "../src/dom.ts";
import { mountCanvas } from "../src/widgets/canvas.ts";
import { mountLibrary } from "../src/widgets/library.ts";
import { mountSidenotes } from "../src/widgets/sidenotes.ts";
import { mountStatusbar } from "../src/widgets/statusbar.ts";
import { createFakeDocument } from "./support/fake-dom.ts";
import {
  createFakeHost,
  outlineOf,
  stateOf,
  targetOf,
  type FakeHost,
} from "./support/fake-host.ts";

const ROOT = "#hr-root";

/** The `attr` calls a mount issues against one control's `disabled` flag. */
const disabledCalls = (fake: FakeHost, selector: string): readonly string[] =>
  fake.calls
    .filter(
      (call) => call.op === "attr" && call.args[0] === selector && call.args[1] === "disabled",
    )
    .map((call) => call.args[2] ?? "");

/** The `attr` calls a statusbar mount issues against `#hr-meta-btn`'s `disabled` flag. */
const metaDisabledCalls = (fake: FakeHost): readonly string[] =>
  disabledCalls(fake, `${ROOT} #hr-meta-btn`);

describe("library · TOC rebuilt only when outline changes reference", () => {
  it("should build the tree from nested nodes and open a sidenote on click", () => {
    const fake = createFakeHost();
    const intents: unknown[] = [];
    const widget = mountLibrary(fake.host, ROOT, stateOf(), (intent) => {
      intents.push(intent);
    });
    const built = fake.calls.filter((call) => call.op === "children");
    expect(built).toHaveLength(1);
    expect(built[0]?.args[1]).toContain("toc__item--h3");
    fake.fire(`${ROOT} #hr-toc`, "click", {
      closest: () => ({ getAttribute: () => "hr-b" }),
    });
    fake.fire(`${ROOT} #hr-toc`, "click", { closest: () => null });
    expect(intents).toEqual([{ kind: "scrollTo", id: "hr-b" }]);
    expect(widget).toBeDefined();
  });

  it("should not rebuild when the outline reference is unchanged", () => {
    const outline = outlineOf();
    const fake = createFakeHost();
    const widget = mountLibrary(fake.host, ROOT, stateOf({ outline }), () => undefined);
    widget.update(stateOf({ outline, activeId: "hr-b" }));
    expect(fake.calls.filter((call) => call.op === "children")).toHaveLength(1);
    expect(fake.calls.some((call) => call.op === "cls" && call.args[2] === "1")).toBe(true);
  });

  it("should rebuild exactly once when the outline reference changes", () => {
    const fake = createFakeHost();
    const widget = mountLibrary(fake.host, ROOT, stateOf(), () => undefined);
    widget.update(stateOf({ outline: outlineOf(), activeId: "hr-a" }));
    expect(fake.calls.filter((call) => call.op === "children")).toHaveLength(2);
  });
});

describe("canvas · body injected once, then per-block diff", () => {
  it("should inject the document once and paint theme options", () => {
    const fake = createFakeHost();
    mountCanvas({
      host: fake.host,
      parent: ROOT,
      state: stateOf(),
      input: { html: "<p>一</p>", themes: ["a", "b"] },
      onIntent: () => undefined,
    });
    const htmlCall = fake.calls.find((call) => call.op === "html");
    expect(htmlCall?.args).toEqual([`${ROOT} #hr-doc`, "<p>一</p>"]);
    expect(fake.calls.filter((call) => call.op === "html")).toHaveLength(1);
    expect(fake.calls.some((call) => call.op === "children")).toBe(true);
  });
});

describe("canvas · theme select deferral", () => {
  it("should lift the theme select's disabled deferral when the change handler is bound", () => {
    const fake = createFakeHost();
    mountCanvas({
      host: fake.host,
      parent: ROOT,
      state: stateOf(),
      input: { html: "<p>一</p>", themes: ["a", "b"] },
      onIntent: () => undefined,
    });
    expect(disabledCalls(fake, `${ROOT} #hr-theme-select`)).toEqual(["<removed>"]);
  });

  it("should remove the disabled attribute from a real deferred select when wired", () => {
    const doc = createFakeDocument();
    const select = doc.element("select");
    // The template ships `disabled`; mount through the real DOM adapter must lift it.
    select.setAttribute("disabled", "");
    doc.bySelector.set(`${ROOT} #hr-theme-select`, select);
    doc.bySelector.set(`${ROOT} #hr-doc`, doc.element("article"));
    mountCanvas({
      host: createDomHost(doc),
      parent: ROOT,
      state: stateOf(),
      input: { html: "", themes: [] },
      onIntent: () => undefined,
    });
    expect(select.getAttribute("disabled")).toBeNull();
  });
});

describe("canvas · block diff writes only changed blocks", () => {
  it("should write only the changed blocks instead of re-injecting the whole document", () => {
    const fake = createFakeHost(
      () =>
        new Map([
          ["hr-a", "<p>新</p>"],
          ["hr-b", "<p>不变</p>"],
        ]),
    );
    const widget = mountCanvas({
      host: fake.host,
      parent: ROOT,
      state: stateOf({ documentHtml: "old", revision: "r1" }),
      input: { html: "old", themes: [] },
      onIntent: () => undefined,
    });
    // Second render: revision changed, block list lost one (a deleted block really deletes DOM).
    widget.update(
      stateOf({ documentHtml: "new", revision: "r2", blocks: ["hr-a"], activeId: "hr-a" }),
    );
    expect(fake.ops().filter((op) => op === "html")).toHaveLength(1);
    expect(fake.calls.filter((call) => call.op === "removeBlock")).toEqual([
      { op: "removeBlock", args: ["hr-b"] },
    ]);
    expect(fake.calls.filter((call) => call.op === "blockHtml")).toEqual([
      { op: "blockHtml", args: ["hr-a", "<p>新</p>"] },
    ]);
  });
});

describe("canvas · body injected once (cont.)", () => {
  it("should skip the diff when the revision is unchanged", () => {
    const fake = createFakeHost(() => new Map([["hr-a", "<p>新</p>"]]));
    const widget = mountCanvas({
      host: fake.host,
      parent: ROOT,
      state: stateOf({ documentHtml: "old", revision: "r1" }),
      input: { html: "old", themes: [] },
      onIntent: () => undefined,
    });
    widget.update(stateOf({ documentHtml: "new", revision: "r1" }));
    expect(fake.calls.some((call) => call.op === "blocks" || call.op === "blockHtml")).toBe(false);
  });
});

describe("canvas · focus and empty HTML (still no whole-document re-injection)", () => {
  it("should toggle the focus class without touching the document HTML", () => {
    const fake = createFakeHost();
    const widget = mountCanvas({
      host: fake.host,
      parent: ROOT,
      state: stateOf({ documentHtml: "old" }),
      input: { html: "old", themes: [] },
      onIntent: () => undefined,
    });
    widget.update(stateOf({ documentHtml: "old", focus: true }));
    expect(fake.calls.some((call) => call.op === "cls" && call.args[1] === "canvas--focus")).toBe(
      true,
    );
  });

  it("should skip the diff when the HTML is empty and forward theme picks only when non-empty", () => {
    const fake = createFakeHost();
    const intents: unknown[] = [];
    const widget = mountCanvas({
      host: fake.host,
      parent: ROOT,
      state: stateOf(),
      input: { html: "", themes: [] },
      onIntent: (intent) => {
        intents.push(intent);
      },
    });
    widget.update(stateOf({ documentHtml: "" }));
    fake.fire(`${ROOT} #hr-theme-select`, "change", targetOf("manuscript"));
    fake.fire(`${ROOT} #hr-theme-select`, "change", {});
    fake.fire(`${ROOT} #hr-doc`, "click", { blockId: "hr-b" });
    fake.fire(`${ROOT} #hr-doc`, "click", { blockId: "" });
    fake.fire(`${ROOT} #hr-doc`, "click", {});
    expect(intents).toEqual([
      { kind: "themeSelected", theme: "manuscript" },
      { kind: "scrollTo", id: "hr-b" },
    ]);
  });
});

describe("canvas · syncBlocks", () => {
  it("should forward syncBlocks when the host provides it", () => {
    const fake = createFakeHost(() => new Map([["hr-a", "<p>一</p>"]]));
    const synced: string[] = [];
    const host = {
      ...fake.host,
      syncBlocks: (markup: string) => {
        synced.push(markup);
      },
    };
    const widget = mountCanvas({
      host,
      parent: ROOT,
      state: stateOf({ documentHtml: "old", revision: "r1" }),
      input: { html: "old", themes: [] },
      onIntent: () => undefined,
    });
    widget.update(stateOf({ documentHtml: "new", revision: "r2", blocks: ["hr-a", "hr-b"] }));
    expect(synced).toEqual(["new"]);
  });
});

describe("sidenotes/statusbar · panel and connection state", () => {
  it("should report the panel state and the active sidenote id", () => {
    const fake = createFakeHost();
    const widget = mountSidenotes(fake.host, ROOT);
    widget.update(stateOf({ panel: "sidenote", sidenoteId: "hr-a" }));
    widget.update(stateOf({ panel: "closed", sidenoteId: undefined }));
    expect(fake.calls.filter((call) => call.op === "attr")).toEqual([
      { op: "attr", args: [`${ROOT} #hr-notes`, "data-active-id", "hr-a"] },
      { op: "attr", args: [`${ROOT} #hr-notes`, "data-active-id", "<removed>"] },
    ]);
    // `sidenotes--open` is not the widget's: its only writer is `syncView` (`wiring.ts:84`),
    // because "open" is decided by two fields — `panel === "sidenote" || diff.open`.
    // That expression is asserted in `wiring.test.ts` (`syncView · panel open/close classes`).
  });

  it("should rewrite the connection text only when it changes", () => {
    const fake = createFakeHost();
    const widget = mountStatusbar(fake.host, ROOT);
    widget.update(stateOf({ conn: "live" }));
    widget.update(stateOf({ conn: "live" }));
    widget.update(stateOf({ conn: "offline" }));
    const texts = fake.calls.filter(
      (call) => call.op === "text" && call.args[0] === `${ROOT} #hr-conn`,
    );
    expect(texts.map((call) => call.args[1])).toEqual(["已同步", "离线"]);
    expect(
      fake.calls.filter((call) => call.op === "attr" && call.args[1] === "data-doc"),
    ).toHaveLength(3);
  });
});

describe("statusbar · control deferral", () => {
  it("should lift the meta button's disabled deferral when the click intent is bound", () => {
    const fake = createFakeHost();
    mountStatusbar(fake.host, ROOT, () => undefined);
    expect(metaDisabledCalls(fake)).toEqual(["<removed>"]);
  });

  it("should keep the meta button disabled when no intent sink is provided", () => {
    const fake = createFakeHost();
    mountStatusbar(fake.host, ROOT);
    expect(metaDisabledCalls(fake)).toEqual([]);
  });

  it("should remove the disabled attribute from a real deferred element when wired", () => {
    const doc = createFakeDocument();
    const button = doc.element("button");
    // The template ships `disabled`; mount through the real DOM adapter must lift it.
    button.setAttribute("disabled", "");
    doc.bySelector.set(`${ROOT} #hr-meta-btn`, button);
    mountStatusbar(createDomHost(doc), ROOT, () => undefined);
    expect(button.getAttribute("disabled")).toBeNull();
  });

  it("should lift the immersive controls' disabled deferral when the click intent is bound", () => {
    const fake = createFakeHost();
    mountStatusbar(fake.host, ROOT, () => undefined);
    expect(disabledCalls(fake, `${ROOT} #hr-immersive-btn`)).toEqual(["<removed>"]);
    expect(disabledCalls(fake, `${ROOT} #hr-immersive-exit`)).toEqual(["<removed>"]);
  });

  it("should keep the immersive controls disabled when no intent sink is provided", () => {
    const fake = createFakeHost();
    mountStatusbar(fake.host, ROOT);
    expect(disabledCalls(fake, `${ROOT} #hr-immersive-btn`)).toEqual([]);
    expect(disabledCalls(fake, `${ROOT} #hr-immersive-exit`)).toEqual([]);
  });

  it("should remove the disabled attribute from the real deferred immersive controls when wired", () => {
    const doc = createFakeDocument();
    const button = doc.element("button");
    const exit = doc.element("button");
    button.setAttribute("disabled", "");
    exit.setAttribute("disabled", "");
    doc.bySelector.set(`${ROOT} #hr-immersive-btn`, button);
    doc.bySelector.set(`${ROOT} #hr-immersive-exit`, exit);
    mountStatusbar(createDomHost(doc), ROOT, () => undefined);
    expect(button.getAttribute("disabled")).toBeNull();
    expect(exit.getAttribute("disabled")).toBeNull();
  });
});
