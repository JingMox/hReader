// This layer tests: `boot`'s wiring contract — state → widget updates, SSE events → serialized refresh, keys → intents,
// theme selection → IO + settle; fake Host / fake Sse / fake clock pump, all asserted on call sequences.

import { describe, expect, it } from "vitest";

import { boot, settleTheme } from "../src/boot.ts";
import { intentOf } from "../src/keys.ts";
import { COPY } from "../src/widgets/copy.ts";
import { notesOf } from "./support/notes-harness.ts";

const ROOT = "#hr-root";
import type { BootDeps, Harness, ReaderIntent } from "./support/boot-harness.ts";
import {
  blocksOf,
  captureUnhandled,
  countingStore,
  flush,
  harnessOf,
  recordingStore,
} from "./support/boot-harness.ts";

describe("boot · first paint and widget updates", () => {
  it("should mount the four widgets and inject the document HTML once", () => {
    const h = harnessOf(true);
    const booted = boot(h.deps);
    expect(h.fake.calls.filter((call) => call.op === "html")).toHaveLength(1);
    expect(h.fake.calls.some((call) => call.op === "children")).toBe(true);
    booted.destroy();
    expect(h.closed()).toBe(true);
    expect(h.fake.ops().at(-1)).toBe("destroy");
  });

  it("should refresh only on doc.changed / doc.reloaded and drop unrelated events", async () => {
    const h = harnessOf(true);
    boot(h.deps);
    h.emit({ id: 1, type: "library.changed", payload: {} });
    h.emit({ id: 2, type: "doc.changed", payload: {} });
    await flush();
    h.emit({ id: 3, type: "doc.reloaded", payload: {} });
    await flush();
    expect(h.fetched.document).toBe(2);
    expect(h.store.get().revision).toBe("r1");
    expect(blocksOf(h.store.get())).toEqual(["hr-a"]);
  });

  it("should coalesce back-to-back doc.changed events into a single reload", async () => {
    // Pump tasks are microtasks: no task can start between two synchronous events — the later one lands in the "queued" slot
    // and gets merged. Without merging, a burst of patches would accumulate into a full-refetch chain and blow the wait cap under load.
    const h = harnessOf(true);
    boot(h.deps);
    h.emit({ id: 1, type: "doc.changed", payload: {} });
    h.emit({ id: 2, type: "doc.changed", payload: {} });
    await flush();
    expect(h.fetched.document).toBe(1);
  });

  it("should refresh with an empty block list when the model omits children", async () => {
    const h = harnessOf(true);
    boot({ ...h.deps, fetchModel: () => Promise.resolve({ revision: "r9", model: {} }) });
    h.emit({ id: 1, type: "doc.changed", payload: {} });
    await flush();
    expect(blocksOf(h.store.get())).toEqual([]);
    expect(h.store.get().revision).toBe("r9");
  });
});

describe("boot · keys and theme", () => {
  it("should dispatch plain intents and ignore unknown keys", () => {
    const h = harnessOf(true);
    boot(h.deps);
    h.type("j");
    h.type("h");
    h.type("/");
    h.type("z");
    expect(h.store.get().focus).toBe(true);
    expect(h.store.get().searchOpen).toBe(true);
    h.type("Escape");
    expect(h.store.get().panel).toBe("closed");
  });
});

describe("boot · widget intent → store", () => {
  it("should dispatch a widget intent into the shared store", () => {
    const h = harnessOf(true);
    boot(h.deps);
    h.fake.fire(`${ROOT} #hr-theme-select`, "change", { value: "manuscript" });
    expect(h.store.get().themeRequested).toBe("manuscript");
    // Known defect: the widget's intent only enters the store and is not wired to `themeSwitcher`,
    // so `style.select` is never called (theme switching used to be dead; it now goes through `dispatchIntent` — see main-inject's theme-wiring case).
    expect(h.selectCalls).toEqual([]);
  });
});

