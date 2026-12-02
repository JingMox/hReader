// This layer: the "no host absolute paths in human receipts" contract at the formatter boundary —
// every `human*` renderer fed an absolute-spelling input must still print only displayed spellings.
//
// The caller contract: `path`/`out`/`dir` params arrive already display-mapped by the command layer,
// and a few record fields are declared workspace-relative by their producers (`MetaReport.path`,
// `SearchHit.path`, `IssueShape.path`; `LintHit.path` is a block id, not a file path). Everything else
// a result carries is raw internals — here planted as `/private/ws/…` absolutes, so any
// formatter-owned path field that leaks (the `restoredFrom` hole this guards) fails the sweep.

import { describe, expect, it } from "vitest";

import type { ExtractStyleResult } from "@hreader/core";

import { assertNoHostPaths } from "../../../tests/adversarial/no-host-paths";
import {
  humanAnnotationsList,
  humanAnnotationsMigrate,
  humanBlockPatch,
  humanBlocks,
  humanCheck,
  humanDiagnostic,
  humanExport,
  humanExportWritten,
  humanImport,
  humanLint,
  humanMeta,
  humanNew,
  humanNormalizeWritten,
  humanOutline,
  humanPatch,
  humanPdf,
  humanPng,
  humanRead,
  humanSearch,
  humanServe,
  humanStyle,
  humanStyleExtract,
  humanTemplateList,
  humanTemplateNew,
  humanTemplateSave,
  humanTemplateShow,
  humanThumb,
  humanTone,
  humanUndo,
} from "../src/output";

/** The fake host workspace the planted absolutes live under — a root the checker always flags. */
const WS = "/private/ws";
const ABS = `${WS}/docs/a.html`;
const SNAP = `${WS}/.hreader/history/snap-a.html`;
const REL = "docs/a.html";
const REL_SNAP = ".hreader/history/snap-a.html";

const SPEC = {
  spec: { id: "s", name: "n", description: "", inheritsVisual: "v", language: {} },
  yaml: "a: b\n",
  stats: { paragraphs: 2, sentences: 3, averageSentenceChars: 1.5, maxParagraphSentences: 2 },
} as unknown as ExtractStyleResult;

