// This layer: the resolution matrix of `annotations/anchor.ts` and the id stability of `model.ts`.
// Pure functions fed structures directly: each case asserts both `status` and the locating info
// it brings back (start/end or reason).

import { describe, expect, it } from "vitest";

import { resolveAnchor, type AnchorDocument } from "../../src/annotations/anchor";
import { annotationIdOf, type Annotation, type TextAnchor } from "../../src/annotations/model";

const TEXT = ["夜晚的城市", "行人稀少", "夜晚的城市", "灯火通明"].join("\n");

const doc = (text: string, nodeIds: readonly string[] = ["hr-a"]): AnchorDocument => ({
  text,
  nodeIds,
});

const anchorOf = (patch: Partial<TextAnchor> & { readonly exact: string }): TextAnchor => ({
  prefix: "",
  suffix: "",
  start: 0,
  ...patch,
});

const noteOf = (anchor: TextAnchor, nodeId = "hr-a"): Annotation => ({
  id: "an-00000000",
  nodeId,
  anchor,
  note: "",
  status: "pending",
  createdAt: "2024-01-01T00:00:00.000Z",
});

/** Assert success and return [start, end]; on failure print the reason too, so it is not "just undefined". */
const offsetsOf = (result: ReturnType<typeof resolveAnchor>): [number, number] => {
  if (!result.ok) throw new Error(`expected a successful parse, got anchor_lost: ${result.reason}`);
  return [result.start, result.end];
};

const reasonOf = (result: ReturnType<typeof resolveAnchor>): string =>
  result.ok ? `ok@${String(result.start)}` : result.reason;

describe("resolveAnchor · hits and disambiguation", () => {
  it("should resolve a unique occurrence to its exact character range", () => {
    const anchor = anchorOf({ exact: "行人稀少", start: 6 });
    const at = TEXT.indexOf("行人稀少");

    expect(offsetsOf(resolveAnchor(noteOf(anchor), doc(TEXT)))).toEqual([
      at,
      at + "行人稀少".length,
    ]);
  });

  it("should use prefix and suffix to pick one of two identical sentences", () => {
    const second = TEXT.indexOf("夜晚的城市", 1);
    const anchor = anchorOf({
      exact: "夜晚的城市",
      prefix: "\n",
      start: 0,
      suffix: "\n灯火通明",
    });

    expect(offsetsOf(resolveAnchor(noteOf(anchor), doc(TEXT)))).toEqual([
      second,
      second + "夜晚的城市".length,
    ]);
  });

  it("should fall back to the occurrence closest to the recorded start when both fit", () => {
    const second = TEXT.indexOf("夜晚的城市", 1);
    const nearSecond = anchorOf({ exact: "夜晚的城市", start: second });
    const nearFirst = anchorOf({ exact: "夜晚的城市", start: 1 });

    expect(offsetsOf(resolveAnchor(noteOf(nearSecond), doc(TEXT)))).toEqual([second, second + 5]);
    expect(offsetsOf(resolveAnchor(noteOf(nearFirst), doc(TEXT)))).toEqual([0, 5]);
  });
});

describe("resolveAnchor · self-overlap and adjacency", () => {
  it("should allow self-overlapping matches (aaa / aa has two starts)", () => {
    const overlapping = anchorOf({ exact: "aa", start: 2 });

    expect(offsetsOf(resolveAnchor(noteOf(overlapping), doc("aaa")))).toEqual([1, 3]);
  });
});

describe("resolveAnchor · position drift", () => {
  it("should follow a block that moved instead of reporting a loss", () => {
    const moved = ["灯火通明", "行人稀少", "夜晚的城市"].join("\n");
    const anchor = anchorOf({ exact: "行人稀少", start: 6 });
    const at = moved.indexOf("行人稀少");

    expect(offsetsOf(resolveAnchor(noteOf(anchor), doc(moved)))).toEqual([
      at,
      at + "行人稀少".length,
    ]);
  });
});

describe("resolveAnchor · failure is a return value", () => {
  it("should report orphaned when the block itself is gone", () => {
    const result = resolveAnchor(noteOf(anchorOf({ exact: "行人稀少" }), "hr-gone"), doc(TEXT));

    expect(reasonOf(result)).toBe("orphaned");
    expect(result.ok).toBe(false);
  });

  it("should adopt a unique hit even when the prefix was edited", () => {
    const anchor = anchorOf({ exact: "行人稀少", prefix: "白天的城市\n" });
    const at = TEXT.indexOf("行人稀少");

    expect(offsetsOf(resolveAnchor(noteOf(anchor), doc(TEXT)))).toEqual([
      at,
      at + "行人稀少".length,
    ]);
  });

  it("should report anchor_lost when the document text was replaced wholesale", () => {
    const replaced = "完全不同的正文，一个字都对不上";

    expect(reasonOf(resolveAnchor(noteOf(anchorOf({ exact: "行人稀少" })), doc(replaced)))).toBe(
      "anchor_lost",
    );
  });

  it("should report anchor_lost for an empty selection instead of matching position 0", () => {
    const result = resolveAnchor(noteOf(anchorOf({ exact: "" })), doc(TEXT));

    expect(reasonOf(result)).toBe("anchor_lost");
    expect(result).not.toHaveProperty("start");
  });

  it("should prefer orphaned over anchor_lost when both conditions hold", () => {
    const result = resolveAnchor(noteOf(anchorOf({ exact: "不存在" }), "hr-gone"), doc(TEXT));

    expect(reasonOf(result)).toBe("orphaned");
  });
});

