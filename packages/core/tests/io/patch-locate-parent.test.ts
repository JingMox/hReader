// This layer: `parentElementOf`'s **defensive branch** — it returns `undefined` when the
// target is not in the tree, instead of throwing or returning the wrong node.
//
// Not symptom coverage: `applyPatch` only asks for the parent after locating succeeds, so
// the normal path never reaches this; but it decides how "parent resolution" behaves on
// degenerate input (empty return = the caller decides how to report), so pin it down.

import { describe, expect, it } from "vitest";

import { parseHtml } from "../../src/html/parse";
import { parentElementOf } from "../../src/ops/patch-node/locate";

describe("parentElementOf · parent not found", () => {
  it("should return undefined when the child is not in the tree at all", () => {
    const root = parseHtml("<article><p>x</p></article>").root;
    const orphan = { kind: "element", tag: "p", attrs: [], children: [] } as const;

    // Not found means empty: substituting the "nearest outer element" would make
    // `replace` insert the fragment at an unrelated position.
    expect(parentElementOf(root, orphan)).toBeUndefined();
  });
});

describe("parentElementOf · parent is not an element", () => {
  it("should return undefined when the parent is the document node", () => {
    const child = { kind: "element", tag: "article", attrs: [], children: [] } as const;
    const root = { kind: "document", children: [child] } as const;

    // A document parent has no "container element" to judge: return empty and let the
    // caller decide how to report, instead of treating document as a container.
    expect(parentElementOf(root, child)).toBeUndefined();
  });
});
