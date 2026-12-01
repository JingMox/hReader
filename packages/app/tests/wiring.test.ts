// This layer tests: `syncView`'s class-write contract — "is the side rail open" is decided by **two fields together**
// (`panel === "sidenote" || diff.open`, `wiring.ts:84`), not by the widget itself.
// This expression used to cover only `panel` (the `sidenotes--open` writer lived in the widget); after moving to `wiring.ts`,
// looking at panel alone would miss the "diff open, panel closed" half — so all three states are pinned.

import { describe, expect, it } from "vitest";

import { closedDiff } from "../src/notes.ts";
import type { ElementLike } from "../src/dom.ts";
import { syncView } from "../src/wiring.ts";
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
});
