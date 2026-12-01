// The capture preset's scrub boundary at the production caps. Full-size
// inputs (50 000 tokens, 5 MB of CSS text) under v8 coverage instrumentation
// pushed the unit-suite boundary test past its timeout, so the real-cap
// exactly-at/over-cap checks live here where nothing is instrumented; the
// unit suite covers the same boundary conditions with injected small bounds
// (packages/core/tests/capture/sanitize-capture.test.ts).

import { describe, expect, it } from "vitest";

import { sanitizeCaptureHtml } from "@hreader/core";

// Mirrors CSS_SCRUB_LIMITS in packages/core/src/css/scrub.ts.
const TOKEN_CAP = 50_000;
const BYTE_CAP = 5_000_000;

describe("capture scrub · production bounds", () => {
  it("should keep a stylesheet exactly at the token cap and drop one token over", () => {
    const atCap = sanitizeCaptureHtml(`<style>${";".repeat(TOKEN_CAP)}</style>`);
    expect(atCap).toContain(`<style>${";".repeat(TOKEN_CAP)}</style>`);
    const overCap = sanitizeCaptureHtml(`<style>${";".repeat(TOKEN_CAP + 1)}</style>`);
    expect(overCap).not.toContain("<style");
  });

  it("should keep a stylesheet exactly at the byte cap and drop one byte over", () => {
    const atCap = sanitizeCaptureHtml(`<style>${"a".repeat(BYTE_CAP)}</style>`);
    expect(atCap).toContain(`<style>${"a".repeat(BYTE_CAP)}</style>`);
    const overCap = sanitizeCaptureHtml(`<style>${"a".repeat(BYTE_CAP + 1)}</style>`);
    expect(overCap).not.toContain("<style");
  });
});
