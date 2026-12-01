// This layer: `PatchOutcome`'s two "extra return surfaces" — fragment parse diagnostics
// (`warnings`) and the id-change pairs (`replacedIds`). Both are machine-readable
// channels for "the bytes landed, but the user needs to know what happened": dropping
// `warnings` = an attribute silently lost; `replacedIds` is always empty (`replace`
// keeps the id) yet the key stays on the return surface, so pin down "it really is an
// empty array, not undefined".

import { describe, expect, it } from "vitest";

import type { PatchRequest } from "../../src/ops/patch-node";
import { applyPatch } from "../../src/ops/patch-node";

const DOC =
  '<article data-hr-id="root"><h2 data-hr-id="h1">标题</h2>' +
  '<section data-hr-id="box"><p data-hr-id="p1">旧</p></section></article>';

const patch = (request: PatchRequest): ReturnType<typeof applyPatch> => applyPatch(DOC, request);

describe("applyPatch · warnings float fragment diagnostics up", () => {
  it("should surface duplicate_attribute from the fragment instead of swallowing it", () => {
    const outcome = patch({
      targetId: "p1",
      action: "replace",
      html: '<p title="a" title="b">新</p>',
    });

    expect(outcome.warnings.map((warning) => warning.code)).toContain("duplicate_attribute");
    // A diagnostic must not become a rejection: the attribute is dropped, but the element
    // is still written.
    expect(outcome.changed).toBe(true);
    expect(outcome.html).toContain("新");
  });

  it("should report no warnings for a clean fragment", () => {
    expect(patch({ targetId: "p1", action: "replace", html: "<p>新</p>" }).warnings).toStrictEqual(
      [],
    );
  });

  it("should report no warnings when nothing is written", () => {
    // `delete` parses no fragment: `warnings` must be an empty array so callers need not
    // branch.
    expect(patch({ targetId: "p1", action: "delete" }).warnings).toStrictEqual([]);
  });
});

describe("applyPatch · replacedIds id-change pairs", () => {
  it("should ignore the fragment's own id and say so in warnings", () => {
    // A fragment's own `data-hr-id` is always ignored; what lands is the inherited
    // target id.
    const outcome = patch({
      targetId: "p1",
      action: "replace",
      html: '<p data-hr-id="hr-deadbeef">换</p>',
    });

    expect(outcome.newIds).toEqual([]);
    expect(outcome.warnings.map((warning) => warning.code)).toContain("fragment_ids_ignored");
    expect(outcome.html).toContain('data-hr-id="p1"');
    expect(outcome.html).not.toContain("hr-deadbeef");
  });

  it("should report no pair on replace because the new root inherits the target id", () => {
    // `replace`'s new root inherits the target's own id ⇒ `from === to`, not a change pair.
    const outcome = patch({ targetId: "p1", action: "replace", html: "<p>换</p>" });

    expect(outcome.changed).toBe(true);
    expect(outcome.replacedIds).toEqual([]);
    expect(outcome.newIds).toEqual([]);
    expect(outcome.html).toContain('data-hr-id="p1"');
  });

  it("should report no pair for actions that never swap the root id", () => {
    expect(patch({ targetId: "p1", action: "append", html: "<b>粗</b>" }).replacedIds).toEqual([]);
    expect(patch({ targetId: "p1", action: "delete" }).replacedIds).toEqual([]);
  });
});

describe("applyPatch · replacedIds pre-seeded red", () => {
  it("should report the ignored fragment id as one pair whose `to` is the inherited target id", () => {
    // RULING-1: `replacedIds` = "the fragment root's own id was ignored": `from` = the id
    // the fragment carried, `to` = the inherited target id.
    const outcome = patch({
      targetId: "p1",
      action: "replace",
      html: '<p data-hr-id="hr-deadbeef">换</p>',
    });

    expect(outcome.replacedIds).toEqual([{ from: "hr-deadbeef", to: "p1" }]);
  });
});
