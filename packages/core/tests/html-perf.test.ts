import { describe, expect, it, vi } from "vitest";

import type { drainStack } from "../src/html/stack";
import { injectNodeIds, parseHtml, serializeHtml } from "../src/index";

const TIMEOUT_MS = 120_000;

// Counts every task drained through the shared traversal boundary (html/stack):
// parse and inject both schedule their per-node work through `drainStack`, so
// the drained-task count is the pipeline's node-visit count — deterministic
// under any CPU load, unlike a wall-clock or CPU-time ratio.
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

const paragraph = (index: number): string =>
  `第 ${String(index)} 段：` +
  "读写分离、主从复制与脑裂取舍的工程判断，必须在具体延迟预算与一致性语义下讨论。".repeat(4);

const section = (index: number): string =>
  `<section><h2>标题 ${String(index)}</h2><p>${paragraph(index)}</p><p>${paragraph(index + 1)}</p></section>`;

const buildDocument = (sections: number): string => {
  const parts: string[] = ["<!DOCTYPE html><html><head><title>bench</title></head><body><article>"];
  for (let index = 0; index < sections; index += 1) {
    parts.push(section(index));
  }
  parts.push("</article></body></html>");
  return parts.join("");
};

/** Node visits of one parse + inject run, via the shared traversal boundary. */
const visitsFor = (html: string): number => {
  const before = probe.visits;
  injectNodeIds(parseHtml(html));
  return probe.visits - before;
};

describe("perf · 1MB document", () => {
  it(
    "should scale traversal work sub-quadratically when the document grows 4x",
    () => {
      // The wall-clock version of this check and the absolute 300ms budget both
      // live in tests/perf/html.perf.test.ts; here the bound counts node visits
      // instead — deterministic, no timing. Linear is ~4x, quadratic ~16x.
      const small = visitsFor(buildDocument(750));
      const large = visitsFor(buildDocument(3000));

      expect(
        large / small,
        `large/small node visits ${(large / small).toFixed(2)}`,
      ).toBeLessThanOrEqual(4.8);
    },
    TIMEOUT_MS,
  );
});

describe("perf · 10k deep nesting", () => {
  it(
    "should inject and serialize a 10k-deep tree without RangeError",
    () => {
      const depth = 10_000;
      const html = `<article>${"<section>".repeat(depth - 1)}x${"</section>".repeat(depth - 1)}</article>`;

      const injected = injectNodeIds(parseHtml(html));
      const printed = serializeHtml(injected.parsed);

      // The outermost article itself is also an injection target, so the count is depth (article + 9999 levels of section).
      expect(injected.injected).toHaveLength(depth);
      expect(printed.length).toBeGreaterThan(html.length);
    },
    TIMEOUT_MS,
  );
});
