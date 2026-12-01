// This layer owns the budget regression of a 2000-section outline — it must "fit and report
// clearly".
// This case is the most important gatekeeper: it goes red the moment diagnostic
// aggregation/throttling/truncation reporting degrades.
//
// Why this shape:
//   * `outline_node_without_id`'s message **contains no id**, so 2000 same-code diagnostics fold
//     into 2 (one each for `<section>` / `<h3>`), the message carrying the real count of "same
//     message 2000 times";
//   * `annotation_target_missing`'s message **contains a targetId**, so 2000 are all distinct →
//     only throttling by `code` applies: keep 3, the remaining 1997 go into "another N
//     diagnostics omitted";
//   * the two paths together push both "folding" and "throttling" onto real scale; an
//     implementation that hardcodes `count` or substitutes the scan limit goes red.
// Note: the task sheet said `invalid_hr_id`, but `buildOutline` does not run `validateDocument`
// (that is the model layer's facade); the outline-side counterpart is `outline_node_without_id`.
// It pins the same thing here, and the annotation code additionally pins the throttling.
// A legal id is `^[A-Za-z][A-Za-z0-9_-]{0,63}$`, so the counter-example here must be **non-letter
// first char** — `sec_0` does not work (it was a counter-example under the old grammar but is
// legal under the new one, which would silently turn this regression into a no-op).

import { describe, expect, it } from "vitest";

import { buildOutline, parseHtml } from "../src/index";
import type { Outline } from "../src/index";

const SECTIONS = 2000;
const ANNOTATIONS = 2000;

const badSection = (index: number): string =>
  `<section data-hr-id="1sec-${String(index)}"><h3 data-hr-id="1head-${String(index)}">标题 ${String(index)}</h3></section>`;

const keepSection = (index: number): string =>
  `<section data-hr-id="keep-${String(index)}"><h3 data-hr-id="keep-head-${String(index)}">保留 ${String(index)}</h3></section>`;

const metaWithMissingTargets = (): string =>
  JSON.stringify({
    annotations: Array.from({ length: ANNOTATIONS }, (_, index) => ({
      id: `ann-${String(index)}`,
      targetId: `missing-${String(index)}`,
      comment: "看这里",
      status: "pending_ai",
    })),
  });

const buildHuge = (): Outline =>
  buildOutline(
    parseHtml(
      `<article data-hr-id="doc"><script id="hr-meta">${metaWithMissingTargets()}</script>` +
        `${keepSection(0)}${keepSection(1)}${keepSection(2)}` +
        `${Array.from({ length: SECTIONS }, (_, index) => badSection(index)).join("")}</article>`,
    ),
  );

const codesOf = (outline: Outline): readonly string[] =>
  outline.diagnostics.map((diagnostic) => diagnostic.code);

describe("hr_outline · 2000-section budget regression", () => {
  const outline = buildHuge();

  it("should keep the whole outline under the 8KB budget", () => {
    expect(JSON.stringify(outline).length).toBeLessThanOrEqual(8192);
    expect(outline.nodes.length).toBeGreaterThan(0);
  });

  it("should keep diagnostics under 1024 bytes", () => {
    expect(JSON.stringify(outline.diagnostics).length).toBeLessThanOrEqual(1024);
  });

  it("should fold identical messages and report the real count", () => {
    const folded = outline.diagnostics.filter(
      (diagnostic) => diagnostic.code === "outline_node_without_id",
    );

    expect(folded.length).toBe(2);
    for (const diagnostic of folded) {
      expect(diagnostic.message).toContain(`同报文 ${String(SECTIONS)} 条`);
    }
  });

  it("should cap a distinct-message code at three entries", () => {
    expect(codesOf(outline).filter((code) => code === "annotation_target_missing").length).toBe(3);
  });

  it("should emit exactly one truncation report with the real omitted scale", () => {
    const truncated = outline.diagnostics.filter(
      (diagnostic) => diagnostic.code === "outline_truncated",
    );

    expect(truncated.length).toBe(1);
    expect(truncated[0]?.message).toContain(
      `另有 ${String(ANNOTATIONS - 3)} 条诊断省略（annotation_target_missing ${String(ANNOTATIONS - 3)} 条）`,
    );
  });
});