describe("boot · key-intent exits (via keyHandlerOf, never around it)", () => {
  it("should press / and open the search panel (D61) — unhide + focus + idle hint", () => {
    const h = harnessOf(true);
    boot(h.deps);

    h.keyHandlers[0]?.({ key: "/" });

    // `/` → `searchOpened` intent → `searchOpen` state → widget.update expands the panel.
    expect(h.store.get().searchOpen).toBe(true);
    // Panel unhidden, input focused, hint placed — three real writes, all required.
    expect(
      h.fake.calls.filter(
        (call) =>
          call.op === "attr" &&
          call.args[0] === `${ROOT} #hr-search-panel` &&
          call.args[1] === "hidden",
      ),
    ).toEqual([{ op: "attr", args: [`${ROOT} #hr-search-panel`, "hidden", "<removed>"] }]);
    expect(h.fake.calls.filter((call) => call.op === "focus")).toEqual([
      { op: "focus", args: [`${ROOT} #hr-search-input`] },
    ]);
    expect(
      h.fake.calls
        .filter((call) => call.op === "text" && call.args[0] === `${ROOT} #hr-search-hint`)
        .map((call) => call.args[1])
        .at(-1),
    ).toBe(COPY.searchIdle);
    // Focus lands on the panel's real input, not the still-disabled sidebar placeholder (`/` never touches it).
    expect(
      h.fake.calls.filter(
        (call) => call.op === "focus" && call.args[0] !== `${ROOT} #hr-search-input`,
      ),
    ).toEqual([]);
    // The sidebar placeholder's hover copy is rewritten to point at `/` (written by `boot.ts` at mount).
    expect(
      h.fake.calls.filter(
        (call) =>
          call.op === "attr" && call.args[0] === `${ROOT} #hr-search` && call.args[1] === "title",
      ),
    ).toEqual([{ op: "attr", args: [`${ROOT} #hr-search`, "title", COPY.searchBox] }]);
  });

  it("should write the unavailable hint on / when deps.search is absent", () => {
    const h = harnessOf(true);
    boot({ ...h.deps, search: undefined });

    h.keyHandlers[0]?.({ key: "/" });

    const hints = h.fake.calls
      .filter((call) => call.op === "text" && call.args[0] === `${ROOT} #hr-hint`)
      .map((call) => call.args[1]);
    expect(hints.at(-1)).toBe(COPY.searchUnavailable);
    expect(COPY.searchUnavailable.length).toBeGreaterThan(0);
    // No widget → no panel reveal: `hidden` is never written.
    expect(
      h.fake.calls.filter(
        (call) =>
          call.op === "attr" &&
          call.args[0] === `${ROOT} #hr-search-panel` &&
          call.args[1] === "hidden",
      ),
    ).toEqual([]);
  });

  it("should press j and not scroll", () => {
    const h = harnessOf(true);
    boot(h.deps);

    h.keyHandlers[0]?.({ key: "j" });

    // `move` goes through the store, never touching the host's only remaining side-effect exit `scrollTo` (`focus` has been removed).
    expect(h.fake.ops()).not.toContain("scrollTo");
    // Only one block: after `j` reaches the top it stays on the same block (no overflow, no throw).
    expect(h.store.get().activeId).toBe("hr-a");
  });
});

describe("boot · key-router intent set (why boot.ts:133 is a dead branch)", () => {
  it("should never route a key to the scrollTo effect", () => {
    const state = harnessOf(true).store.get();
    const keys = ["j", "k", "h", "/", "c", "Escape", "x", "Enter"];

    // `intentOf` is `keyHandlerOf`'s only intent source; none of the kinds it produces is `scrollTo`,
    // so the scrollTo side effect at `boot.ts:133` is structurally unreachable from the key path.
    expect(keys.map((key) => intentOf({ key }, state)?.kind ?? "none")).toEqual([
      "move",
      "move",
      "toggleFocus",
      "searchOpened",
      "none",
      "panelClosed",
      "none",
      "none",
    ]);
  });
});

describe("boot · theme settle and rollback", () => {
  it("should keep the applied theme and roll themeRequested back when the load fails", async () => {
    const h = harnessOf(false);
    boot(h.deps);
    await flush();
    h.store.dispatch({ kind: "themeSelected", theme: "manuscript" });
    expect(h.store.get().themeRequested).toBe("manuscript");
    h.store.dispatch({ kind: "themeSettled", theme: "manuscript", ok: false });
    expect(h.store.get().theme).toBe("atelier-editorial");
    expect(h.store.get().themeRequested).toBe("atelier-editorial");
  });
});

describe("boot · destroy and the serial pump", () => {
  it("should unbind keys, unsubscribe and close the sse", () => {
    const h = harnessOf(true);
    const counted = countingStore(h.store);
    boot({ ...h.deps, store: counted.store }).destroy();
    expect(h.keysBound()).toBe(0);
    expect(counted.counts.subscribe).toBe(1);
    expect(counted.counts.off).toBe(1);
    expect(h.closed()).toBe(true);
  });

  // Known defect (src side): `createPump`'s `tail.then(task, task)` has no `catch`,
  // so a failed refresh becomes an unhandledRejection (browser console error); the pump itself still runs the next round.
  it("should keep serving the next refresh after a rejection (and surface it)", async () => {
    const caught = captureUnhandled();
    const h = harnessOf(true);
    const counters = { calls: 0 };
    const deps: BootDeps = {
      ...h.deps,
      fetchDocument: () => {
        counters.calls += 1;
        return counters.calls === 1
          ? Promise.reject(new Error("boom"))
          : Promise.resolve("<p>三</p>");
      },
    };
    const intents: ReaderIntent[] = [];
    boot({ ...deps, store: recordingStore(h.store, intents) });
    h.emit({ id: 1, type: "doc.changed", payload: {} });
    await flush();
    h.emit({ id: 2, type: "doc.changed", payload: {} });
    await flush();
    await flush();
    caught.stop();
    expect(counters.calls).toBe(2);
    expect(intents.filter((intent) => intent.kind === "documentChanged").length).toBeGreaterThan(0);
    expect(caught.seen).toHaveLength(1);
  });
});

