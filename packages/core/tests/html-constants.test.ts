// This layer owns the containment relations among the three sets (BLOCK_TAGS /
// ADDRESSABLE_TAGS / PATCHABLE_TAGS); pure data assertions, no IO.
//
// All three are hard preconditions of "model nodes always have ids" + "subtractions only":
// 1. BLOCK_TAGS ⊆ ADDRESSABLE_TAGS: every element projected as a block must be addressable
//    (get a data-hr-id).
// 2. PATCHABLE_TAGS ⊆ ADDRESSABLE_TAGS: patch targets are subtractions from the addressable
//    surface — they may only shrink, never appear out of thin air.
// 3. PATCHABLE_TAGS.size <= ADDRESSABLE_TAGS.size: same idea, backstopped once more by
//    cardinality (prevents the set from being quietly enlarged).
// Breaking any precondition should go red in CI, not wait until "can't get an id / nowhere to
// hang an annotation / patch hits a nonexistent tag" shows up.

import { ADDRESSABLE_TAGS, BLOCK_TAGS, PATCHABLE_TAGS } from "../src/html/constants";
import { describe, expect, it } from "vitest";

describe("html constants: three-set relations", () => {
  it("should keep every BLOCK_TAGS entry inside ADDRESSABLE_TAGS", () => {
    const missing = [...BLOCK_TAGS].filter((tag) => !ADDRESSABLE_TAGS.has(tag));
    expect(missing).toEqual([]);
  });

  it("should keep every PATCHABLE_TAGS entry inside ADDRESSABLE_TAGS (subtractions only)", () => {
    const missing = [...PATCHABLE_TAGS].filter((tag) => !ADDRESSABLE_TAGS.has(tag));
    expect(missing).toEqual([]);
  });

  it("should not let PATCHABLE_TAGS grow beyond ADDRESSABLE_TAGS", () => {
    expect(PATCHABLE_TAGS.size).toBeLessThanOrEqual(ADDRESSABLE_TAGS.size);
  });
});
