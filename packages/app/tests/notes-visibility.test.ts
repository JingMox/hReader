// `#hr-note-btn` is hardcoded `hidden` in the template (audit: `static/index.html:30`) —
// state must remove/restore it. A direct `fire("click")` only proves "a handler exists",
// not "a user can actually click it in the browser" — here we assert the attribute itself.

import { describe, expect, it } from "vitest";

import { hiddenOf } from "./support/hidden.ts";
import { bootedWith, cancelOf, SELECTION, selectOf } from "./support/notes-harness.ts";

describe("floating button · real visibility", () => {
  it("should start hidden in the template and become visible after a selection", () => {
    const h = bootedWith();
    expect(hiddenOf(h.fake, "hr-note-btn")).toBe(true);

    selectOf(h, SELECTION);

    expect(hiddenOf(h.fake, "hr-note-btn")).toBe(false);
    h.booted.destroy();
  });

  it("should hide again when the selection is cancelled", () => {
    const h = bootedWith();
    selectOf(h, SELECTION);
    expect(hiddenOf(h.fake, "hr-note-btn")).toBe(false);

    cancelOf(h);

    expect(hiddenOf(h.fake, "hr-note-btn")).toBe(true);
    h.booted.destroy();
  });
});
