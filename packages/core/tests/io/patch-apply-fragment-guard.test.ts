// This layer: a **purely defensive** branch inside `applyPatch` — `parseFragment`
// guarantees the fragment root is an element.
//
// The `replacedIds` assembly (`rootIdOf` / `replacedIdsOf` in `apply.ts`) is still
// written as "the root might not be an element": if the fragment root is ever relaxed to
// a text node, this must degrade to "no id to report" instead of building a `{from, to}`
// pair with undefined and handing it to the user. A real fragment never reaches this
// path (`parseFragment` only accepts a single element), so a mock swaps the fragment for
// a text node to walk this fallback directly.
//
// Note: `apply.ts`'s internal call site is `parseFragmentWithDiagnostics` (which floats
// `warnings` up itself); `parseFragment` is only the outer shell — the mock must hit the
// internal call site or it silently does nothing.

import { describe, expect, it, vi } from "vitest";

import { applyPatch } from "../../src/ops/patch-node";

vi.mock("../../src/ops/patch-node/fragment", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    // The root is a text node: no attrs, hence no `data-hr-id`.
    parseFragmentWithDiagnostics: (): unknown => ({
      root: { kind: "text", value: "替换内容" },
      warnings: [],
    }),
  };
});

const DOC = '<article data-hr-id="hr-a"><p data-hr-id="hr-b">正文</p></article>';

describe("applyPatch · fallback when the fragment root is not an element", () => {
  it("should report no replacedIds instead of a pair with undefined ids", () => {
    const outcome = applyPatch(DOC, { targetId: "hr-b", action: "replace", html: "<p>换</p>" });

    // No "new id" means no replace pair to report: better empty than letting the user
    // patch with `to: undefined`.
    expect(outcome.replacedIds).toEqual([]);
    // Beyond the internal field, also read the product itself.
    expect(outcome.html).toContain("换");
    expect(outcome.changed).toBe(true);
  });
});