describe("boot · first-paint theme failure does not roll back", () => {
  it("should keep the old theme when the first theme fails to load", async () => {
    const h = harnessOf(false);
    const booted = boot(h.deps);
    await flush();
    expect(h.selectCalls.length).toBe(1);
    expect(h.store.get().theme).toBe("atelier-editorial");
    booted.destroy();
  });
});

describe("boot · settleTheme's two outcomes", () => {
  it("should apply the theme and mark it settled when the switch succeeds", async () => {
    const h = harnessOf(true);
    const ok = await settleTheme(h.deps, { theme: "manuscript", previous: "atelier-editorial" });

    expect(ok).toBe(true);
    expect(h.selectCalls).toEqual([{ theme: "manuscript", current: "atelier-editorial" }]);
  });

  it("should report failed and keep the previous theme when the CSS cannot load", async () => {
    const h = harnessOf(false);
    const ok = await settleTheme(h.deps, { theme: "manuscript", previous: "atelier-editorial" });

    expect(ok).toBe(false);
    expect(h.selectCalls).toEqual([{ theme: "manuscript", current: "atelier-editorial" }]);
  });
});

describe("boot · server provides no themes", () => {
  it("should skip the first theme entirely when the list is empty", () => {
    const h = harnessOf(true);
    const booted = boot({ ...h.deps, themes: [] });
    expect(h.selectCalls).toEqual([]);
    booted.destroy();
    expect(h.fake.ops().at(-1)).toBe("destroy");
  });

  it("should fall back to the first list entry when defaultTheme is omitted", async () => {
    const h = harnessOf(true);
    const booted = boot({ ...h.deps, themes: ["manuscript"] });
    await flush();
    expect(h.selectCalls).toEqual([{ theme: "manuscript", current: "manuscript" }]);
    booted.destroy();
  });
});

describe("boot · immersive mode", () => {
  const immersiveAttrs = (h: Harness): readonly string[] =>
    h.fake.calls
      .filter(
        (call) =>
          call.op === "attr" && call.args[0] === ROOT && call.args[1] === "data-hr-immersive",
      )
      .map((call) => call.args[2] ?? "<removed>");

  it("should flip data-hr-immersive through i, the statusbar button and Escape", () => {
    const h = harnessOf(true);
    boot(h.deps);
    expect(immersiveAttrs(h).at(-1)).toBe("<removed>");

    h.type("i");
    expect(h.store.get().immersive).toBe(true);
    expect(immersiveAttrs(h).at(-1)).toBe("");

    // The statusbar button and the shortcut share one exit: a second click exits immersive.
    h.fake.fire(`${ROOT} #hr-immersive-btn`, "click", {});
    expect(h.store.get().immersive).toBe(false);
    expect(immersiveAttrs(h).at(-1)).toBe("<removed>");

    h.fake.fire(`${ROOT} #hr-immersive-btn`, "click", {});
    expect(h.store.get().immersive).toBe(true);
    h.type("Escape");
    expect(h.store.get().immersive).toBe(false);
    expect(immersiveAttrs(h).at(-1)).toBe("<removed>");
  });

  it("should paint the immersive button label and hint at mount", () => {
    const h = harnessOf(true);
    boot(h.deps);

    const texts = h.fake.calls
      .filter((call) => call.op === "text" && call.args[0] === `${ROOT} #hr-immersive-btn`)
      .map((call) => call.args[1]);
    const titles = h.fake.calls
      .filter(
        (call) =>
          call.op === "attr" &&
          call.args[0] === `${ROOT} #hr-immersive-btn` &&
          call.args[1] === "title",
      )
      .map((call) => call.args[2]);
    expect(texts).toEqual([COPY.immersive]);
    expect(titles).toEqual([COPY.immersiveHint]);
  });

  // Fallback exit: when the iframe swallows Esc/i (focus inside the iframe, the shell sees no keydown),
  // the button floated by the top hot zone is the only way out — it must emit the same immersiveToggled.
  it("should exit immersive through the edge button when the frame ate the keys", () => {
    const h = harnessOf(true);
    boot(h.deps);
    h.type("i");
    expect(h.store.get().immersive).toBe(true);
    expect(immersiveAttrs(h).at(-1)).toBe("");

    h.fake.fire(`${ROOT} #hr-immersive-exit`, "click", {});
    expect(h.store.get().immersive).toBe(false);
    expect(immersiveAttrs(h).at(-1)).toBe("<removed>");
  });

  it("should paint the edge exit button with its own copy at mount", () => {
    const h = harnessOf(true);
    boot(h.deps);

    const texts = h.fake.calls
      .filter((call) => call.op === "text" && call.args[0] === `${ROOT} #hr-immersive-exit`)
      .map((call) => call.args[1]);
    expect(texts).toEqual([COPY.immersiveExit]);
  });
});

