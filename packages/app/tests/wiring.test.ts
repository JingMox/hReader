// This layer tests: `syncView`'s class-write contract — "is the side rail open" is decided by **two fields together**
// (`panel === "sidenote" || diff.open`, `wiring.ts:84`), not by the widget itself.
// This expression used to cover only `panel` (the `sidenotes--open` writer lived in the widget); after moving to `wiring.ts`,
// looking at panel alone would miss the "diff open, panel closed" half — so all three states are pinned.

import { afterEach, describe, expect, it, vi } from "vitest";

import { closedDiff } from "../src/notes.ts";
import type { ElementLike } from "../src/dom.ts";
import type { KeyLike } from "../src/keys.ts";
import { keySourceOf, syncView } from "../src/wiring.ts";
import { fakeElement } from "./support/fake-dom.ts";
import { createFakeHost, stateOf } from "./support/fake-host.ts";

const ROOT = "#hr-root";

/** Only the `sidenotes--open` writes on `#hr-notes` (`1` = class added, `0` = removed). */
const openWrites = (fake: ReturnType<typeof createFakeHost>): string[] =>
  fake.calls
    .filter(
      (call) =>
        call.op === "cls" &&
        call.args[0] === `${ROOT} #hr-notes` &&
        call.args[1] === "sidenotes--open",
    )
    .map((call) => call.args[2] ?? "");

describe("syncView · panel open/close classes", () => {
  it("should open the right pane when the sidenote panel is showing", () => {
    const fake = createFakeHost();
    const sync = syncView({ host: fake.host, widgets: [] });

    sync(stateOf({ panel: "sidenote", sidenoteId: "hr-a", diff: { ...closedDiff, open: false } }));

    expect(openWrites(fake)).toEqual(["1"]);
  });

  it("should keep the right pane open while the diff panel is open with the sidenote panel closed", () => {
    const fake = createFakeHost();
    const sync = syncView({ host: fake.host, widgets: [] });

    // This half is what "panel only" would miss: while `diff.open` is true the side rail must still be open.
    sync(stateOf({ panel: "closed", sidenoteId: undefined, diff: { ...closedDiff, open: true } }));

    expect(openWrites(fake)).toEqual(["1"]);
  });

  it("should close the right pane only when both the panel and the diff are closed", () => {
    const fake = createFakeHost();
    const sync = syncView({ host: fake.host, widgets: [] });

    sync(stateOf({ panel: "sidenote", sidenoteId: "hr-a", diff: { ...closedDiff, open: true } }));
    sync(stateOf({ panel: "closed", sidenoteId: undefined, diff: { ...closedDiff, open: true } }));
    sync(stateOf({ panel: "closed", sidenoteId: undefined, diff: { ...closedDiff, open: false } }));

    expect(openWrites(fake)).toEqual(["1", "1", "0"]);
  });

  it("should sweep every stale hr-note-target outline once the selection is gone", () => {
    const fake = createFakeHost();
    const sync = syncView({ host: fake.host, widgets: [] });
    // Dragging across two blocks in turn → both outlines stay attached; `cls` only changed the first hit, so the sweep must name each block.
    const marked = (id: string): ElementLike => {
      const element = fakeElement("p");
      element.setAttribute("data-hr-id", id);
      return element;
    };
    fake.all.set(`${ROOT} .hr-note-target`, [marked("hr-a"), marked('b"]')]);

    sync(
      stateOf({
        noteTarget: {
          nodeId: "hr-a",
          anchor: { exact: "x", prefix: "", suffix: "", start: 0 },
        },
      }),
    );
    sync(stateOf({ noteTarget: undefined }));

    const cleared = fake.calls
      .filter(
        (call) => call.op === "cls" && call.args[1] === "hr-note-target" && call.args[2] === "0",
      )
      .map((call) => call.args[0]);
    expect(cleared).toEqual([`${ROOT} [data-hr-id="hr-a"]`, `${ROOT} [data-hr-id="b\\"\\]"]`]);
  });

  it("should skip note-target elements that carry no data-hr-id", () => {
    const fake = createFakeHost();
    const sync = syncView({ host: fake.host, widgets: [] });
    const named = fakeElement("p");
    named.setAttribute("data-hr-id", "hr-a");
    fake.all.set(`${ROOT} .hr-note-target`, [named, fakeElement("p")]);

    sync(stateOf({ noteTarget: undefined }));

    const cleared = fake.calls
      .filter((call) => call.op === "cls" && call.args[1] === "hr-note-target")
      .map((call) => call.args[0]);
    expect(cleared).toEqual([`${ROOT} [data-hr-id="hr-a"]`]);
  });

  it("should not touch note-target outlines while the selection still exists", () => {
    const fake = createFakeHost();
    const sync = syncView({ host: fake.host, widgets: [] });
    const marked = fakeElement("p");
    marked.setAttribute("data-hr-id", "hr-a");
    fake.all.set(`${ROOT} .hr-note-target`, [marked]);

    sync(
      stateOf({
        noteTarget: {
          nodeId: "hr-a",
          anchor: { exact: "x", prefix: "", suffix: "", start: 0 },
        },
      }),
    );

    const swept = fake.calls.filter(
      (call) => call.op === "cls" && call.args[1] === "hr-note-target" && call.args[2] === "0",
    );
    expect(swept).toEqual([]);
  });

  it("should write the diff panel's open class under the exact name diff--open", () => {
    const fake = createFakeHost();
    const sync = syncView({ host: fake.host, widgets: [] });

    sync(stateOf({ diff: { ...closedDiff, open: true } }));

    const writes = fake.calls
      .filter((call) => call.op === "cls" && call.args[0] === `${ROOT} #hr-diff`)
      .map((call) => [call.args[1], call.args[2]]);
    expect(writes).toEqual([["diff--open", "1"]]);
  });

  it("should restore the note button's hidden attribute with an empty value", () => {
    const fake = createFakeHost();
    const sync = syncView({ host: fake.host, widgets: [] });

    sync(stateOf({ noteTarget: undefined }));

    const writes = fake.calls
      .filter((call) => call.op === "attr" && call.args[0] === `${ROOT} #hr-note-btn`)
      .map((call) => [call.args[1], call.args[2]]);
    expect(writes).toEqual([["hidden", ""]]);
  });
});

