// This layer tests: `measureSelection()` (`packages/app/src/measure.ts`) — a minimal wrapper over the browser `Range`.
// Replaces the global `document` / `window` directly: the offset math only depends on those two globals, no real DOM needed.
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BlockElementLike, MeasureLike, SelectionLike } from "../src/widgets/selection.ts";

interface FakeRange {
  text: string;
  selectNodeContents: (node: unknown) => void;
  setEnd: (node: unknown, offset: number) => void;
  toString: () => string;
}

/** `Range.toString()` semantics is exactly "from block head to offset" — the fake range copies that, so the real math is what gets tested. */
const rangeOf = (): FakeRange => ({
  text: "",
  selectNodeContents(node) {
    this.text = String(node);
  },
  setEnd(_node, offset) {
    this.text = this.text.slice(0, offset);
  },
  toString() {
    return this.text;
  },
});

/** `closest` must return **the same object**: `measure.ts` compares the two `closest()` results with `!==`. */
const blockOf = (id: string, text = "正文"): BlockElementLike => {
  const element = {
    textContent: text,
    getAttribute: (name: string) => (name === "data-hr-id" ? id : null),
  };
  return { ...element, closest: (selector) => (selector === "[data-hr-id]" ? element : null) };
};

const selectionOf = (
  anchor: BlockElementLike | null = blockOf("hr-a"),
  focus: BlockElementLike | null = anchor,
): SelectionLike => ({
  anchorNode: anchor === null ? null : { parentElement: { closest: anchor.closest } },
  focusNodeParent: focus === null ? null : { closest: focus.closest },
  anchorOffset: 0,
  focusNode: null,
  focusOffset: 0,
});

interface RangeEnds {
  readonly startContainer: string;
  readonly startOffset: number;
  readonly endContainer: string;
  readonly endOffset: number;
}

const install = (options: {
  readonly selection?: unknown;
  readonly createRange?: unknown;
}): void => {
  vi.stubGlobal("document", { createRange: options.createRange });
  vi.stubGlobal("window", { getSelection: () => options.selection });
};

const withRange = (ends: RangeEnds, createRange: unknown = rangeOf): void => {
  install({ selection: { rangeCount: 1, getRangeAt: () => ends }, createRange });
};

const call = async (): Promise<MeasureLike> =>
  await import("../src/measure.ts").then((module) => module.measureSelection());

const offsetsOf = async (selection: SelectionLike = selectionOf()): Promise<unknown> =>
  (await call()).offsets(selection);

const SAME: RangeEnds = {
  startContainer: "abcdef",
  startOffset: 1,
  endContainer: "abcdef",
  endOffset: 5,
};

describe("measureSelection · normal conversion", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("should measure both ends when the selection is ordered", async () => {
    withRange({ ...SAME, startOffset: 4, endOffset: 2 });

    // A reversed range (which browsers allow) must be normalized, not passed through with start/end verbatim.
    expect(await offsetsOf()).toEqual({ start: 2, end: 4 });
  });

  it("should keep start <= end for an already ordered range", async () => {
    withRange(SAME);

    expect(await offsetsOf()).toEqual({ start: 1, end: 5 });
  });

  it("should bind document as this when calling createRange", async () => {
    const boundDoc = {
      createRange(this: unknown) {
        if (this !== boundDoc) throw new TypeError("Illegal invocation");
        return rangeOf();
      },
    };
    vi.stubGlobal("document", boundDoc);
    vi.stubGlobal("window", { getSelection: () => ({ rangeCount: 1, getRangeAt: () => SAME }) });

    expect(await offsetsOf()).toEqual({ start: 1, end: 5 });
  });
});

