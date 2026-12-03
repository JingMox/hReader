// This layer: the whitespace-collapsed matching domain (D93) — the ONE
// whitespace-insensitive rule both annotation views share (the lost view via
// `resolveAnchor`, the sidecar view via `docRelocatorOf`). Match offsets always
// index the RAW source text; failure modes stay named values.

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { matchAnchorInText, resolveAnchor } from "../../src/annotations/anchor";
import { bodyMapOf, bodyTextOf } from "../../src/annotations/body-text";
import type { Annotation, TextAnchor } from "../../src/annotations/model";
import { docRelocatorOf } from "../../src/annotations/relocate";
import type { SidecarAnnotation } from "../../src/annotations/sidecar-model";
import { parseHtml } from "../../src/html/parse";
import { normalizeWhitespace } from "../../src/html/text";
import { toDocumentModel, toMarkedModel } from "../../src/model/derive";

const anchorOf = (exact: string, patch: Partial<TextAnchor> = {}): TextAnchor => ({
  exact,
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

const sidecarOf = (
  anchor: TextAnchor,
  patch: Partial<SidecarAnnotation> = {},
): SidecarAnnotation => ({
  id: "an-00000000",
  anchor,
  note: "",
  status: "pending",
  createdAt: "2024-01-01T00:00:00.000Z",
  author: "user",
  replies: [],
  ...patch,
});

describe("matchAnchorInText · the shared whitespace rule", () => {
  it("should match an anchor whose spacing differs from the text's (double space)", () => {
    expect(matchAnchorInText("甲  乙", anchorOf("甲 乙"))).toEqual({
      ok: true,
      start: 0,
      end: 4,
    });
    expect(matchAnchorInText("甲  乙", anchorOf("甲  乙"))).toEqual({
      ok: true,
      start: 0,
      end: 4,
    });
  });

  it("should match across a newline inside a paragraph", () => {
    expect(matchAnchorInText("甲\n乙", anchorOf("甲 乙"))).toEqual({
      ok: true,
      start: 0,
      end: 3,
    });
    expect(matchAnchorInText("甲\n\n乙", anchorOf("甲 乙"))).toEqual({
      ok: true,
      start: 0,
      end: 4,
    });
  });

  it("should trim the anchor's edge whitespace — a selection can include it", () => {
    expect(matchAnchorInText("甲乙", anchorOf("  甲乙\n"))).toEqual({
      ok: true,
      start: 0,
      end: 2,
    });
  });

  it("should still require the whitespace a needle carries — '甲 乙' does not match '甲乙'", () => {
    expect(matchAnchorInText("甲乙", anchorOf("甲 乙"))).toEqual({
      ok: false,
      reason: "anchor_lost",
    });
  });

  it("should report anchor_lost for a whitespace-only or empty exact", () => {
    expect(matchAnchorInText("甲乙", anchorOf(" \t\n"))).toEqual({
      ok: false,
      reason: "anchor_lost",
    });
    expect(matchAnchorInText("甲乙", anchorOf(""))).toEqual({
      ok: false,
      reason: "anchor_lost",
    });
  });

  it("should not let a ZWSP vanish — it compares as a real character", () => {
    expect(matchAnchorInText("甲乙", anchorOf("甲\u200b乙"))).toEqual({
      ok: false,
      reason: "anchor_lost",
    });
    expect(matchAnchorInText("甲\u200b乙", anchorOf("甲\u200b乙"))).toEqual({
      ok: true,
      start: 0,
      end: 3,
    });
  });

  it("should compare prefix and suffix under the same rule — re-spaced context still disambiguates", () => {
    // Raw "先  AB 中 AB 后": the second "AB" carries the same letters but a
    // different neighbourhood — the re-spaced context picks the first one.
    const text = "先  AB 中 AB 后";
    const result = matchAnchorInText(text, anchorOf("AB", { prefix: "先  ", suffix: " 中" }));

    expect(result).toEqual({ ok: true, start: 3, end: 5 });
    expect(text.slice(3, 5)).toBe("AB");
  });

  it("should report ambiguous when no multi-hit candidate fits its context", () => {
    expect(matchAnchorInText("AB  AB", anchorOf("AB", { prefix: "X", suffix: "Y" }))).toEqual({
      ok: false,
      reason: "ambiguous",
    });
  });

  it("should map a hit covering a whitespace run back to raw offsets spanning the whole run", () => {
    expect(matchAnchorInText("a   b", anchorOf("a b"))).toEqual({ ok: true, start: 0, end: 5 });
  });

  it("should pick the hit closest to the recorded raw start, ties going to the earlier one", () => {
    expect(matchAnchorInText("ABxxAB", anchorOf("AB", { start: 2 }))).toEqual({
      ok: true,
      start: 0,
      end: 2,
    });
    expect(matchAnchorInText("ABxxAB", anchorOf("AB", { start: 3 }))).toEqual({
      ok: true,
      start: 4,
      end: 6,
    });
  });

  it("should stay linear-time on very long texts", () => {
    const head = "甲  乙\t丙\n".repeat(30_000);
    const text = `${head}目标${"丁 戊 ".repeat(30_000)}`;

    expect(matchAnchorInText(text, anchorOf("目标"))).toEqual({
      ok: true,
      start: 210_000,
      end: 210_002,
    });
    expect(matchAnchorInText(text, anchorOf("丁   戊", { start: 230_000 })).ok).toBe(true);
  });
});

describe("anchor matching · the lost view stays block-scoped", () => {
  it("should report lost for an anchor that only matches inside a different block", () => {
    const doc =
      '<html><body><article data-hr-id="hr-a"><p data-hr-id="hr-b">甲</p>' +
      '<p data-hr-id="hr-c">乙</p></article></body></html>';
    const block = toDocumentModel(parseHtml(doc)).children[0];

    // The lost view judges inside the annotation's own block only — "乙" lives in hr-c.
    const lostSide = resolveAnchor(noteOf(anchorOf("乙"), "hr-b"), {
      text: block?.text ?? "",
      nodeIds: ["hr-a", "hr-b", "hr-c"],
    });
    expect(lostSide).toEqual({ ok: false, reason: "anchor_lost" });

    // The relocator's whole-body fallback still finds it — the scope difference is kept, not merged.
    expect(docRelocatorOf(doc)(sidecarOf(anchorOf("乙"), { nodeId: "hr-b" }))).toEqual({
      ok: true,
      start: 1,
      end: 2,
      via: "body",
    });
  });
});

describe("anchor matching · the two domains agree on <br>/block boundaries (D97)", () => {
  it("should give the same found verdict on both sides of a <br> for either spelling", () => {
    const doc =
      '<html><body><article data-hr-id="hr-a"><p data-hr-id="hr-b">第一行<br>第二行</p>' +
      '<p data-hr-id="hr-c">乙</p></article></body></html>';
    const { model, boundaryMarks } = toMarkedModel(parseHtml(doc));
    const block = model.children[0];
    const nodeIds = ["hr-a", "hr-b", "hr-c"];

    // The block's model text carries the synthetic space at the <br>, marked as
    // OPTIONAL whitespace: both spellings match — the fused one skips the
    // position, the spaced one consumes it.
    expect(block?.text).toBe("第一行 第二行");
    expect(block === undefined ? [] : (boundaryMarks.get(block) ?? [])).toEqual([3]);

    const spaced = anchorOf("第一行 第二行");
    expect(
      resolveAnchor(noteOf(spaced, "hr-b"), {
        text: block?.text ?? "",
        nodeIds,
        optional: block === undefined ? [] : (boundaryMarks.get(block) ?? []),
      }),
    ).toEqual({ ok: true, start: 0, end: 7 });
    expect(docRelocatorOf(doc)(sidecarOf(spaced, { nodeId: "hr-b" }))).toEqual({
      ok: true,
      start: 0,
      end: 6,
      via: "node",
    });

    const fused = anchorOf("第一行第二行");
    expect(
      resolveAnchor(noteOf(fused, "hr-b"), {
        text: block?.text ?? "",
        nodeIds,
        optional: block === undefined ? [] : (boundaryMarks.get(block) ?? []),
      }),
    ).toEqual({ ok: true, start: 0, end: 7 });
    expect(docRelocatorOf(doc)(sidecarOf(fused, { nodeId: "hr-b" }))).toEqual({
      ok: true,
      start: 0,
      end: 6,
      via: "node",
    });
  });
});

describe("anchor matching · the annotator's fused spelling across boundaries (D97)", () => {
  // Replicates packages/app/src/annotator/run.ts's `exact = map.text.slice(start, end)`:
  // its `map.text` is the DOM twin of `bodyMapOf` — byte-identical raw body text,
  // so this slice is exactly what the annotator stores for a selection over the range.
  const annotatorExactOf = (doc: string, start: number, end: number): string =>
    bodyMapOf(parseHtml(doc)).text.slice(start, end);

  it("should find a selection across a <br> in both views", () => {
    const doc =
      '<html><body><article data-hr-id="hr-a"><p data-hr-id="hr-b">第一行<br>第二行</p>' +
      "</article></body></html>";
    const { model, boundaryMarks } = toMarkedModel(parseHtml(doc));
    const block = model.children[0];
    const exact = annotatorExactOf(doc, 0, 6);

    // The annotator's raw slice never contains the boundary space — "第一行第二行".
    expect(exact).toBe("第一行第二行");
    const anchor = anchorOf(exact);
    expect(
      resolveAnchor(noteOf(anchor, "hr-b"), {
        text: block?.text ?? "",
        nodeIds: ["hr-a", "hr-b"],
        optional: block === undefined ? [] : (boundaryMarks.get(block) ?? []),
      }),
    ).toEqual({ ok: true, start: 0, end: 7 });
    expect(docRelocatorOf(doc)(sidecarOf(anchor, { nodeId: "hr-b" }))).toEqual({
      ok: true,
      start: 0,
      end: 6,
      via: "node",
    });
  });

  it("should find a selection across </p><p> in both views", () => {
    // Unidentified <p>s carry no model node of their own: their text folds into
    // the identified container's own text with a separator each — one node, so
    // the block-scoped lost view and the relocator judge the same quote.
    const doc =
      '<html><body><article data-hr-id="hr-a"><blockquote data-hr-id="hr-b">' +
      "<p>第一行</p><p>第二行</p></blockquote></article></body></html>";
    const { model, boundaryMarks } = toMarkedModel(parseHtml(doc));
    const block = model.children[0];
    const exact = annotatorExactOf(doc, 0, 6);

    expect(block?.text).toBe("第一行 第二行");
    expect(exact).toBe("第一行第二行");
    const anchor = anchorOf(exact);
    expect(
      resolveAnchor(noteOf(anchor, "hr-b"), {
        text: block?.text ?? "",
        nodeIds: ["hr-a", "hr-b"],
        optional: block === undefined ? [] : (boundaryMarks.get(block) ?? []),
      }),
    ).toEqual({ ok: true, start: 0, end: 7 });
    expect(docRelocatorOf(doc)(sidecarOf(anchor, { nodeId: "hr-b" }))).toEqual({
      ok: true,
      start: 0,
      end: 6,
      via: "node",
    });
  });

  it("should find a selection across a nested block's enter boundary in both views", () => {
    const doc =
      '<html><body><article data-hr-id="hr-a"><blockquote data-hr-id="hr-b">' +
      "第一行<section>第二行</section>第三行</blockquote></article></body></html>";
    const { model, boundaryMarks } = toMarkedModel(parseHtml(doc));
    const block = model.children[0];
    const exact = annotatorExactOf(doc, 0, 6);

    expect(block?.text).toBe("第一行 第二行第三行");
    expect(exact).toBe("第一行第二行");
    const anchor = anchorOf(exact);
    expect(
      resolveAnchor(noteOf(anchor, "hr-b"), {
        text: block?.text ?? "",
        nodeIds: ["hr-a", "hr-b"],
        optional: block === undefined ? [] : (boundaryMarks.get(block) ?? []),
      }),
    ).toEqual({ ok: true, start: 0, end: 7 });
    expect(docRelocatorOf(doc)(sidecarOf(anchor, { nodeId: "hr-b" }))).toEqual({
      ok: true,
      start: 0,
      end: 6,
      via: "node",
    });
  });
});

describe("anchor matching · hostile inputs", () => {
  const HOSTILE_IDS = ["__proto__", "constructor", "prototype", "hasOwnProperty"];

  it.each(HOSTILE_IDS)(
    "should resolve a nodeId like %s on a foreign document through the attribute scan",
    (nodeId) => {
      const relocate = docRelocatorOf(`<div data-hr-id="${nodeId}">目标文本</div>`);

      expect(relocate(sidecarOf(anchorOf("目标文本"), { nodeId }))).toEqual({
        ok: true,
        start: 0,
        end: 4,
        via: "node",
      });
    },
  );

  it.each(HOSTILE_IDS)("should keep %s a plain array lookup in the lost view", (nodeId) => {
    const result = resolveAnchor(noteOf(anchorOf("目标文本"), nodeId), {
      text: "目标文本",
      nodeIds: HOSTILE_IDS,
    });

    expect(result).toEqual({ ok: true, start: 0, end: 4 });
  });
});

describe("property · the two views agree on found/lost (D93)", () => {
  // The model's full `\s` set feeds both the text and the re-spacing; ZWSP/ZWNJ/ZWJ
  // stay in the text alphabet on purpose — they are NOT whitespace and must not vanish.
  const WS_CHARS = [
    " ",
    "\t",
    "\n",
    "\v",
    "\f",
    "\r",
    "\u00a0",
    "\u1680",
    "\u2000",
    "\u2001",
    "\u2002",
    "\u2007",
    "\u2028",
    "\u2029",
    "\u202f",
    "\u205f",
    "\u3000",
    "\ufeff",
  ];
  const TEXT_CHARS = [
    "甲",
    "乙",
    "丙",
    "丁",
    "a",
    "b",
    "x",
    "。",
    "·",
    "\u200b",
    "\u200c",
    "\u200d",
  ];
  const charArb = fc.oneof(
    { weight: 2, arbitrary: fc.constantFrom(...WS_CHARS) },
    { weight: 3, arbitrary: fc.constantFrom(...TEXT_CHARS) },
  );
  const textArb = fc.array(charArb, { maxLength: 150 }).map((chars) => chars.join(""));
  const wsRunOf = (minLength: number) =>
    fc
      .array(fc.constantFrom(...WS_CHARS), { minLength, maxLength: 4 })
      .map((chars) => chars.join(""));
  // Recorded anchors mostly quote verbatim (identity re-spacing) and mostly do
  // not drag edge whitespace — the interesting cases get frequent coverage.
  const rewsArb = fc.oneof(
    { weight: 1, arbitrary: fc.constant<readonly string[]>([]) },
    { weight: 1, arbitrary: fc.array(wsRunOf(1), { maxLength: 8 }) },
  );
  const padArb = fc.oneof(
    { weight: 4, arbitrary: fc.constant("") },
    { weight: 1, arbitrary: wsRunOf(1) },
  );

  it("should give the same found/lost verdict in the lost view and the relocator, with raw offsets", () => {
    fc.assert(
      fc.property(
        textArb,
        fc.nat(),
        fc.nat(),
        rewsArb,
        padArb,
        padArb,
        (text, a, b, rews, padStart, padEnd) => {
          const doc =
            `<html><body><article data-hr-id="hr-a"><p data-hr-id="hr-b">${text}</p>` +
            "</article></body></html>";
          const parsed = parseHtml(doc);
          const model = toDocumentModel(parsed);
          const block = model.children[0];
          if (block === undefined) return;
          const bodyText = bodyTextOf(parsed);
          const nodeIds = [model.id, ...model.children.map((child) => child.id)];

          // Record a raw slice, then re-space every whitespace run in it — the
          // recorded `exact` may carry any spelling of the same collapsed quote,
          // plus random edge whitespace a selection can drag in.
          const s = Math.min(a, b) % (text.length + 1);
          const e = Math.max(a, b) % (text.length + 1);
          let runs = 0;
          const respaced = text
            .slice(s, e)
            .split(/(\s+)/u)
            .map((piece) =>
              /^\s+$/u.test(piece) ? (rews[runs++ % Math.max(rews.length, 1)] ?? piece) : piece,
            )
            .join("");
          const anchor = anchorOf(`${padStart}${respaced}${padEnd}`, { start: s });
          const annotation = noteOf(anchor, "hr-b");

          // `block.text` IS the lost view's haystack: lostOf joins the node texts
          // of the one matching block, then calls resolveAnchor.
          const lostSide = resolveAnchor(annotation, { text: block.text, nodeIds });
          const verdict = docRelocatorOf(doc)({ ...annotation, author: "user", replies: [] });

          expect(lostSide.ok).toBe(verdict.ok);
          if (verdict.ok) {
            // Offsets index the raw body text: the slice is the anchor modulo whitespace.
            expect(normalizeWhitespace(bodyText.slice(verdict.start, verdict.end))).toBe(
              normalizeWhitespace(anchor.exact),
            );
          }
        },
      ),
      { numRuns: 120 },
    );
  });
});
