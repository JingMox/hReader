// The real path of submitting an annotation — click the submit button in the template, not the reducer intent directly.
// `noteSubmitted` previously had **no dispatch site at all**, so "optimistic card / anti-double / failure rollback" can only be
// tested at this entry: starting from the button is the only way to discover "nobody emits this intent".

import { describe, expect, it } from "vitest";

import { flush } from "./support/boot-harness.ts";
import {
  bootedWith,
  draftOf,
  hintsOf,
  SELECTION,
  selectOf,
  submitOf,
} from "./support/notes-harness.ts";

const annotationPosts = (h: ReturnType<typeof bootedWith>): readonly string[] =>
  h.posted.filter((post) => post.path.endsWith("/annotations")).map((post) => post.path);

describe("submit annotation · optimistic rendering and anti-double", () => {
  it("should render the optimistic card immediately and send only one POST", async () => {
    const h = bootedWith({ pendingPost: true });
    // Wait for the first-paint annotations to land: `annotationsLoaded` replaces the whole list, the submit must happen after it.
    await flush();
    selectOf(h, SELECTION);
    draftOf(h, "想法");

    submitOf(h);

    // No `await flush()`: the optimistic card must exist before the POST resolves (that is what "immediate" means).
    expect(h.store.get().annotations.filter((card) => card.optimistic === true)).toHaveLength(1);
    expect(h.store.get().noteBusy).toBe(true);

    // POST still pending: clicking submit again must not become a second request.
    submitOf(h);
    await flush();

    expect(annotationPosts(h)).toHaveLength(1);
    h.booted.destroy();
  });
});

describe("submit annotation · first-paint load vs submit timing", () => {
  it("should keep the optimistic card when the first annotation list lands after a submit", async () => {
    const h = bootedWith({ pendingPost: true });
    // Deliberately not waiting for first paint: submit before `annotationsLoaded` lands (a fast-handed user hits this timing).
    selectOf(h, SELECTION);
    draftOf(h, "想法");
    submitOf(h);

    await flush();

    // Once the first-paint list lands, the optimistic card must not be covered — it is what the user just clicked.
    expect(h.store.get().annotations.filter((card) => card.optimistic === true)).toHaveLength(1);
    expect(h.store.get().annotations.filter((card) => card.note === "想法")).toHaveLength(1);
    h.booted.destroy();
  });
});

describe("submit annotation · failure notice and rollback", () => {
  it("should show an error and roll the optimistic card back when the POST fails", async () => {
    const h = bootedWith({ failPost: true });
    await flush();
    selectOf(h, SELECTION);
    draftOf(h, "想法");

    submitOf(h);
    expect(h.store.get().annotations.filter((card) => card.optimistic === true)).toHaveLength(1);
    await flush();

    expect(annotationPosts(h)).toHaveLength(1);
    expect(h.store.get().annotations.filter((card) => card.optimistic === true)).toEqual([]);
    expect(h.store.get().noteBusy).toBe(false);
    expect(hintsOf(h).join("")).not.toBe("");
    h.booted.destroy();
  });
});
