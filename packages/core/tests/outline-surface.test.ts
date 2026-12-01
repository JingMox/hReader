// This layer owns outline's public surface boundary — what should be there is, and what should
// not leak out is not.
// Why "inclusion + forbidden items" is not lax:
//   1. Required items are named one by one (missing one goes red, the error pointing straight at
//      the missing name);
//   2. Forbidden items form a **closed name list** (`FORBIDDEN`) covering every newly added
//      internal symbol and constant, plus a prefix gate
//      (`budget`/`derive`/`OUTLINE_`/`annotations`/`word`) catching renamed variants;
//   3. The facade file itself is asserted by `Object.keys` equality — exporting one extra
//      internal function goes red.

import { describe, expect, it } from "vitest";

import * as coreEntry from "../../core/src/index";
import * as metaEntry from "../../core/src/meta/index";
import * as opsEntry from "../../core/src/ops/index";

/** The core public surface that must already exist before this feature (see `entry-points.test.ts`'s REQUIRED table). */
const PRIOR_RUNTIME_EXPORTS = [
  "HrError",
  "buildOutline",
  "injectNodeIds",
  "parseHtml",
  "readNode",
  "serializeHtml",
  "toDocumentModel",
  "validateDocument",
] as const;

/** Newly introduced internal symbols: any one appearing on the public surface counts as "leaked". */
const FORBIDDEN_LEAKS: readonly string[] = [
  "BLOCKED_CONTENT_TAGS",
  "DEFAULT_MAX_BYTES",
  "MAX_BYTES_LIMIT",
  "META_ANCHOR_ID",
  "OUTLINE_ANNOTATION_LIMIT",
  "OUTLINE_BUDGET_BYTES",
  "SHELL_TAGS",
  "THEME_ANCHOR_ID",
  "ambiguousSelector",
  "annotationsFor",
  "fitSubtree",
  "identifierOf",
  "isForbiddenTarget",
  "parseSelector",
  "resolveSelector",
  "stripShell",
  "strippedShell",
  "truncatedOutput",
  "withinSubtree",
  "PENDING_ANNOTATION_STATUS",
  "annotationsOf",
  "budgetOutline",
  "deriveOutline",
  "findMetaScript",
  "firstArticleOf",
  "isRecord",
  "levelOf",
  "parseMeta",
  "readMeta",
  "sectionLevelOf",
  "stringFieldOf",
  "truncateOutline",
  "wordCountOf",
];

/** Variants after renaming/splitting: a prefix gate, so "renamed to `budget`" cannot escape the closed name list. */
const FORBIDDEN_PREFIXES: readonly string[] = [
  "OUTLINE_",
  "annotations",
  "budget",
  "derive",
  "word",
];

/** `allowed` holds the few names the facade's own spec should have (otherwise the closed name list would misjudge legal exports as leaks). */
const leaked = (
  surface: Readonly<Record<string, unknown>>,
  allowed: readonly string[] = [],
): string[] =>
  Object.keys(surface).filter(
    (name) =>
      !allowed.includes(name) &&
      (FORBIDDEN_LEAKS.includes(name) ||
        FORBIDDEN_PREFIXES.some((prefix) => name.startsWith(prefix))),
  );

describe("core public surface · outline boundary", () => {
  it("should keep every prior runtime export and add buildOutline", () => {
    // readNode is covered by `PRIOR_RUNTIME_EXPORTS` (the same table covers the latest version of the public surface).
    for (const name of PRIOR_RUNTIME_EXPORTS) {
      expect(Object.keys(coreEntry), `missing ${name}`).toContain(name);
    }
    expect(typeof coreEntry.buildOutline).toBe("function");
  });

  it("should not leak any internal outline/meta symbol", () => {
    expect(leaked(coreEntry)).toEqual([]);
  });
});

describe("ops facade", () => {
  it("should expose exactly the patch/outline/block-address surface at runtime", () => {
    // `locateTarget` is the `<nodeId|selector>` resolver shared by `read`/`patch`, and must live
    // on the same layer as them — otherwise `patch` would write its own retry chain;
    // `patchTargetIdOf` is patch's "fetch exactly one id" entry.
    // `applyBlockPatch`/`listBlocks`/`resolveAddress`/`patchBlock` are the block-address
    // four-pack (`css:<path>@<fingerprint>`) — the same read/write entry layer, for documents without data-hr-id.
    // `readBlock`/`outlineBlocksOf` plus the `ADDRESS_LIMIT`/`BLOCKS_OUTLINE_LIMIT` caps are the
    // adapter-facing additions the CLI/MCP surfaces consume.
    expect(Object.keys(opsEntry).sort()).toEqual([
      "ADDRESS_LIMIT",
      "BLOCKS_OUTLINE_LIMIT",
      "applyBlockPatch",
      "applyPatch",
      "buildOutline",
      "importForeign",
      "listBlocks",
      "locateTarget",
      "outlineBlocksOf",
      "parseFragment",
      "patchBlock",
      "patchTargetIdOf",
      "readBlock",
      "readNode",
      "resolveAddress",
    ]);
  });

  it("should not leak outline internals", () => {
    expect(leaked(opsEntry)).toEqual([]);
  });
});

describe("meta facade", () => {
  it("should expose the reader and the status constant", () => {
    expect(Object.keys(metaEntry).sort()).toEqual(["PENDING_ANNOTATION_STATUSES", "readMeta"]);
    expect([...metaEntry.PENDING_ANNOTATION_STATUSES].sort()).toEqual(["pending", "pending_ai"]);
  });

  it("should not leak meta internals", () => {
    expect(leaked(metaEntry, ["PENDING_ANNOTATION_STATUSES", "readMeta"])).toEqual([]);
  });
});
