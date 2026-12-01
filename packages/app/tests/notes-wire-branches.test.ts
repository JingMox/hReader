// This layer tests: wiring corners — `notes-wire`'s early-exit branches, the diff panel's nodeId fallback,
// the non-Error submit-failure path, `load` without `lost`. All enter through the real `boot()` entry, no private closures.
import { describe, expect, it, vi } from "vitest";

import { boot } from "../src/boot.ts";
import { flush, harnessOf } from "./support/boot-harness.ts";
import { notesOf, ROOT, SELECTION, shiftD } from "./support/notes-harness.ts";

type Harness = ReturnType<typeof harnessOf>;
type Keyed = Pick<Harness, "keyHandlers">;

const bootWith = (overrides: Parameters<typeof notesOf>[0] = {}) => {
  const h = harnessOf(true);
  const spy = notesOf(overrides);
  const booted = boot({ ...h.deps, notes: spy.notes });
  return { ...h, ...spy, booted };
};

/** Shift+D: `intentOf` requires `shiftKey`, but the fixture's `type()` only passes `key`. */
const toggleDiff = (h: Keyed): void => {
  for (const handler of h.keyHandlers) handler(shiftD);
};

/** Deliberately reject with a non-Error: `notes-wire`'s fallback copy must not assume `reason instanceof Error`. */
const rejected = (reason: unknown): Promise<never> => {
  const reject = vi.fn<() => Promise<never>>().mockRejectedValue(reason);
  return reject();
};

const activeOn = (store: Harness["store"], id: string): void => {
  store.dispatch({ kind: "blocksLoaded", blocks: [id], outline: [], html: "<p>一</p>" });
};

describe("notes-wire · empty selection", () => {
  it("should ignore a selection that narrows to nothing", () => {
    // `start === end` is "a click that selected nothing": neither open the editor nor show a notice —
    // notices are for "selected but cannot annotate" (cross-block); popping one on a bare click is noisy.
    const h = bootWith();
    const before = h.store.get();
    h.booted.selection?.({ ...SELECTION, start: 2, end: 2 });

    // Same reference = no dispatch happened at all (selectors judge "no change" by it).
    expect(h.store.get()).toBe(before);
    expect(h.store.get().noteTarget).toBeUndefined();
    expect(h.store.get().noteEditorOpen).toBe(false);
    h.booted.destroy();
  });
});

describe("notes-wire · diff early exits", () => {
  it("should fetch the diff when the block has a live card", async () => {
    const h = bootWith();
    await flush();
    activeOn(h.store, "hr-a");
    toggleDiff(h);
    await flush();

    // Control group: with all conditions met it must really fetch once, and the panel opens only afterwards (`diffShown` handles open).
    expect(h.fetchDiff).toHaveBeenCalledWith("an-1111aaaa");
    expect(h.store.get().diff.open).toBe(true);
    expect(h.store.get().diff.chunks).toStrictEqual([{ kind: "ins", text: "新段落" }]);
    h.booted.destroy();
  });

  it("should ignore a diff toggle when the surface has no fetchDiff", async () => {
    const base = notesOf();
    const h = harnessOf(true);
    const { fetchDiff, ...withoutDiff } = base.notes;
    expect(fetchDiff).toBeTypeOf("function");
    expect(withoutDiff).not.toHaveProperty("fetchDiff");
    const booted = boot({ ...h.deps, notes: withoutDiff });
    await flush();

    activeOn(h.store, "hr-a");
    toggleDiff(h);
    await flush();

    expect(base.fetchDiff).not.toHaveBeenCalled();
    expect(h.store.get().diff.open).toBe(false);
    booted.destroy();
  });
});

describe("notes-wire · no diff fetch when all annotations are lost", () => {
  it("should ignore a diff toggle when every card is lost", async () => {
    const h = bootWith({ lost: ["an-1111aaaa"] });
    await flush();
    activeOn(h.store, "hr-a");
    toggleDiff(h);
    await flush();

    expect(h.fetchDiff).not.toHaveBeenCalled();
    h.booted.destroy();
  });
});

describe("notes-wire · load without lost", () => {
  it("should default lost to an empty list when the server omits it", async () => {
    const base = notesOf();
    const h = harnessOf(true);
    const notes = {
      ...base.notes,
      fetchAnnotations: () => Promise.resolve({ annotations: [] }),
    };
    const booted = boot({ ...h.deps, notes });
    await flush();

    expect(h.store.get().annotations).toStrictEqual([]);
    booted.destroy();
  });
});

describe("notes-wire · two sources of submit failure", () => {
  it("should show a fallback message when the rejection is not an Error", async () => {
    const base = notesOf();
    const h = harnessOf(true);
    const notes = {
      ...base.notes,
      io: { ...base.notes.io, post: () => rejected("boom") },
    };
    const booted = boot({ ...h.deps, notes });

    activeOn(h.store, "hr-a");
    h.fake.fire(`${ROOT} #hr-root [data-hr-id="hr-a"]`, "click", {});
    h.type("c");
    h.store.dispatch({ kind: "noteChanged", text: "我的批注" });
    h.fake.fire(`${ROOT} #hr-note-submit`, "click", {});
    await flush();

    expect(h.store.get().noteError).toBe("提交失败");
    booted.destroy();
  });

  it("should not POST when the draft is blank", async () => {
    const h = bootWith();
    activeOn(h.store, "hr-a");
    h.type("c");
    h.store.dispatch({ kind: "noteChanged", text: "   " });
    h.fake.fire(`${ROOT} #hr-note-submit`, "click", {});
    await flush();

    expect(h.posted).toStrictEqual([]);
    h.booted.destroy();
  });
});
