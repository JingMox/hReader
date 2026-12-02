import { describe, expect, it } from "vitest";

import * as coreEntry from "../../core/src/index";
import { HrError } from "../../core/src/index";
import type { ReadNodeResult } from "../../core/src/index";

// The public surface of `@hreader/core` is defined by contract; this pins the 3 HTML functions
// that were appended at the time.
// Assertion strategy (why this is not a free pass):
//   1. Every spec member is named one by one — one missing goes red, and the error points
//      straight at the missing name;
//   2. Extra keys may only be ones the spec table does not have, and the error message is "who is
//      extra" — an internal symbol leaking out still goes red.
// The old `toEqual(["HrError"])` was a snapshot-style assertion: it went red on every card for
// legitimate surface growth, and that red looked exactly like "the implementation missed a
// function". The two-table approach separates the two failures; the criterion still comes from
// the spec (the REQUIRED list).

describe("package public surfaces", () => {
  it("should expose the eight runtime exports the spec declares", () => {
    expect(typeof coreEntry.HrError).toBe("function");
    expect(typeof coreEntry.parseHtml).toBe("function");
    expect(typeof coreEntry.serializeHtml).toBe("function");
    expect(typeof coreEntry.injectNodeIds).toBe("function");
    expect(typeof coreEntry.toDocumentModel).toBe("function");
    expect(typeof coreEntry.validateDocument).toBe("function");
    expect(typeof coreEntry.buildOutline).toBe("function");
    expect(typeof coreEntry.readNode).toBe("function");
  });
});

const PUBLIC = [
  "ADDRESS_LIMIT",
  "ANCHOR_LIMITS",
  "BLOCKS_OUTLINE_LIMIT",
  "BUILTIN_STYLES",
  "CAPTURE_LIMITS",
  "COMPONENT_RULES",
  "DEFAULT_DOC_KIND",
  "DEFAULT_STYLE_ID",
  "DENIED",
  "DIFF_CHAR_LIMIT",
  "DOC_KINDS",
  "DOC_META_CREATORS",
  "DOC_META_LIMITS",
  "DOC_META_VERSION",
  "HrError",
  "KIND_ATTRIBUTE",
  "LAYOUT_ISSUE_LIMIT",
  "LINT_HIT_LIMIT",
  "META_REL",
  "NOTE_LIMIT",
  "PATH_HIDDEN",
  "SEARCH_LIMITS",
  "SELECTOR_LIMITS",
  "SIDECAR_LIMITS",
  "SIDECAR_VERSION",
  "STYLE_FILE",
  "TEMPLATE_ID",
  "TEMPLATE_MAX_BYTES",
  "TEMPLATE_MAX_FILES",
  "WORKSPACE_SCAN_LIMITS",
  "addAnnotation",
  "addSidecarAnnotation",
  "annotationDirOf",
  "annotationFileOf",
  "annotationIdOf",
  "applyBlockPatch",
  "applyPatch",
  "applyStyle",
  "assertThemeSafe",
  "attributeOf",
  "buildOutline",
  "checkLayout",
  "classifyDocument",
  "compileTone",
  "createAnnotateTokenBook",
  "createCapabilityBook",
  "createFromTemplate",
  "cutAtCodePoint",
  "decodeParams",
  "deleteSidecarAnnotation",
  "diffText",
  "discoverStyles",
  "docAssetReply",
  "docMetaRecordJson",
  "docRelocatorOf",
  "effectiveOf",
  "elementByPath",
  "embeddedThemeCssOf",
  "errorPathsOf",
  "extractStyle",
  "extractStyleWithLlm",
  "findBuiltinStyle",
  "foldTag",
  "getDocMeta",
  "hasArticle",
  "hasExecutableContent",
  "hasExternalResource",
  "importForeign",
  "injectNodeIds",
  "isCaptureDirSegment",
  "isCountedImage",
  "isDocKind",
  "isDroppedNode",
  "isInside",
  "isInsideOrSelf",
  "lintByStyle",
  "listAnnotations",
  "listBlocks",
  "listDocAnnotations",
  "listTemplates",
  "listWorkspaceAnnotations",
  "loadDocument",
  "loadStyle",
  "loadThemeCss",
  "locateTarget",
  "matchAnchorInText",
  "matchRoute",
  "metaLockOf",
  "metaPathOf",
  "migrateMetaAnnotations",
  "newDocumentHtml",
  "nodePatchDeps",
  "nodeStyleDeps",
  "nodeTemplateDeps",
  "normalizeFile",
  "normalizeTag",
  "outlineBlocksOf",
  "paramOf",
  "parseDocMetaFile",
  "parseFragment",
  "parseHtml",
  "parseSelectorPath",
  "parseSidecarFile",
  "patchBlock",
  "patchFile",
  "patchTargetIdOf",
  "projectStylePath",
  "readAnnotations",
  "readBlock",
  "readDocGrant",
  "readDocMetaFile",
  "readGlobalModes",
  "readNode",
  "readSidecarFile",
  "readStyleSource",
  "readTemplate",
  "realpathOfAncestor",
  "reopenAnnotation",
  "reopenSidecarAnnotation",
  "replaceTheme",
  "replyIdOf",
  "replySidecarAnnotation",
  "resolveAddress",
  "resolveAnchor",
  "resolveAnnotation",
  "resolveSidecarAnnotation",
  "resolveTarget",
  "resolveThemePath",
  "revertLast",
  "sanitizeCaptureHtml",
  "sanitizedAttributesOf",
  "saveStyleText",
  "saveTemplate",
  "searchLibrary",
  "serializeDocMetaFile",
  "serializeHtml",
  "serializeSidecarFile",
  "setDocMeta",
  "slugOf",
  "sourceUrlOf",
  "startServer",
  "substituteErrorPaths",
  "toDocumentModel",
  "undoPatch",
  "userStyleDir",
  "validateDocument",
  "workspaceRelativeOf",
  "writeAnnotations",
  "writeAtomic",
  "writeCapture",
  "writeDocMetaFile",
  "writeSidecarFile",
];