const SEARCH_INPUT = `${ROOT} #hr-search-input`;

describe("boot · search hit exits (openHit's four combinations)", () => {
  const hits = [
    {
      path: "other.html",
      title: "他文档",
      kind: "doc" as const,
      score: 1,
      snippet: "s",
      highlights: [],
    },
    {
      path: "doc.html",
      title: "同文档",
      kind: "doc" as const,
      score: 1,
      snippet: "s",
      highlights: [],
    },
    {
      path: "doc.html",
      title: "同文档批注",
      kind: "annotation" as const,
      annotationId: "an-1",
      score: 1,
      snippet: "s",
      highlights: [],
    },
    {
      path: "else.html",
      title: "跨文档批注",
      kind: "annotation" as const,
      annotationId: "an-2",
      score: 1,
      snippet: "s",
      highlights: [],
    },
  ];

  interface Rig {
    readonly timers: (() => void)[];
    readonly intents: ReaderIntent[];
  }

  /** `/` → input → manual-clock 150ms debounce → fetch resolve → Enter lands on the hit at `index` (the panel closes on open, so each case reopens it). */
  const enterAt = async (h: Harness, rig: Rig, index: number): Promise<void> => {
    h.keyHandlers[0]?.({ key: "/" });
    h.fake.fire(SEARCH_INPUT, "input", { value: "词" });
    rig.timers.at(-1)?.();
    await flush();
    for (let i = 0; i < index; i += 1) h.fake.fire(SEARCH_INPUT, "keydown", { key: "ArrowDown" });
    h.fake.fire(SEARCH_INPUT, "keydown", { key: "Enter" });
  };

  const bootSearch = (h: Harness): Rig => {
    const rig: Rig = { timers: [], intents: [] };
    h.store.dispatch({
      kind: "annotationsLoaded",
      list: [{ id: "an-1", nodeId: "hr-a", note: "n", status: "pending" }],
    });
    boot({
      ...h.deps,
      store: recordingStore(h.store, rig.intents),
      schedule: (_ms, run) => {
        rig.timers.push(run);
        return () => undefined;
      },
      search: {
        fetch: () =>
          Promise.resolve({
            results: hits,
            total: hits.length,
            combine: "and" as const,
            truncated: false,
          }),
        navigate: h.deps.search?.navigate ?? (() => undefined),
      },
    });
    return rig;
  };

  it("should navigate cross-doc hits, focus same-doc annotations, and no-op same-doc doc hits", async () => {
    const h = harnessOf(true);
    const rig = bootSearch(h);

    // Flat order = docs group first: 0 other-doc, 1 same-doc, 2 same-ann, 3 other-ann.
    await enterAt(h, rig, 0);
    await enterAt(h, rig, 1);
    await enterAt(h, rig, 2);
    await enterAt(h, rig, 3);

    expect(h.navigated).toEqual([
      { path: "other.html" },
      { path: "else.html", annotationId: "an-2" },
    ]);
    // Same-doc annotation goes through focusAnnotationCard: the annotationOpened intent is the only assertion surface (card lookup + scrolling live in notes-wire).
    expect(rig.intents.filter((i) => i.kind === "annotationOpened")).toEqual([
      { kind: "annotationOpened", id: "an-1" },
    ]);
  });
});

describe("boot · annotation focused right at boot (focusAnnotation dep)", () => {
  it("should dispatch annotationOpened after the notes list loads", async () => {
    const h = harnessOf(true);
    const intents: ReaderIntent[] = [];
    boot({
      ...h.deps,
      store: recordingStore(h.store, intents),
      notes: notesOf().notes,
      focusAnnotation: "an-1111aaaa",
    });
    await flush();

    expect(intents).toContainEqual({ kind: "annotationOpened", id: "an-1111aaaa" });
  });
});
