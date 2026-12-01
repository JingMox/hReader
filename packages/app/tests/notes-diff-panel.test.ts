// The diff panel's last link: it must be able to label "which block this is".
// Assertions land on `#hr-diff-chunks`'s ordered `NodeSpec`: every chunk element carries `data-hr-node="<activeId>"`,
// and all chunks point at the same block — a whole-document diff (or a missing nodeId) turns this red.

import { describe, expect, it } from "vitest";

import { flush } from "./support/boot-harness.ts";
import { bootedWith, shiftD, type Booted } from "./support/notes-harness.ts";

interface Spec {
  readonly tag?: unknown;
  readonly attrs?: Readonly<Record<string, unknown>>;
}

const isSpec = (value: unknown): value is Spec => typeof value === "object" && value !== null;

/** The last `#hr-diff-chunks` spec of the side rail (the fake Host records them as JSON strings). */
const diffSpecsOf = (h: Booted): readonly Spec[] => {
  const raw = h.fake.calls
    .filter(
      (call) => call.op === "children" && (call.args[0]?.endsWith("#hr-diff-chunks") ?? false),
    )
    .at(-1)?.args[1];
  if (raw === undefined) throw new Error("no spec ever written to #hr-diff-chunks");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("spec is not an array");
  return parsed.filter(isSpec);
};

const openDiff = async (h: Booted): Promise<void> => {
  await flush();
  h.keyHandlers[0]?.(shiftD);
  await flush();
};

/** The side rail's "status line as written": take the text-call argument of `#hr-diff-status` verbatim. */
const statusTextsOf = (h: Booted): readonly string[] =>
  h.fake.calls
    .filter((call) => call.op === "text" && (call.args[0]?.endsWith("#hr-diff-status") ?? false))
    .map((call) => call.args[1] ?? "");

describe("diff panel · degradation reasons", () => {
  it("should show the server's block_reidentified reason verbatim", async () => {
    // Of the three levels, "re-identified" must be declared by itself: what the user sees cannot be the default "content too long",
    // because that is not true — the block got a new id, it did not exceed the cell gate.
    const reason = "该块 ID 已随内容变化重建，按位置重新识别";
    const h = bootedWith({ diffReason: reason });
    await openDiff(h);

    expect(h.store.get().diff.reason).toBe(reason);
    expect(statusTextsOf(h)).toContain(reason);
    h.booted.destroy();
  });
});

describe("diff panel · block labeling", () => {
  it("should mark every diff chunk with the annotation's own block id", async () => {
    const h = bootedWith();
    await openDiff(h);

    // The target block id comes from "the real server card", not hardcoded in the assertion: otherwise changing the fixture turns this into self-certification.
    const card = h.store.get().annotations[0];
    expect(card?.id).toBe("an-1111aaaa");
    expect(h.fetchDiff).toHaveBeenCalledWith("an-1111aaaa");

    const specs = diffSpecsOf(h);
    expect(specs.length).toBeGreaterThan(0);
    expect(specs.map((spec) => spec.attrs?.["data-hr-node"])).toEqual(
      specs.map(() => card?.nodeId),
    );
    expect(h.store.get().diff.nodeId).toBe(card?.nodeId);
    h.booted.destroy();
  });
});