describe("core entry · exact set", () => {
  it(`should not leak internal symbols onto the public surface (${String(PUBLIC.length)}-item exact set)`, () => {
    // An exact set, not "at least contains": one extra internal symbol also goes red, and the error names the extra one.

    expect(Object.keys(coreEntry).sort()).toEqual(PUBLIC);
    for (const internal of ["resolveStyle", "readThemeCss", "THEME_ANCHOR_ID", "messageOf"]) {
      expect(Object.keys(coreEntry)).not.toContain(internal);
    }
  });
});

describe("result shapes and class identity", () => {
  it("should expose the ReadNodeResult shape with exactly four keys", () => {
    const keys: Record<keyof ReadNodeResult, true> = {
      html: true,
      annotations: true,
      truncated: true,
      diagnostics: true,
    };
    const result: ReadNodeResult = {
      html: "",
      annotations: [],
      truncated: false,
      diagnostics: [],
    };

    expect(Object.keys(keys).sort()).toEqual(["annotations", "diagnostics", "html", "truncated"]);
    expect(Object.keys(result).sort()).toEqual(Object.keys(keys).sort());
  });

  it("should keep HrError identity across two independent entry specifiers", async () => {
    const secondEntry: typeof coreEntry = await import("../../core/src/./index");
    const error = new secondEntry.HrError("locked", "from second entry");

    expect(secondEntry.HrError).toBe(HrError);
    expect(error).toBeInstanceOf(HrError);
  });

  it("should keep code readable from a consumer that only knows the public entry", () => {
    const error: unknown = new HrError("invalid_selector", "bad selector");

    if (!(error instanceof coreEntry.HrError)) {
      throw new Error("unreachable: core entry class identity must hold");
    }

    expect(error.code).toBe("invalid_selector");
  });
});