type FakeKeydown = Readonly<Record<string, unknown>>;

/** The browser's `window` reduced to what `keySourceOf` reads: named-type listener add/remove. */
const stubWindow = (): {
  readonly listeners: Map<string, (event: FakeKeydown) => void>;
  readonly removed: string[];
} => {
  const listeners = new Map<string, (event: FakeKeydown) => void>();
  const removed: string[] = [];
  vi.stubGlobal("window", {
    addEventListener: (type: string, listener: (event: FakeKeydown) => void) => {
      listeners.set(type, listener);
    },
    removeEventListener: (type: string, listener: (event: FakeKeydown) => void) => {
      if (listeners.get(type) === listener) {
        listeners.delete(type);
        removed.push(type);
      }
    },
  });
  return { listeners, removed };
};

describe("keySourceOf · KeyboardLike → KeyLike", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("should coerce absent modifier flags to false and forward target and preventDefault", () => {
    const { listeners } = stubWindow();
    const events: KeyLike[] = [];
    let prevented = 0;
    keySourceOf((event) => {
      events.push(event);
    });

    const target = { tagName: "INPUT", isContentEditable: false };
    listeners.get("keydown")?.({
      key: "D",
      shiftKey: true,
      target,
      preventDefault: () => {
        prevented += 1;
      },
    });
    listeners.get("keydown")?.({
      key: "J",
      metaKey: true,
      ctrlKey: true,
      altKey: true,
      shiftKey: true,
    });

    const [bare, modified] = events;
    if (bare === undefined || modified === undefined) throw new Error("keydowns not delivered");
    expect(bare.key).toBe("D");
    expect(bare.metaKey).toBe(false);
    expect(bare.ctrlKey).toBe(false);
    expect(bare.altKey).toBe(false);
    expect(bare.shiftKey).toBe(true);
    expect(bare.target).toBe(target);
    bare.preventDefault?.();
    expect(prevented).toBe(1);
    expect([modified.metaKey, modified.ctrlKey, modified.altKey, modified.shiftKey]).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(modified.target).toBeNull();
  });

  it("should remove the keydown listener when the returned unbind runs", () => {
    const { listeners, removed } = stubWindow();
    const off = keySourceOf(() => undefined);
    expect(listeners.has("keydown")).toBe(true);

    off();

    expect(removed).toEqual(["keydown"]);
    expect(listeners.has("keydown")).toBe(false);
  });
});
