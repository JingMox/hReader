// This layer tests: `wireNotes`'s two-phase exits (`before` guard / `after` side effects) themselves —
// uses `wireNotes`'s returned object and an empty store directly, bypassing `boot()`'s key routing.
// The two phases must be callable separately, otherwise "the guard reads post-dispatch state" cannot be tested.
import { describe, expect, it } from "vitest";

import { initialState } from "../src/state.ts";
import { createStore } from "../src/store.ts";
import { wireNotes } from "../src/notes-wire.ts";
import { harnessOf } from "./support/boot-harness.ts";
import { notesOf, ROOT } from "./support/notes-harness.ts";

/** `wireNotes`'s deps: a module-level small factory, avoiding a 50-line arrow function behind every case. */
const depsOf = (
  h: ReturnType<typeof harnessOf>,
  spy: ReturnType<typeof notesOf>,
  store: ReturnType<typeof createStore>,
  pending: Promise<void>[],
): Parameters<typeof wireNotes>[0] => ({
  host: h.fake.host,
  notes: spy.notes,
  reload: () => {
    pending.push(Promise.resolve());
    return Promise.resolve();
  },
  store,
  pump: (task) => {
    pending.push(task());
  },
  dispatch: (intent) => {
    store.dispatch(intent);
  },
});

const scopeOf = () => {
  const h = harnessOf(true);
  const spy = notesOf();
  const store = createStore(initialState("doc.html", "atelier-editorial"));
  const pending: Promise<void>[] = [];
  const wire = wireNotes(depsOf(h, spy, store, pending));
  return { h, spy, store, wire, pending };
};

describe("wireNotes · after's two-phase side effects", () => {
  it("should skip the sidenote when there is no active block", () => {
    const { store, wire } = scopeOf();

    wire.after({ kind: "openSidenote", id: "hr-a" });

    expect(store.get().noteEditorOpen).toBe(false);
    expect(store.get().noteTarget).toBeUndefined();
  });

  it("should skip the diff load when there is no active block", () => {
    const { spy, store, wire } = scopeOf();
    store.dispatch({ kind: "diffToggled" });

    wire.after({ kind: "diffToggled" });

    expect(spy.fetchDiff).not.toHaveBeenCalled();
  });

  it("should skip the diff load when the card for the block is lost", () => {
    const { spy, store, wire } = scopeOf();
    store.dispatch({ kind: "blocksLoaded", blocks: ["hr-a"], outline: [], html: "<p>一</p>" });
    store.dispatch({
      kind: "annotationsLoaded",
      list: [{ id: "an-1", nodeId: "hr-a", note: "n", status: "pending", lost: "orphaned" }],
    });
    store.dispatch({ kind: "diffToggled" });

    wire.after({ kind: "diffToggled" });

    expect(spy.fetchDiff).not.toHaveBeenCalled();
  });
});

describe("wireNotes · after early exit (no fetchDiff)", () => {
  it("should skip the diff load when the surface cannot fetch", () => {
    const { h, store } = scopeOf();
    const base = notesOf();
    const { fetchDiff, ...withoutDiff } = base.notes;
    expect(fetchDiff).toBeTypeOf("function");
    expect(withoutDiff).not.toHaveProperty("fetchDiff");
    const wire = wireNotes({
      host: h.fake.host,
      notes: withoutDiff,
      reload: () => Promise.resolve(),
      store,
      pump: (task) => {
        void task();
      },
      dispatch: (intent) => {
        store.dispatch(intent);
      },
    });
    store.dispatch({ kind: "blocksLoaded", blocks: ["hr-a"], outline: [], html: "<p>一</p>" });
    store.dispatch({ kind: "diffToggled" });

    expect(() => {
      wire.after({ kind: "diffToggled" });
    }).not.toThrow();
    expect(store.get().diff.chunks).toStrictEqual([]);
  });
});

describe("wireNotes · before guard only reads pre-dispatch state", () => {
  it("should refuse w while the diff panel is closed and allow it after it opens", () => {
    const { store, wire } = scopeOf();

    // The panel only `open`s after the diff really comes back (`reduceDiff`'s `diffToggled` only handles close).
    expect(wire.before({ kind: "revert" })).toBe(false);
    store.dispatch({ kind: "diffShown", nodeId: "hr-a", chunks: [], degraded: false });
    expect(wire.before({ kind: "revert" })).toBe(true);
  });

  it("should not gate any other intent", () => {
    const { wire } = scopeOf();

    expect(wire.before({ kind: "openSidenote", id: "hr-a" })).toBe(true);
    expect(wire.before({ kind: "diffToggled" })).toBe(true);
  });
});

describe("wireNotes · selection entry", () => {
  it("should dispatch a selectionMade for a same-block selection", () => {
    const { store, wire } = scopeOf();

    wire.selection({ nodeId: "hr-a", blockText: "abcdef", start: 1, end: 3, crossBlock: false });

    expect(store.get().noteTarget).toStrictEqual({
      nodeId: "hr-a",
      anchor: { exact: "bc", prefix: "a", suffix: "def", start: 1 },
    });
  });

  it("should drop a cross-block selection", () => {
    const { store, wire } = scopeOf();

    wire.selection({ nodeId: "hr-a", blockText: "abcdef", start: 1, end: 3, crossBlock: true });

    expect(store.get().noteTarget).toBeUndefined();
  });
});

describe("wireNotes · DOM wiring", () => {
  it("should bind the submit button and the card clicks", () => {
    const { h, wire } = scopeOf();
    wire.wireDom();

    const selectors = h.fake.calls.filter((call) => call.op === "on").map((call) => call.args[0]);

    expect(selectors).toContain(`${ROOT} #hr-note-submit`);
  });
});

describe("wireNotes · submit omits the anchor field when there is no anchor", () => {
  it("should POST without an anchor key when no selection is active", async () => {
    const { spy, store, wire, pending } = scopeOf();
    store.dispatch({ kind: "blocksLoaded", blocks: ["hr-a"], outline: [], html: "<p>一</p>" });
    // Submit a card directly (no c key/text selection): the payload must not sprout `anchor: undefined`.
    wire.submit({ id: "an-2", nodeId: "hr-a", note: "n", status: "pending" });
    await Promise.all(pending);

    expect(spy.posted).toHaveLength(1);
    // The payload has only `nodeId`/`note`: the `anchor` key must not exist at all (the optimistic card is sent by `wireSubmit`, not `submit`).
    expect(Object.keys(spy.posted[0]?.body ?? {}).sort()).toEqual(["nodeId", "note"]);
    expect(spy.posted[0]?.path).toBe("/api/doc/doc.html/annotations");
  });
});
