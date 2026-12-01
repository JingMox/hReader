// This layer owns `hr_outline`'s scale (10k nodes, 1MB document) and determinism.
// The absolute "1MB ≤150ms" budget and the wall-clock growth ratio live in
// tests/perf/outline.perf.test.ts — a timing bound false-reds under v8
// coverage instrumentation; only the deterministic node-visit bound stays here.

import { describe, expect, it, vi } from "vitest";

import type { drainStack } from "../src/html/stack";
import { buildOutline, parseHtml } from "../src/index";
import type { Outline } from "../src/index";

// Counts every task drained through the shared traversal boundary (html/stack):
// parse and the outline build both schedule their per-node work through
// `drainStack`, so the drained-task count is the pipeline's node-visit count —
// deterministic under any CPU load, unlike a wall-clock or CPU-time ratio.
const probe = vi.hoisted(() => ({ visits: 0 }));

vi.mock("../src/html/stack", async (importOriginal) => {
  const actual = await importOriginal<{ drainStack: typeof drainStack }>();
  return {
    ...actual,
    drainStack: function* <T>(stack: T[]): Generator<T> {
      for (const item of actual.drainStack(stack)) {
        probe.visits += 1;
        yield item;
      }
    },
  };
});

const REPEAT = 6;
const PARAGRAPH = "<p>这是一段用于测量体积的正文，包含中文与 English words 混排。</p>";

const sectionOf = (index: number): string =>
  `<section data-hr-id="sec-${String(index)}"><h2 data-hr-id="h-${String(index)}">第 ${String(index)} 节</h2>` +
  `${PARAGRAPH.repeat(REPEAT)}</section>`;

const documentOf = (sections: number): string =>
  `<article data-hr-id="doc">${Array.from({ length: sections }, (_unused, index) => sectionOf(index)).join("")}</article>`;

const flatHeadingsOf = (count: number): string =>
  `<article data-hr-id="doc">${Array.from(
    { length: count },
    (_unused, index) => `<h2 data-hr-id="h-${String(index)}">标题 ${String(index)}</h2>`,
  ).join("")}</article>`;

const nestedOf = (depth: number): string =>
  `<article data-hr-id="doc">${"<div>".repeat(depth)}<h2 data-hr-id="deep">深</h2>${"</div>".repeat(depth)}</article>`;

const outlineOf = (html: string): Outline => buildOutline(parseHtml(html));

/** Node visits of one parse + outline run, via the shared traversal boundary. */
const visitsFor = (html: string): number => {
  const before = probe.visits;
  outlineOf(html);
  return probe.visits - before;
};

describe("hr_outline · scale and determinism", () => {
  it("should be byte-identical across two calls (deterministic JSON)", () => {
    const html = documentOf(80);
    const first = JSON.stringify(outlineOf(html));
    const second = JSON.stringify(outlineOf(html));

    expect(second).toBe(first);
    expect(second.length).toBeGreaterThan(100);
  });

  // 10k nodes necessarily exceed the 8192B budget, so `nodes` gets truncated to ~92 — assert
  // "does not crash + exactly one truncation diagnostic", not "all retained" (the latter
  // contradicts the size cap).
  it("should truncate 10k flat headings to the byte budget with exactly one diagnostic", () => {
    const outline = outlineOf(flatHeadingsOf(10_000));

    expect(outline.nodes.length).toBeGreaterThan(50);
    expect(outline.nodes.length).toBeLessThan(10_000);
    expect(outline.diagnostics.filter((item) => item.code === "outline_truncated").length).toBe(1);
    expect(JSON.stringify(outline).length).toBeLessThanOrEqual(8192);
  }, 120_000);

  it("should keep the outline of a 10k-deep document without overflowing", () => {
    const outline = outlineOf(nestedOf(10_000));

    expect(outline.nodes.map((node) => node.id)).toEqual(["deep"]);
  }, 120_000);
});

describe("hr_outline · 1MB growth shape", () => {
  it("should grow traversal work linearly against a 1/10 reference on a 1MB document", () => {
    const big = documentOf(3_000);
    const small = documentOf(300);
    expect(big.length).toBeGreaterThanOrEqual(1_000_000);

    // Node visits, not milliseconds: the count is a pure function of input and
    // code, so contention cannot flake it the way the old CPU-time ratio did
    // (measured up to 15 under load against a bound of 20). Linear is ~10x the
    // visits; quadratic would be ~100x. The wall-clock ratio and the absolute
    // budget (150ms floor, 1500ms ceiling) live in tests/perf/outline.perf.test.ts.
    const smallVisits = visitsFor(small);
    const bigVisits = visitsFor(big);

    expect(
      bigVisits / smallVisits,
      `big/small node visits ${(bigVisits / smallVisits).toFixed(2)}`,
    ).toBeLessThanOrEqual(12);
  }, 120_000);
});
