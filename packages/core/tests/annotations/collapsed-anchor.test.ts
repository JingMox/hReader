// This layer: the whitespace-collapsed matching domain (D93) — the ONE
// whitespace-insensitive rule both annotation views share (the lost view via
// `resolveAnchor`, the sidecar view via `docRelocatorOf`). Match offsets always
// index the RAW source text; failure modes stay named values.

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  matchAnchorInCollapsed,
  matchAnchorInText,
  resolveAnchor,
  type AnchorResult,
  type MatchWork,
} from "../../src/annotations/anchor";
import {
  collapsedTextOf,
  collapseRuns,
  type CollapsedText,
} from "../../src/annotations/collapsed-text";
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

describe("anchor matching · worst-case linear (D99)", () => {
  // The pre-D99 matcher kept as a semantic reference: one left→right scan per
  // candidate (consume equal, skip optional, else fail) plus right-to-left /
  // left-to-right context walks. The fused Shift-And must give identical
  // verdicts on every input.
  const refHitsOf = (view: CollapsedText, needle: string): { start: number; end: number }[] => {
    const hits: { start: number; end: number }[] = [];
    for (let start = 0; start + needle.length <= view.text.length; start += 1) {
      if (view.text[start] !== needle[0]) continue;
      let at = start;
      let j = 0;
      while (at < view.text.length && j < needle.length) {
        if (view.text[at] === needle[j]) {
          at += 1;
          j += 1;
        } else if (view.optional[at] === true) {
          at += 1;
        } else {
          break;
        }
      }
      if (j === needle.length) hits.push({ start, end: at });
    }
    return hits;
  };

  const refFitsContext = (
    view: CollapsedText,
    at: number,
    end: number,
    prefix: string,
    suffix: string,
  ): boolean => {
    let prefixOk = true;
    for (let i = at - 1, j = prefix.length - 1; i >= 0 && j >= 0;) {
      if (view.text[i] === prefix[j]) {
        i -= 1;
        j -= 1;
      } else if (view.optional[i] === true) {
        i -= 1;
      } else {
        prefixOk = false;
        break;
      }
    }
    let suffixOk = true;
    for (let i = end, j = 0; i < view.text.length && j < suffix.length;) {
      if (view.text[i] === suffix[j]) {
        i += 1;
        j += 1;
      } else if (view.optional[i] === true) {
        i += 1;
      } else {
        suffixOk = false;
        break;
      }
    }
    return prefixOk && suffixOk;
  };

  const refMatch = (
    view: CollapsedText,
    anchor: TextAnchor,
    regions?: readonly { start: number; end: number }[],
  ): AnchorResult => {
    const exact = normalizeWhitespace(anchor.exact);
    const prefix = collapseRuns(anchor.prefix);
    const suffix = collapseRuns(anchor.suffix);
    if (exact === "") return { ok: false, reason: "anchor_lost" };
    const boundOf = (offset: number): number =>
      view.lengthBefore[Math.min(Math.max(offset, 0), view.lengthBefore.length - 1)] ?? 0;
    const bounds = regions?.map((region) => ({
      start: boundOf(region.start),
      end: boundOf(region.end),
    }));
    const hits = refHitsOf(view, exact).filter(
      (hit) =>
        bounds === undefined ||
        bounds.some((region) => hit.start >= region.start && hit.end <= region.end),
    );
    if (hits.length === 0) return { ok: false, reason: "anchor_lost" };
    const spanOf = (index: number): { start: number; end: number } =>
      view.spans[index] ?? { start: 0, end: 0 };
    const rawRangeOf = (hit: { start: number; end: number }) => ({
      start: spanOf(hit.start).start,
      end: spanOf(hit.end - 1).end,
    });
    const single = hits.reduce((found) => found);
    if (hits.length === 1) return { ok: true, ...rawRangeOf(single) };
    const fitting = hits.filter((hit) => refFitsContext(view, hit.start, hit.end, prefix, suffix));
    if (fitting.length === 0) return { ok: false, reason: "ambiguous" };
    const best = fitting.reduce((closest, hit) =>
      Math.abs(spanOf(hit.start).start - anchor.start) <
      Math.abs(spanOf(closest.start).start - anchor.start)
        ? hit
        : closest,
    );
    return { ok: true, ...rawRangeOf(best) };
  };

  it("should agree with the linear-scan reference on every verdict", () => {
    const unitArb = fc.oneof(
      { weight: 3, arbitrary: fc.constantFrom("a", "b", "c") },
      { weight: 2, arbitrary: fc.constantFrom(" ", "\n", "\t") },
    );
    const rawArb = fc.array(unitArb, { maxLength: 80 }).map((chars) => chars.join(""));
    const marksArb = fc
      .array(fc.nat(90), { maxLength: 15 })
      .map((xs) => [...new Set(xs)].sort((a, b) => a - b));
    const optionsArb = fc.oneof(
      fc.constant(undefined),
      marksArb.map((optional) => ({ optional })),
      marksArb.map((breaks) => ({ breaks })),
    );
    const freeExactArb = fc.array(unitArb, { maxLength: 16 }).map((chars) => chars.join(""));
    const ctxArb = fc.oneof(
      { weight: 3, arbitrary: fc.constant("") },
      {
        weight: 3,
        arbitrary: fc.array(unitArb, { minLength: 1, maxLength: 8 }).map((cs) => cs.join("")),
      },
      { weight: 1, arbitrary: fc.constantFrom(" ", "  ", "\n\t") },
    );
    const regionArb = fc.oneof(
      { weight: 3, arbitrary: fc.constant(undefined) },
      {
        weight: 1,
        arbitrary: fc
          .tuple(fc.nat(80), fc.nat(80))
          .map(([a, b]) => [{ start: Math.min(a, b), end: Math.max(a, b) }]),
      },
    );
    fc.assert(
      fc.property(
        rawArb,
        optionsArb,
        fc.nat(),
        fc.nat(),
        fc.nat(3),
        freeExactArb,
        ctxArb,
        ctxArb,
        fc.nat(200),
        regionArb,
        (raw, options, sliceA, sliceB, style, freeExact, prefix, suffix, start, regions) => {
          // Four exact spellings: verbatim slice, fused (whitespace removed —
          // the annotator's cross-boundary spelling), canonical re-spacing,
          // and an arbitrary string.
          const lo = Math.min(sliceA, sliceB) % (raw.length + 1);
          const hi = Math.max(sliceA, sliceB) % (raw.length + 1);
          const slice = raw.slice(lo, hi);
          const exact =
            style === 0
              ? slice
              : style === 1
                ? slice.replace(/\s+/gu, "")
                : style === 2
                  ? slice.replace(/\s+/gu, " ")
                  : freeExact;
          const view = collapsedTextOf(raw, options);
          const anchor = anchorOf(exact, { prefix, suffix, start });
          expect(matchAnchorInCollapsed(view, anchor, regions)).toEqual(
            refMatch(view, anchor, regions),
          );
        },
      ),
      { numRuns: 1500 },
    );
  });

  it("should keep per-anchor work linear — doubling the haystack doubles word ops", () => {
    // `units` counts Shift-And word operations: elements × ⌈needle/64⌉, so the
    // ratio is exact rather than a wall-time heuristic.
    const dense = (n: number) =>
      collapsedTextOf("a".repeat(n), {
        breaks: Array.from({ length: n - 1 }, (_, i) => i + 1),
      });
    const small: MatchWork = { units: 0 };
    const large: MatchWork = { units: 0 };
    matchAnchorInCollapsed(dense(5_000), anchorOf("a".repeat(40)), undefined, small);
    matchAnchorInCollapsed(dense(10_000), anchorOf("a".repeat(40)), undefined, large);
    expect(large.units / small.units).toBe(2);
    const wide: MatchWork = { units: 0 };
    matchAnchorInCollapsed(dense(10_000), anchorOf("a".repeat(80)), undefined, wide);
    expect(wide.units / large.units).toBe(2);
  });

  it("should disambiguate a hit with an all-whitespace prefix or suffix", () => {
    const view = collapsedTextOf("a a a");
    // Three hits at raw 0, 2, 4; prefix " " demands whitespace before the hit:
    // only the hit at raw 0 and the interior hits satisfy it — nearest to 10.
    expect(matchAnchorInCollapsed(view, anchorOf("a", { prefix: " ", start: 10 }))).toEqual({
      ok: true,
      start: 4,
      end: 5,
    });
    expect(matchAnchorInCollapsed(view, anchorOf("a", { suffix: " ", start: 0 }))).toEqual({
      ok: true,
      start: 0,
      end: 1,
    });
    // Adjacent letters carry no gap class: a hit glued to its predecessor
    // rejects the all-whitespace context.
    const glued = collapsedTextOf("a aa");
    expect(matchAnchorInCollapsed(glued, anchorOf("a", { suffix: " ", start: 1 }))).toEqual({
      ok: true,
      start: 0,
      end: 1,
    });
  });

  it("should treat out-of-text context as satisfied at both edges", () => {
    const view = collapsedTextOf("a a");
    // First hit sits at the text edge: a nonempty prefix cannot refute it.
    expect(matchAnchorInCollapsed(view, anchorOf("a", { prefix: "x" }))).toEqual({
      ok: true,
      start: 0,
      end: 1,
    });
    // Last hit: a nonempty suffix cannot refute it either.
    expect(matchAnchorInCollapsed(view, anchorOf("a", { suffix: "x", start: 4 }))).toEqual({
      ok: true,
      start: 2,
      end: 3,
    });
  });

  it("should clip converged-run hits against overlapping and narrow regions", () => {
    // The first char's edge gap makes it its own run, so "aaaaaa" is runs
    // [0,1) + [1,6): the converged tail reports ends 3..5 as one range.
    const view = collapsedTextOf("aaaaaa");
    // Overlapping regions: [0,6) admits the whole tail, [0,4) only its first
    // hit — the second interval clamps past the first's tail to nothing.
    expect(
      matchAnchorInCollapsed(view, anchorOf("aa"), [
        { start: 0, end: 6 },
        { start: 0, end: 4 },
      ]),
    ).toEqual({ ok: true, start: 0, end: 2 });
    // A region covering only the run's tail: no scattered hit precedes the
    // run emission, so the intervals fill into an empty range table.
    expect(matchAnchorInCollapsed(view, anchorOf("aa"), [{ start: 2, end: 4 }])).toEqual({
      ok: true,
      start: 2,
      end: 4,
    });
  });

  it("should pick the earliest fitting hit after walking several ranges", () => {
    // Hits end at ranks 0, 2, 4 — three separate ranges — so resolving the
    // i-th hit walks the range list, and the closest-to-start winner reads
    // back through the cursor.
    const view = collapsedTextOf("a a a");
    expect(matchAnchorInCollapsed(view, anchorOf("a", { prefix: " ", start: 0 }))).toEqual({
      ok: true,
      start: 0,
      end: 1,
    });
  });

  it("should run context scans over converged uniform runs", () => {
    // A single-char text is one uniform run: the context scans hit the
    // converged-tail path (the run reports hit ranges, not per-element hits).
    const view = collapsedTextOf("a".repeat(12));
    expect(
      matchAnchorInCollapsed(view, anchorOf("aa", { prefix: "aa", suffix: "aa", start: 0 })),
    ).toEqual({ ok: true, start: 0, end: 2 });
    // A boundary-marked uniform run: the optional gap keeps the context scan
    // converged while every gap is still real text for the junction check.
    const marked = collapsedTextOf("a".repeat(12), {
      breaks: Array.from({ length: 11 }, (_, i) => i + 1),
    });
    expect(
      matchAnchorInCollapsed(marked, anchorOf("aa", { prefix: "a", suffix: "a", start: 0 })),
    ).toEqual({ ok: true, start: 0, end: 2 });
  });
});