describe("measureSelection · zeros when selection/range unavailable", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("should return zeros when the window has no getSelection at all", async () => {
    install({ createRange: rangeOf });

    expect(await offsetsOf()).toEqual({ start: 0, end: 0 });
  });

  it("should return zeros when getSelection returns null", async () => {
    install({ selection: null, createRange: rangeOf });

    expect(await offsetsOf()).toEqual({ start: 0, end: 0 });
  });

  it("should return zeros when the selection has zero ranges", async () => {
    install({ selection: { rangeCount: 0, getRangeAt: () => SAME }, createRange: rangeOf });

    expect(await offsetsOf()).toEqual({ start: 0, end: 0 });
  });

  it("should return zeros when the selection has no getRangeAt", async () => {
    install({ selection: { rangeCount: 1 }, createRange: rangeOf });

    expect(await offsetsOf()).toEqual({ start: 0, end: 0 });
  });

  it("should return zeros when document has no createRange", async () => {
    // Cannot pass `undefined` to `withRange`: that would hit its default parameter (swapping in the fake range).
    install({ selection: { rangeCount: 1, getRangeAt: () => SAME }, createRange: undefined });

    expect(await offsetsOf()).toEqual({ start: 0, end: 0 });
  });
});

describe("measureSelection · no block ancestor", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("should return zeros when the anchor is not inside a block", async () => {
    withRange(SAME);

    expect(await offsetsOf(selectionOf(null))).toEqual({ start: 0, end: 0 });
  });

  it("should return zeros when the anchor has no parentElement", async () => {
    withRange(SAME);

    expect(
      await offsetsOf({
        anchorNode: null,
        anchorOffset: 0,
        focusNode: null,
        focusOffset: 0,
      }),
    ).toEqual({ start: 0, end: 0 });
  });
});

describe("measureSelection · crossBlock", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("should be false when both ends sit in the same block", async () => {
    const block = blockOf("hr-a");

    expect((await call()).crossBlock(selectionOf(block, block))).toBe(false);
  });

  it("should be true when the ends sit in different blocks", async () => {
    expect((await call()).crossBlock(selectionOf(blockOf("hr-a"), blockOf("hr-b")))).toBe(true);
  });

  it("should be true when the focus end is outside any block", async () => {
    expect((await call()).crossBlock(selectionOf(blockOf("hr-a"), null))).toBe(true);
  });
});

describe("measureSelection · degraded focus-container missing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("should treat a missing focusNodeParent as no block", async () => {
    const measure = await call();
    const anchor = blockOf("hr-a");
    const { focusNodeParent, ...rest } = selectionOf(anchor);
    expect(focusNodeParent).not.toBeUndefined();
    expect(rest).not.toHaveProperty("focusNodeParent");
    const selection: SelectionLike = rest;

    // `focusNodeParent ?? null`: a missing one must be treated as "no block", or `blockOf(undefined)` throws.
    expect(measure.crossBlock(selection)).toBe(true);
  });

  it("should fall back to focusNode.parentElement when focusNodeParent is omitted", async () => {
    const measure = await call();
    const anchor = blockOf("hr-a");
    const selection: SelectionLike = {
      anchorNode: { parentElement: { closest: anchor.closest } },
      anchorOffset: 0,
      focusNode: { parentElement: { closest: anchor.closest } },
      focusOffset: 2,
    };

    expect(measure.crossBlock(selection)).toBe(false);
  });
});

describe("measureSelection · empty anchor side for crossBlock", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("should be crossBlock when the anchor end is null but the focus end is a block", async () => {
    const measure = await call();
    const selection: SelectionLike = {
      anchorNode: null,
      focusNodeParent: { closest: blockOf("hr-b").closest },
      anchorOffset: 0,
      focusNode: null,
      focusOffset: 0,
    };

    // The **short-circuit arm** of `selection.anchorNode?.parentElement ?? null`: no anchor on the anchor side = "no block",
    // focus side has a block ⇒ the two differ ⇒ cross-block (not "no selection ⇒ not cross-block").
    expect(measure.crossBlock(selection)).toBe(true);
  });

  it("should stay same-block when both ends are missing", async () => {
    const measure = await call();
    const selection: SelectionLike = {
      anchorNode: null,
      focusNodeParent: null,
      anchorOffset: 0,
      focusNode: null,
      focusOffset: 0,
    };

    // With no block on either side, `null === null` ⇒ not cross-block (control group, disproves "always true").
    expect(measure.crossBlock(selection)).toBe(false);
  });
});
