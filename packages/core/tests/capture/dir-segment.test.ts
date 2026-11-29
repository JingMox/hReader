// This layer: isCaptureDirSegment — the Unicode dir-segment allowlist (NFC-only input,
// letters/numbers/marks plus `_`/`-` and single internal spaces, no dots, length cap),
// and the slug/validator invariants exercised with fast-check.

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { CAPTURE_LIMITS } from "../../src/capture/contracts";
import { isCaptureDirSegment } from "../../src/capture/dir-segment";
import { slugOf } from "../../src/capture/slug";

const cjk64 = "中".repeat(CAPTURE_LIMITS.dirSegmentCodePoints);
const cjk65 = "中".repeat(CAPTURE_LIMITS.dirSegmentCodePoints + 1);

describe("isCaptureDirSegment · accepted", () => {
  const accepted = [
    "论文",
    "2026",
    "Café",
    "Ελληνικά",
    "日本語 メモ",
    "한국어",
    "a-b_c 1",
    "__proto__",
    "constructor",
    "prototype",
    "hasOwnProperty",
    "x",
    "-",
    "_",
    "é",
    "ǰ",
    "İ",
    "J\u030c",
    cjk64,
  ] as const;

  it.each(accepted)("should accept %j", (segment) => {
    expect(isCaptureDirSegment(segment)).toBe(true);
  });
});

describe("isCaptureDirSegment · refused", () => {
  const refused = [
    "",
    ".",
    "..",
    "a.b",
    ".hreader",
    "name.",
    "a ",
    " a",
    "  ",
    "a  b",
    "a/b",
    "a\\b",
    "a\tb",
    "a\u00a0b",
    "a\u3000b",
    "a\0b",
    "a\u200db",
    "a\u200bb",
    "a\u202eb",
    "a\u2066b",
    "\ufeffa",
    "a\nb",
    "a\rb",
    "Cafe\u0301",
    "e\u0301",
    "A\u030a",
    cjk65,
    "a".repeat(CAPTURE_LIMITS.dirSegmentCodePoints + 1),
  ] as const;

  it.each(refused)("should refuse %j", (segment) => {
    expect(isCaptureDirSegment(segment)).toBe(false);
  });

  it("should refuse a canonically decomposed input instead of normalizing it away", () => {
    // The NFC check judges the string as given: the writer normalizes `dir`
    // before validating, and listTargets normalizes each listed name — callers
    // who skip that step get a refusal, not a silent rewrite.
    expect(isCaptureDirSegment("Cafe\u0301")).toBe(false);
    expect(isCaptureDirSegment("e\u0301")).toBe(false);
  });
});

describe("capture dir segment · properties", () => {
  it("should let every slugOf output pass and stay fixed under slugOf", () => {
    fc.assert(
      fc.property(fc.string(), (title) => {
        const slug = slugOf(title);
        expect(isCaptureDirSegment(slug), JSON.stringify(slug)).toBe(true);
        expect(slugOf(slug)).toBe(slug);
      }),
      { numRuns: 300 },
    );
  });

  it("should never accept a segment carrying separators, dots, controls or edge spaces", () => {
    const pool = [
      "a",
      "Z",
      "中",
      "é",
      "0",
      "_",
      "-",
      " ",
      ".",
      "/",
      "\\",
      "\u200b",
      "\u200d",
      "\u202e",
      "\u2066",
      "\ufeff",
      "\u00a0",
      "\u3000",
      "\t",
      "\0",
      "\n",
      "\u0301",
      "e\u0301",
      "中",
    ];
    const dirty = fc
      .array(fc.constantFrom(...pool), { minLength: 0, maxLength: 10 })
      .map((chars) => chars.join(""));
    fc.assert(
      fc.property(dirty, (segment) => {
        if (!isCaptureDirSegment(segment)) return;
        expect(segment).not.toMatch(/[/\\.\p{Cc}\p{Cf}]/u);
        expect(segment.startsWith(" ")).toBe(false);
        expect(segment.endsWith(" ")).toBe(false);
        expect(Array.from(segment).length).toBeLessThanOrEqual(CAPTURE_LIMITS.dirSegmentCodePoints);
        expect(segment).toBe(segment.normalize("NFC"));
      }),
      { numRuns: 500 },
    );
  });
});