describe("annotationIdOf · content hash, not a counter", () => {
  const anchor = anchorOf({ exact: "行人稀少", start: 6 });

  it("should be deterministic for the same input", () => {
    const one = annotationIdOf({ nodeId: "hr-a", anchor, createdAt: "2024-01-01T00:00:00.000Z" });
    const two = annotationIdOf({ nodeId: "hr-a", anchor, createdAt: "2024-01-01T00:00:00.000Z" });

    expect(one).toBe(two);
    expect(one).toMatch(/^an-[0-9a-f]{8}$/u);
  });

  it("should mint two ids for the same position when createdAt differs (nothing gets swallowed)", () => {
    const morning = annotationIdOf({ nodeId: "hr-a", anchor, createdAt: "2024-01-01T08:00:00Z" });
    const evening = annotationIdOf({ nodeId: "hr-a", anchor, createdAt: "2024-01-01T20:00:00Z" });

    expect(morning).not.toBe(evening);
  });

  it("should also separate ids by node and by offset", () => {
    const base = { nodeId: "hr-a", anchor, createdAt: "2024-01-01T00:00:00.000Z" };
    const otherNode = annotationIdOf({ ...base, nodeId: "hr-b" });
    const otherStart = annotationIdOf({ ...base, anchor: { ...anchor, start: 7 } });

    expect(new Set([annotationIdOf(base), otherNode, otherStart]).size).toBe(3);
  });
});

describe("resolveAnchor · context mismatch", () => {
  it("should adopt a unique hit even when the stored prefix does not fit", () => {
    const result = resolveAnchor(noteOf(anchorOf({ exact: "正文", prefix: "错的前文" })), {
      text: "前文正文后文",
      nodeIds: ["hr-a"],
    });

    expect(result).toEqual({ ok: true, start: 2, end: 4 });
  });

  it("should adopt a unique hit even when the stored suffix does not fit", () => {
    const result = resolveAnchor(noteOf(anchorOf({ exact: "正文", suffix: "错的" })), {
      text: "前文正文后文",
      nodeIds: ["hr-a"],
    });

    expect(result).toEqual({ ok: true, start: 2, end: 4 });
  });

  it("should report ambiguous when every multi-hit candidate fails its context", () => {
    const result = resolveAnchor(noteOf(anchorOf({ exact: "AB", prefix: "X", suffix: "Y" })), {
      text: "ABAB",
      nodeIds: ["hr-a"],
    });

    expect(result).toEqual({ ok: false, reason: "ambiguous" });
  });
});

describe("resolveAnchor · optional boundary spaces (D97)", () => {
  it("should let the fused spelling skip a marked boundary space", () => {
    const result = resolveAnchor(noteOf(anchorOf({ exact: "第一行第二行" })), {
      text: "第一行 第二行",
      nodeIds: ["hr-a"],
      optional: [3],
    });

    expect(result).toEqual({ ok: true, start: 0, end: 7 });
  });

  it("should keep refusing the fused spelling when the space is NOT marked", () => {
    const result = resolveAnchor(noteOf(anchorOf({ exact: "第一行第二行" })), {
      text: "第一行 第二行",
      nodeIds: ["hr-a"],
    });

    expect(result).toEqual({ ok: false, reason: "anchor_lost" });
  });

  it("should still let a needle space consume the marked position", () => {
    const result = resolveAnchor(noteOf(anchorOf({ exact: "第一行 第二行" })), {
      text: "第一行 第二行",
      nodeIds: ["hr-a"],
      optional: [3],
    });

    expect(result).toEqual({ ok: true, start: 0, end: 7 });
  });

  it("should keep context disambiguation working across skipped boundaries", () => {
    // Two "乙" hits: the first's prefix ("x") does not fit; the second sits right
    // after a boundary, so the fused prefix "甲" reaches across the marked space.
    const result = resolveAnchor(noteOf(anchorOf({ exact: "乙", prefix: "甲" })), {
      text: "x乙 甲 乙",
      nodeIds: ["hr-a"],
      optional: [4],
    });

    expect(result).toEqual({ ok: true, start: 5, end: 6 });
  });

  it("should let a suffix reach across a marked boundary the same way", () => {
    const result = resolveAnchor(noteOf(anchorOf({ exact: "乙", suffix: "甲" })), {
      text: "乙 甲 乙 甲",
      nodeIds: ["hr-a"],
      optional: [1],
    });

    expect(result).toEqual({ ok: true, start: 0, end: 1 });
  });
});
