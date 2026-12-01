// After undo (`w`) the panel must close and state must settle — otherwise pressing `w` repeatedly keeps undoing:
// the second press undoes the patch the user just made (the loss path observed in practice).

import { describe, expect, it } from "vitest";

import { flush } from "./support/boot-harness.ts";
import { bootedWith, shiftD } from "./support/notes-harness.ts";

const undoPosts = (h: ReturnType<typeof bootedWith>): readonly string[] =>
  h.posted.filter((post) => post.path.endsWith("/undo")).map((post) => post.path);

const openDiff = async (h: ReturnType<typeof bootedWith>): Promise<void> => {
  // Wait for the first-paint annotations to land: `diffFlow` must find the annotation by activeId before sending the request.
  await flush();
  h.keyHandlers[0]?.(shiftD);
  await flush();
};

describe("undo · panel close and single request", () => {
  it("should close the diff panel after a revert", async () => {
    const h = bootedWith();
    await openDiff(h);
    expect(h.store.get().diff.open).toBe(true);

    h.keyHandlers[0]?.({ key: "w" });
    await flush();

    expect(h.store.get().diff.open).toBe(false);
    h.booted.destroy();
  });

  it("should send only one undo when w is pressed twice", async () => {
    const h = bootedWith();
    await openDiff(h);

    h.keyHandlers[0]?.({ key: "w" });
    h.keyHandlers[0]?.({ key: "w" });
    await flush();

    expect(undoPosts(h)).toHaveLength(1);
    h.booted.destroy();
  });
});
