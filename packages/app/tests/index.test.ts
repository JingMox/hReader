// This layer tests: the package's public surface (`src/index.ts`) — the export set is a contract; one missing is breakage.
// Assertions pin the **named set**, not the count: a changed count only says "how many changed", not "what changed";
// any add/remove in the named set goes red, and the red output reads the names directly.

import { describe, expect, it } from "vitest";

import * as publicApi from "../src/index.ts";

/** Named list of public-surface exports (one-to-one with `src/index.ts`'s `export` statements).
 *  Adding an export = claiming "the pairing side needs it": add the name here and a `toBeTypeOf` check for its shape below. */
const PUBLIC_SURFACE: readonly string[] = [
  "REQUIRED_ANCHORS",
  "boot",
  "createSse",
  "createStore",
  "createStyleSwitch",
  "initialState",
  "intentOf",
  "missingAnchorsOf",
  "reduce",
];

/** Named snapshot of the template-anchor list (`src/anchors.ts`'s `REQUIRED_ANCHORS`).
 *  One missing anchor and `boot` visibly fails on the statusbar — so this list is the "elements the UI must have" contract.
 *  Changing the template / adding interactions = changing here; deleting anchors likewise. */
const REQUIRED_ANCHOR_IDS: readonly string[] = [
  "#hr-ann-empty",
  "#hr-ann-error",
  "#hr-ann-group-lost",
  "#hr-ann-lost",
  "#hr-ann-lost-title",
  "#hr-ann-panel",
  "#hr-ann-pending",
  "#hr-ann-pending-title",
  "#hr-ann-resolved",
  "#hr-ann-resolved-title",
  "#hr-ann-title",
  "#hr-annotate-actions",
  "#hr-annotate-btn",
  "#hr-annotate-cancel",
  "#hr-annotate-draft",
  "#hr-annotate-hint",
  "#hr-annotate-pop",
  "#hr-annotate-save",
  "#hr-canvas",
  "#hr-conn",
  "#hr-controls",
  "#hr-diff",
  "#hr-diff-chunks",
  "#hr-diff-status",
  "#hr-doc",
  "#hr-focus-label",
  "#hr-foreign",
  "#hr-foreign-action",
  "#hr-foreign-error",
  "#hr-foreign-frame",
  "#hr-foreign-text",
  "#hr-hint",
  "#hr-lib-title",
  "#hr-library",
  "#hr-meta-btn",
  "#hr-meta-empty",
  "#hr-meta-error",
  "#hr-meta-panel",
  "#hr-meta-source-clear",
  "#hr-meta-source-input",
  "#hr-meta-source-link",
  "#hr-meta-source-title",
  "#hr-meta-tag-hint",
  "#hr-meta-tag-input",
  "#hr-meta-tags",
  "#hr-meta-tags-title",
  "#hr-meta-title",
  "#hr-note-btn",
  "#hr-note-cancel",
  "#hr-note-draft",
  "#hr-note-editor",
  "#hr-note-error",
  "#hr-note-submit",
  "#hr-notes",
  "#hr-notes-actions",
  "#hr-notes-body",
  "#hr-notes-pending",
  "#hr-notes-resolved",
  "#hr-notes-title",
  "#hr-immersive-btn",
  "#hr-immersive-exit",
  "#hr-perms",
  "#hr-perm-scripts",
  "#hr-perm-network",
  "#hr-present",
  "#hr-present-btn",
  "#hr-present-exit",
  "#hr-present-pager",
  "#hr-root",
  "#hr-search",
  "#hr-search-anns",
  "#hr-search-anns-list",
  "#hr-search-anns-title",
  "#hr-search-docs",
  "#hr-search-docs-list",
  "#hr-search-docs-title",
  "#hr-search-hint",
  "#hr-search-input",
  "#hr-search-panel",
  "#hr-shortcuts",
  "#hr-statusbar",
  "#hr-theme",
  "#hr-theme-label",
  "#hr-theme-select",
  "#hr-toc",
  "#hr-toc-title",
  "#hr-version",
];

describe("index · public surface", () => {
  it("should export exactly the named public surface, with every name callable as declared", () => {
    expect(Object.keys(publicApi).sort()).toEqual([...PUBLIC_SURFACE].sort());

    // Call each name and check its shape: adding/removing an export goes red above; here we ensure "the name exists and the thing is right".
    for (const name of PUBLIC_SURFACE) {
      expect(publicApi).toHaveProperty(name);
    }
    expect(publicApi.boot).toBeTypeOf("function");
    expect(publicApi.createStore).toBeTypeOf("function");
    expect(publicApi.createSse).toBeTypeOf("function");
    expect(publicApi.createStyleSwitch).toBeTypeOf("function");
    expect(publicApi.initialState).toBeTypeOf("function");
    expect(publicApi.intentOf).toBeTypeOf("function");
    expect(publicApi.missingAnchorsOf).toBeTypeOf("function");
    expect(publicApi.reduce).toBeTypeOf("function");
    expect(Array.isArray(publicApi.REQUIRED_ANCHORS)).toBe(true);
  });

  it("should pin REQUIRED_ANCHORS to the named anchor list, without duplicates", () => {
    expect([...publicApi.REQUIRED_ANCHORS].sort()).toEqual([...REQUIRED_ANCHOR_IDS].sort());
    expect(new Set(publicApi.REQUIRED_ANCHORS).size).toBe(REQUIRED_ANCHOR_IDS.length);
  });
});
