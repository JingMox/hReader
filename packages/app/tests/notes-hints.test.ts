// Two paths that "drop something without telling the user" —
// ① a cross-block selection silently dropped (a selection must give visible feedback);
// ② `GET /annotations` already returns `diagnostics` (core's `annotation-replies.ts` carries it),
//    but the app side shows 0 hits — the user never sees "lines of your meta were skipped".

import { describe, expect, it } from "vitest";

import { flush } from "./support/boot-harness.ts";
import {
  bootedWith,
  hintsOf,
  SELECTION,
  selectOf,
  writesContaining,
} from "./support/notes-harness.ts";

describe("cross-block selection · must give a visible notice", () => {
  it("should tell the user why the cross-block selection was dropped", () => {
    const h = bootedWith();
    // First a legal in-block selection: "unchanged" needs an object to compare (otherwise the criterion is "it was undefined all along").
    selectOf(h, SELECTION);
    const kept = h.store.get().noteTarget;
    expect(kept).toBeDefined();

    selectOf(h, { ...SELECTION, nodeId: "hr-b", crossBlock: true });

    expect(h.store.get().noteTarget).toBe(kept);
    expect(hintsOf(h).join("")).not.toBe("");
    h.booted.destroy();
  });
});

describe("server diagnostics · must reach the user's eyes", () => {
  it("should surface the diagnostics returned with the annotation list", async () => {
    const h = bootedWith({ diagnostics: ["hr-meta.annotations[1] 缺少 id/targetId"] });
    await flush();

    expect(writesContaining(h, "缺少 id/targetId")).toBeGreaterThan(0);
    h.booted.destroy();
  });
});
