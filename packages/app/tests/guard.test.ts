// This layer tests: `guard.ts`'s shape guards — array rejection, legal/illegal shapes of annotation lists and diff replies
// (no `as`, no reflection).

import { describe, expect, it } from "vitest";

import {
  isRecord,
  numberTextOf,
  stringOf,
  isAnnotationList,
  isDiffResponse,
  isDocMetaReply,
  isSearchReply,
} from "../src/guard.ts";

describe("guard · negative shape-guard cases", () => {
  it("should treat an array as not-a-record and reject wrong primitive types", () => {
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord("x")).toBe(false);
    expect(isRecord({})).toBe(true);
    expect(stringOf(1)).toBeUndefined();
    expect(numberTextOf(true)).toBeUndefined();
    expect(numberTextOf(3)).toBe("3");
  });
});

describe("guard · legal annotation-list shapes", () => {
  it("should accept an annotation envelope and reject everything else", () => {
    const card = { id: "an-1", nodeId: "hr-a", note: "n", status: "pending" as const };

    expect(isAnnotationList({ annotations: [card] })).toBe(true);
    expect(isAnnotationList({ annotations: [], lost: ["an-2"] })).toBe(true);
    // A resolved card carrying two time/note fields, a lost-anchor card carrying a `lost` string, an envelope carrying diagnostics:
    // all **legal** shapes the guard must let through — otherwise one extra server field and the frontend rejects the whole page.
    expect(
      isAnnotationList({
        annotations: [
          {
            ...card,
            status: "resolved",
            resolvedAt: "2026-01-01T00:00:00.000Z",
            resolutionNote: "已处理",
          },
          { ...card, id: "an-2", lost: "anchor_lost" },
        ],
        diagnostics: ["1 条批注缺 anchor，按整块处理"],
      }),
    ).toBe(true);
    expect(
      isAnnotationList({ annotations: [{ ...card, lost: "orphaned" }], diagnostics: [] }),
    ).toBe(true);
  });
});

describe("guard · illegal annotation-list shapes", () => {
  it("should reject an envelope whose fields carry the wrong type", () => {
    const card = { id: "an-1", nodeId: "hr-a", note: "n", status: "pending" as const };

    // A given field must be right: `lost` not being one of the two enum values or `diagnostics` not a string array must be rejected.
    expect(isAnnotationList({ annotations: [{ ...card, lost: "gone" }] })).toBe(false);
    expect(isAnnotationList({ annotations: [card], diagnostics: [1] })).toBe(false);
    expect(isAnnotationList({ annotations: [{ ...card, status: "done" }] })).toBe(false);
    // Missing `annotations` / not an array / not an object at all: false across the board — no "close enough" pass.
    expect(isAnnotationList({})).toBe(false);
    expect(isAnnotationList({ annotations: null })).toBe(false);
    expect(isAnnotationList({ annotations: "x" })).toBe(false);
    expect(isAnnotationList([])).toBe(false);
    expect(isAnnotationList(null)).toBe(false);
  });
});

describe("guard · search reply shape", () => {
  const hit = {
    path: "a.html",
    title: "甲",
    kind: "doc" as const,
    score: 1,
    snippet: "一段正文",
    highlights: [[0, 2] as const],
  };
  const reply = { results: [hit], total: 1, combine: "and" as const, truncated: false };

  it("should accept a search envelope (doc + annotation hits, optional diagnostics)", () => {
    expect(isSearchReply(reply)).toBe(true);
    expect(
      isSearchReply({
        ...reply,
        combine: "or",
        truncated: true,
        diagnostics: ["部分命中"],
        results: [
          { ...hit, kind: "annotation", annotationId: "an-1", highlights: [] },
          {
            ...hit,
            title: "",
            highlights: [
              [0, 1],
              [3, 4],
            ],
          },
        ],
      }),
    ).toBe(true);
  });

  it("should reject hits whose fields carry the wrong type", () => {
    // `kind` accepts only the two enum values; a present annotationId must be a string; every highlights pair must hold exactly two numbers.
    expect(isSearchReply({ ...reply, results: [{ ...hit, kind: "note" }] })).toBe(false);
    expect(isSearchReply({ ...reply, results: [{ ...hit, annotationId: 7 }] })).toBe(false);
    expect(isSearchReply({ ...reply, results: [{ ...hit, score: "1" }] })).toBe(false);
    expect(isSearchReply({ ...reply, results: [{ ...hit, snippet: 3 }] })).toBe(false);
    expect(isSearchReply({ ...reply, results: [{ ...hit, title: 1 }] })).toBe(false);
    expect(isSearchReply({ ...reply, results: [{ ...hit, path: 0 }] })).toBe(false);
    expect(isSearchReply({ ...reply, results: [{ ...hit, highlights: "x" }] })).toBe(false);
    expect(isSearchReply({ ...reply, results: [{ ...hit, highlights: [[0]] }] })).toBe(false);
    expect(isSearchReply({ ...reply, results: [{ ...hit, highlights: [[0, 1, 2]] }] })).toBe(false);
    expect(isSearchReply({ ...reply, results: [{ ...hit, highlights: [["0", 1]] }] })).toBe(false);
    expect(isSearchReply({ ...reply, results: [{ ...hit, highlights: [[0, "1"]] }] })).toBe(false);
    expect(isSearchReply({ ...reply, results: [{ ...hit, highlights: ["x"] }] })).toBe(false);
    expect(isSearchReply({ ...reply, results: [{ ...hit, highlights: [null] }] })).toBe(false);
    expect(isSearchReply({ ...reply, results: ["x"] })).toBe(false);
    expect(isSearchReply({ ...reply, results: [null] })).toBe(false);
  });

  it("should reject envelopes whose own fields are missing or mistyped", () => {
    expect(isSearchReply({ ...reply, results: null })).toBe(false);
    expect(isSearchReply({ ...reply, results: "x" })).toBe(false);
    expect(isSearchReply({ ...reply, total: "1" })).toBe(false);
    expect(isSearchReply({ ...reply, combine: "any" })).toBe(false);
    expect(isSearchReply({ ...reply, truncated: "no" })).toBe(false);
    expect(isSearchReply({ ...reply, diagnostics: [1] })).toBe(false);
    expect(isSearchReply({})).toBe(false);
    expect(isSearchReply(null)).toBe(false);
    expect(isSearchReply("x")).toBe(false);
    expect(isSearchReply([])).toBe(false);
  });
});

