import { describe, expect, it } from "vitest";

import * as coreEntry from "../../core/src/index";
import { HrError } from "../../core/src/index";
import type { ReadNodeResult } from "../../core/src/index";

// `@hreader/core` 的公开面由契约定义；这里钉住当时追加的 3 个 HTML 函数。
// 断言策略（为什么这不是放水）：
//   1. 规格成员逐条点名 —— 少一个就红，报错直接指到缺的名字；
//   2. 额外键只允许"规格表里没有"的，且报错信息是"多出了谁" —— 内部符号漏出仍然红。
// 旧的 `toEqual(["HrError"])` 是快照式断言：它每张卡都会因合法扩面变红，而红的原因和
// "实现漏了一个函数"长得一模一样。双表把两种失败区分开，判据仍来自规格（REQUIRED 列表）。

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
  "toDocumentModel",
  "undoPatch",
  "userStyleDir",
  "validateDocument",
  "writeAnnotations",
  "writeAtomic",
  "writeCapture",
  "writeDocMetaFile",
  "writeSidecarFile",
];

describe("core entry · 精确集", () => {
  it(`should not leak internal symbols onto the public surface (${String(PUBLIC.length)}-item exact set)`, () => {
    // 精确集而不是"至少含有"：多一个内部符号也红，报错直接点名多出来的那个。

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
