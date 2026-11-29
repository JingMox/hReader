// This layer: isCaptureDirSegment — the Unicode dir-segment allowlist (NFC-only input,
// letters/numbers/marks plus `_`/`-` and single internal spaces, no dots, code-point
// and UTF-8 byte caps, no Windows reserved device names), and the slug/validator
// invariants exercised with fast-check.

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { CAPTURE_LIMITS } from "../../src/capture/contracts";
import { isCaptureDirSegment } from "../../src/capture/dir-segment";
import { slugOf } from "../../src/capture/slug";

const cjk64 = "中".repeat(CAPTURE_LIMITS.dirSegmentCodePoints);
const cjk65 = "中".repeat(CAPTURE_LIMITS.dirSegmentCodePoints + 1);
// U+2000B is a CJK Extension B letter (\p{Lo}): one code point, 4 UTF-8 bytes.
const astral = "𠀋";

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
    // Reserved-name lookalikes: the refusal is whole-segment equality, not a prefix.
    "CONSOLE",
    "con 1",
    "nul-x",
    "COM10",
    "com0x",
    "lpt",
    "com",
    "auxiliary",
    "printer",
    // Byte-cap boundary: 63x4 + 3 = 255 bytes, exactly at the cap.
    `${astral.repeat(CAPTURE_LIMITS.dirSegmentCodePoints - 1)}中`,
    `${astral.repeat(CAPTURE_LIMITS.dirSegmentCodePoints - 2)}中中`,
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
    // Windows reserved device names, refused on every platform.
    "CON",
    "con",
    "Nul",
    "aux",
    "PRN",
    "com0",
    "com1",
    "COM9",
    "lpt0",
    "LPT9",
    "COM¹",
    "com²",
    "lpt³",
    "LPT²",
    // 64 code points fit the cap but spell 256 UTF-8 bytes — over NAME_MAX.
    astral.repeat(CAPTURE_LIMITS.dirSegmentCodePoints),
    "𐐀".repeat(CAPTURE_LIMITS.dirSegmentCodePoints),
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

  it("should refuse every case-variant of every Windows reserved device name", () => {
    const reservedArb = fc.constantFrom(
      "con",
      "prn",
      "aux",
      "nul",
      "com0",
      "com1",
      "com2",
      "com3",
      "com4",
      "com5",
      "com6",
      "com7",
      "com8",
      "com9",
      "lpt0",
      "lpt1",
      "lpt2",
      "lpt3",
      "lpt4",
      "lpt5",
      "lpt6",
      "lpt7",
      "lpt8",
      "lpt9",
      "com¹",
      "com²",
      "com³",
      "lpt¹",
      "lpt²",
      "lpt³",
    );
    const caseArb = fc.array(fc.boolean(), { minLength: 4, maxLength: 4 });
    fc.assert(
      fc.property(reservedArb, caseArb, (name, upper) => {
        const variant = Array.from(name)
          .map((char, i) => (upper[i] === true ? char.toUpperCase() : char))
          .join("");
        expect(isCaptureDirSegment(variant), JSON.stringify(variant)).toBe(false);
      }),
      { numRuns: 300 },
    );
  });

  it("should accept a charset-clean segment iff it fits the 255-byte cap", () => {
    // The pool chars are 4, 3, 2 and 1 UTF-8 bytes wide: mixes straddle the
    // byte boundary inside the 64-code-point cap, so both sides get exercised.
    const segmentArb = fc
      .array(fc.constantFrom(astral, "中", "é", "a"), { minLength: 1, maxLength: 64 })
      .map((chars) => chars.join(""));
    fc.assert(
      fc.property(segmentArb, (segment) => {
        const bytes = new TextEncoder().encode(segment).length;
        expect(isCaptureDirSegment(segment), `${String(bytes)} bytes`).toBe(
          bytes <= CAPTURE_LIMITS.dirSegmentBytes,
        );
      }),
      { numRuns: 300 },
    );
  });

  it("should keep every slug and every slug-N collision candidate a valid segment", () => {
    // Titles drawn from astral letters, separators and reserved-name spellings:
    // the slug must dodge both the byte cap and the device-name refusal.
    const titleArb = fc.oneof(
      fc.string(),
      fc.constantFrom(
        "con",
        "Con",
        "CON",
        "aux",
        "prn",
        "nul",
        "com1",
        "lpt9",
        "com¹",
        "lpt³",
        "COM10",
        "con page",
        "— con —",
      ),
      fc
        .array(fc.constantFrom(astral, "中", "é", "a", "-", " ", "."), {
          minLength: 0,
          maxLength: 80,
        })
        .map((chars) => chars.join("")),
    );
    fc.assert(
      fc.property(
        titleArb,
        fc.integer({ min: 2, max: CAPTURE_LIMITS.slugAttempts }),
        (title, n) => {
          const slug = slugOf(title);
          const candidate = `${slug}-${String(n)}`;
          expect(isCaptureDirSegment(slug), JSON.stringify(slug)).toBe(true);
          expect(isCaptureDirSegment(candidate), JSON.stringify(candidate)).toBe(true);
        },
      ),
      { numRuns: 400 },
    );
  });
});