describe("guard · server diff shape guard", () => {
  it("should accept a diff envelope only when chunks is an array and degraded is boolean", () => {
    expect(
      isDiffResponse({ nodeId: "hr-a", chunks: [{ kind: "ins", text: "x" }], degraded: false }),
    ).toBe(true);
    expect(isDiffResponse({ nodeId: "hr-a", chunks: [], degraded: true })).toBe(true);
    expect(isDiffResponse({ nodeId: "hr-a", chunks: [{ kind: "same", text: "x" }] })).toBe(false);
    expect(isDiffResponse({ nodeId: "hr-a", chunks: [], degraded: "false" })).toBe(false);
    expect(isDiffResponse({ nodeId: "hr-a", chunks: {}, degraded: false })).toBe(false);
    // Missing `nodeId` is also rejected: the panel labels blocks by it — without it there is only guessing.
    expect(isDiffResponse({ chunks: [], degraded: false })).toBe(false);
    expect(isDiffResponse("nope")).toBe(false);
    // All three degradation levels carry a reason (one sentence, shown verbatim): if present it must be a string; non-string still rejected.
    expect(
      isDiffResponse({ nodeId: "hr-a", chunks: [], degraded: true, degradedReason: "块已重建" }),
    ).toBe(true);
    expect(isDiffResponse({ nodeId: "hr-a", chunks: [], degraded: true, degradedReason: 3 })).toBe(
      false,
    );
  });
});

describe("guard · doc meta reply shape", () => {
  const reply = {
    tags: ["园艺"],
    sourceUrl: "https://example.com/m",
    createdBy: "user",
    savedAt: "2024-01-01T00:00:00.000Z",
  };

  it("should accept the read shape, the all-null empty shape, and the write receipt's extra keys", () => {
    expect(isDocMetaReply(reply)).toBe(true);
    expect(isDocMetaReply({ tags: [], sourceUrl: null, createdBy: null, savedAt: null })).toBe(
      true,
    );
    // The POST reply adds changed/revision/diagnostics — the guard tolerates them.
    expect(isDocMetaReply({ ...reply, changed: true, revision: "r1", diagnostics: ["d"] })).toBe(
      true,
    );
    expect(isDocMetaReply({ ...reply, diagnostics: undefined })).toBe(true);
  });

  it("should reject wrong shapes in every field", () => {
    expect(isDocMetaReply({ ...reply, tags: "园艺" })).toBe(false);
    expect(isDocMetaReply({ ...reply, tags: [1] })).toBe(false);
    expect(isDocMetaReply({ ...reply, sourceUrl: 7 })).toBe(false);
    expect(isDocMetaReply({ ...reply, sourceUrl: undefined })).toBe(false);
    expect(isDocMetaReply({ ...reply, createdBy: 1 })).toBe(false);
    expect(isDocMetaReply({ ...reply, savedAt: false })).toBe(false);
    expect(isDocMetaReply({ ...reply, diagnostics: "d" })).toBe(false);
    expect(isDocMetaReply({ ...reply, diagnostics: [null] })).toBe(false);
    expect(isDocMetaReply({})).toBe(false);
    expect(isDocMetaReply(null)).toBe(false);
    expect(isDocMetaReply("x")).toBe(false);
  });
});
