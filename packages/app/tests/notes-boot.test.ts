// This layer tests: the UI end-to-end wiring of annotations/diff — enter through the real `boot()`,
// take the real `dispatchIntent` route, assert the whole chain "key → state → POST → side rail",
// never calling `submitFlow` / `settleTheme` / `store.dispatch` at a middle layer.
// Text selection, card clicks and flashing live in `notes-boot-events.test.ts` (same fixture).

import { describe, expect, it } from "vitest";

import { flush } from "./support/boot-harness.ts";
import { bootedWith, draftOf, pendingWrites, ROOT, shiftD, TEXT } from "./support/notes-harness.ts";

describe("annotation wiring · c key to POST to side rail", () => {
  it("should load the server list once at boot and render it", async () => {
    const h = bootedWith();
    await flush();

    expect(h.fetchAnnotations).toHaveBeenCalledTimes(1);
    expect(h.store.get().annotations).toHaveLength(1);
    expect(pendingWrites(h).at(-1)).toContain("服务端已有");
    h.booted.destroy();
  });

  it("should turn the c key into a whole-block selection and open the editor", () => {
    const h = bootedWith();
    h.type("c");

    expect(h.store.get().noteTarget).toEqual({
      nodeId: "hr-a",
      anchor: { exact: TEXT, prefix: "", suffix: "", start: 0 },
    });
    expect(h.store.get().noteEditorOpen).toBe(true);
    h.booted.destroy();
  });
});

describe("annotation wiring · submit and failure rollback", () => {
  it("should POST the c-key selection exactly once and confirm the card", async () => {
    const h = bootedWith();
    h.type("c");
    draftOf(h, "我的批注");
    h.fake.fire(`${ROOT} #hr-note-submit`, "click", {});
    await flush();

    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]?.path).toBe("/api/doc/doc.html/annotations");
    expect(h.posted[0]?.body).toMatchObject({
      nodeId: "hr-a",
      note: "我的批注",
      anchor: { exact: TEXT },
    });
    expect(h.store.get().annotations.map((card) => card.note)).toEqual(["服务端已有", "我的批注"]);
    expect(pendingWrites(h).at(-1)).toContain("我的批注");
    h.booted.destroy();
  });

  it("should roll the optimistic card back and surface the message when POST fails", async () => {
    const h = bootedWith({ failPost: true });
    h.type("c");
    draftOf(h, "会失败的批注");
    h.fake.fire(`${ROOT} #hr-note-submit`, "click", {});
    await flush();

    expect(h.posted).toHaveLength(1);
    expect(h.store.get().annotations.map((card) => card.note)).toEqual(["服务端已有"]);
    expect(h.store.get().noteError).toBe("boom");
    expect(pendingWrites(h).at(-1)).not.toContain("会失败的批注");
    h.booted.destroy();
  });
});

describe("diff wiring · Shift+D", () => {
  it("should compute the diff from the injected text sources on Shift+D", async () => {
    const h = bootedWith();
    await flush();
    h.keyHandlers[0]?.(shiftD);
    await flush();

    expect(h.fetchDiff.mock.calls).toEqual([["an-1111aaaa"]]);
    expect(h.store.get().diff).toEqual({
      open: true,
      nodeId: "hr-a",
      chunks: [{ kind: "ins", text: "新段落" }],
      degraded: false,
    });
    expect(
      h.fake.calls.filter(
        (call) => call.op === "children" && call.args[0] === `${ROOT} #hr-diff-chunks`,
      ),
    ).toHaveLength(1);
    h.booted.destroy();
  });
});

describe("diff wiring · w guard and undo", () => {
  it("should let w revert only while the diff is open", async () => {
    const h = bootedWith();
    await flush();
    h.type("w");
    await flush();
    expect(h.posted).toEqual([]);

    h.keyHandlers[0]?.(shiftD);
    await flush();
    expect(h.store.get().diff.open).toBe(true);
    h.type("w");
    await flush();

    expect(h.posted.map((call) => call.path)).toEqual(["/api/doc/doc.html/undo"]);
    // A successful undo closes the panel: otherwise pressing `w` again would undo once more, possibly reverting the patch the user just made.
    expect(h.store.get().diff.open).toBe(false);
    h.booted.destroy();
  });
});
