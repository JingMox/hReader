// Absolute CPU-time budget for worst-case anchor matching (D99): a document
// dense in OPTIONAL boundary positions used to be O(n·m) per anchor — a ~1 MB
// body plus a 500-char needle took ~9 s in `resolveAnchor` / `docRelocatorOf`.
// The fused Shift-And is O(n·⌈m/64⌉), so each anchor must resolve far inside
// 100 ms. The complexity shape (a work counter, not wall time) is asserted in
// packages/core/tests/annotations/collapsed-anchor.test.ts; this file holds
// only the absolute budget (no coverage — see vitest.perf.config.ts).

import { describe, expect, it } from "vitest";

import { docRelocatorOf, resolveAnchor, type Annotation } from "@hreader/core";

const cpuMs = (): number => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};

// ~1 M non-space chars separated by OPTIONAL boundary whitespace → ~2 M
// collapsed positions, half of them optional — the verifier's adversarial
// document. `nodeIds: ["hr-a"]` matches the lost view's per-block scope.
const N = 1_000_000;

const lostViewDoc = () => ({
  text: "a ".repeat(N - 1) + "a",
  nodeIds: ["hr-a"],
  // every odd position is a boundary " " the needle may consume or skip
  optional: Array.from({ length: N - 1 }, (_, i) => i * 2 + 1),
});

const noteOf = (exact: string): Annotation => ({
  id: "an-perf",
  nodeId: "hr-a",
  anchor: { exact, prefix: "", suffix: "", start: 0 },
  note: "",
  status: "pending",
  createdAt: "2024-01-01T00:00:00.000Z",
});

describe("anchor matching · worst-case budget (D99)", () => {
  it("should resolve a 500-char fused needle in a 2M-optional-position doc in <100ms", () => {
    const doc = lostViewDoc();
    const started = cpuMs();
    const result = resolveAnchor(noteOf("a".repeat(500)), doc);
    const elapsed = cpuMs() - started;

    expect(result.ok).toBe(true);
    expect(elapsed).toBeLessThan(100);
  });

  it("should resolve a 500-char spaced needle in <100ms", () => {
    const doc = lostViewDoc();
    const started = cpuMs();
    const result = resolveAnchor(noteOf("a ".repeat(250).trimEnd()), doc);
    const elapsed = cpuMs() - started;

    expect(result.ok).toBe(true);
    expect(elapsed).toBeLessThan(100);
  });

  it("should report a 500-char nonexistent needle lost in <100ms", () => {
    const doc = lostViewDoc();
    const started = cpuMs();
    const result = resolveAnchor(noteOf("z".repeat(500)), doc);
    const elapsed = cpuMs() - started;

    expect(result).toEqual({ ok: false, reason: "anchor_lost" });
    expect(elapsed).toBeLessThan(100);
  });

  it("should relocate a cross-<br> needle in an a<br>a<br>… body in <100ms", () => {
    // The relocator's own adversarial shape: `a<br>` alternating — body text
    // "aaaa…" with a break at every other offset (~2 M collapsed positions).
    const html = `<html><body><article data-hr-id="hr-a"><p data-hr-id="hr-b">${"a<br>".repeat(N)}a</p></article></body></html>`;
    const relocate = docRelocatorOf(html);
    const started = cpuMs();
    const result = relocate({
      id: "an-perf",
      nodeId: "hr-a",
      anchor: { exact: "a".repeat(500), prefix: "", suffix: "", start: 0 },
      note: "",
      status: "pending",
      createdAt: "2024-01-01T00:00:00.000Z",
      author: "user",
      replies: [],
    });
    const elapsed = cpuMs() - started;

    expect(result.ok).toBe(true);
    expect(elapsed).toBeLessThan(100);
  });
});