/** Every human receipt formatter, rendered once with absolutes planted in its result fields. */
const RECEIPTS: readonly (readonly [name: string, render: () => string])[] = [
  // `html` is document content printed verbatim, not a path field — it stays benign.
  [
    "humanExport",
    () => humanExport({ html: "<p>正文</p>", bytes: 10, droppedImages: 0, slides: false }),
  ],
  ["humanExportWritten", () => humanExportWritten("exports/o.html", 10)],
  [
    "humanPdf",
    () => humanPdf({ base64: "", bytes: 1, pages: 1, outline: 0, out: SNAP }, "exports/o.pdf"),
  ],
  [
    "humanPng",
    () =>
      humanPng(
        { base64: "", bytes: 1, width: 1, height: 1, clipped: false, out: SNAP },
        "exports/o.png",
      ),
  ],
  [
    "humanThumb",
    () => humanThumb({ base64: "", bytes: 1, width: 600, height: 400, out: SNAP }, "exports/t.png"),
  ],
  [
    "humanOutline",
    () =>
      humanOutline(
        {
          nodes: [{ id: "hr-a", tag: "h1", level: 1, text: "t", wordCount: 1, children: [] }],
          pendingAnnotations: [],
          wordCount: 1,
          diagnostics: [],
        },
        REL,
        "hr-a",
      ),
  ],
  ["humanDiagnostic", () => humanDiagnostic({ code: "x", severity: "warning", message: "m" })],
  [
    "humanBlocks",
    () => humanBlocks({ blocks: [{ address: "css:h1@abcd1234", tag: "h1", textPreview: "t" }] }),
  ],
  [
    "humanRead",
    () => humanRead({ html: "<p>x</p>", annotations: [], truncated: false, diagnostics: [] }),
  ],
  [
    "humanPatch",
    () =>
      humanPatch(
        {
          path: ABS,
          bytes: 1,
          newIds: ["hr-9"],
          replacedIds: [],
          warnings: [],
          historyPath: SNAP,
          changed: true,
          undoable: true,
        },
        REL,
      ),
  ],
  [
    "humanBlockPatch",
    () =>
      humanBlockPatch(
        {
          path: ABS,
          bytes: 1,
          newIds: [],
          replacedIds: [],
          warnings: [],
          historyPath: SNAP,
          changed: true,
          undoable: true,
          address: "css:h1@abcd1234",
        },
        REL,
      ),
  ],
  [
    "humanLint",
    () =>
      humanLint({ hits: [{ path: "hr-a", offset: 0, word: "w", excerpt: "e" }], truncated: false }),
  ],
  ["humanTone", () => humanTone("prompt")],
  ["humanStyle", () => humanStyle({ path: ABS, bytes: 1, changed: true }, REL)],
  ["humanServe", () => humanServe({ port: 8123, token: "t", pid: 42, workspace: WS }, "docs")],
  [
    "humanUndo",
    () =>
      humanUndo({ path: ABS, bytes: 1, restoredFrom: SNAP, sha256: "a".repeat(64) }, REL, REL_SNAP),
  ],
  [
    "humanNormalizeWritten",
    () =>
      humanNormalizeWritten(
        { path: ABS, needsNormalize: false, injected: 1, html: "<p/>", bytes: 1, changed: true },
        REL,
      ),
  ],
  ["humanStyleExtract", () => humanStyleExtract(SPEC, "docs/voice.yaml")],
  ["humanCheck · empty", () => humanCheck([], REL)],
  [
    "humanCheck · issues",
    () => humanCheck([{ code: "c", severity: "warning", message: "m", path: REL }], REL),
  ],
  ["humanNew", () => humanNew({ path: ABS, kind: "doc", title: "t", bytes: 1 }, REL)],
  [
    "humanImport",
    () =>
      humanImport(
        {
          kind: "note",
          title: "t",
          titleSource: "title",
          trunk: "main",
          trunkTag: undefined,
          sections: 1,
          removedElements: 0,
          strippedAttributes: 0,
          discarded: [],
        },
        REL,
        10,
      ),
  ],
  [
    "humanTemplateList",
    () =>
      humanTemplateList([
        { id: "t", name: "n", description: "d", format: "html", tags: ["x"], source: "workspace" },
      ]),
  ],
  [
    "humanTemplateShow",
    () =>
      humanTemplateShow(
        {
          manifest: { id: "t", name: "n", description: "d", version: 1, format: "html", tags: [] },
          source: "workspace",
          entry: "<p/>",
          style: "s",
          guide: "g",
          assets: ["assets/a.css"],
        },
        { entry: 1, style: 1, guide: 1 },
      ),
  ],
  [
    "humanTemplateNew",
    () =>
      humanTemplateNew(
        { path: ABS, template: "blank-html", title: null, bytes: 1, assets: [] },
        REL,
      ),
  ],
  [
    "humanTemplateSave",
    () =>
      humanTemplateSave(
        { id: "t", dir: SNAP, format: "html", scope: "workspace", assets: [] },
        ".hreader/templates/t",
      ),
  ],
  [
    "humanAnnotationsList",
    () =>
      humanAnnotationsList(
        [
          {
            source: "sidecar",
            annotation: {
              id: "a1",
              nodeId: "hr-a",
              anchor: { exact: "x", prefix: "", suffix: "", start: 0 },
              note: "n",
              status: "pending",
              createdAt: "t",
              author: "user",
              replies: [],
            },
            anchor: { ok: true, start: 0, end: 1, via: "selector" },
          },
        ],
        REL,
      ),
  ],
  [
    "humanAnnotationsMigrate",
    () =>
      humanAnnotationsMigrate(
        { migrated: 1, skipped: 0, changed: true, historyPath: SNAP, diagnostics: [] },
        REL,
      ),
  ],
  // `report.path` is the caller's display spelling (metaCommand hands over the workspace-relative file).
  ["humanMeta", () => humanMeta({ path: REL, meta: { tags: [] }, changed: true, diagnostics: [] })],
  // `hit.path` is workspace-relative by core's search contract.
  [
    "humanSearch",
    () =>
      humanSearch({
        total: 1,
        combine: "and",
        truncated: false,
        diagnostics: [],
        results: [
          { path: REL, title: "t", kind: "doc", tags: [], score: 1, snippet: "s", highlights: [] },
        ],
      }),
  ],
];

describe("human receipts · no host paths at the formatter boundary", () => {
  it.each(RECEIPTS)("should print no absolute path in %s", (_name, render) => {
    const output = render();
    expect(output).not.toBe("");
    assertNoHostPaths(output, [WS]);
  });
});
