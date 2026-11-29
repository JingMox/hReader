// This layer: title -> directory slug. Pure string work; no IO.

import { encodeUtf8 } from "../io/bytes";
import { CAPTURE_LIMITS } from "./contracts";
import { isReservedDirSegment } from "./dir-segment";

/** Slug characters are the same letters/numbers/marks the dir-segment allowlist accepts, so every produced slug is itself a valid segment. */
const SLUG_CHAR = /[\p{L}\p{N}\p{M}]/u;

/**
 * The longest prefix of `slug` holding at most `codePoints` code points AND at
 * most `bytes` UTF-8 bytes — whichever bound trips first, never splitting a
 * code point (the iteration unit IS the code point). Exported so both bounds
 * stay testable: under the production caps (`slugCodePoints` 48 /
 * `slugBytes` 200) the byte bound can never trip before the code-point one —
 * 48 code points spell at most 192 bytes — so `slugOf` alone cannot reach it.
 */
export const cutSlug = (slug: string, codePoints: number, bytes: number): string => {
  let out = "";
  let points = 0;
  let used = 0;
  for (const char of slug) {
    if (points >= codePoints) break;
    const width = encodeUtf8(char).length;
    if (used + width > bytes) break;
    out += char;
    points += 1;
    used += width;
  }
  return out;
};

/**
 * The slug is a safe directory name derived from the page title: NFC first
 * (canonically equivalent spellings slug identically — but NOT NFKC, which
 * would fold fullwidth letters and ligatures into lookalike ASCII), lowercase,
 * every non-letter/number/mark run collapses to one `-`, edges trimmed, and
 * the result is capped at `slugCodePoints` code points AND `slugBytes` UTF-8
 * bytes (the byte cap leaves room for the `-9999` collision suffix under the
 * 255-byte segment limit; the cut is on code points — never inside a
 * surrogate pair), then re-trimmed of a dangling `-`. A title that yields
 * nothing (all non-letters, all punctuation, empty) falls back to `page`, and
 * a result that spells a Windows reserved device name becomes `<name>-page`
 * so the dir exists on every platform — it still deduplicates through the
 * `-2`/`-3` suffixes like any other slug.
 *
 * The second `normalize("NFC")` is load-bearing: lowercasing can mint a
 * canonically decomposable sequence the first pass could not produce —
 * capital `J`+caron has no precomposed form while lowercase `j`+caron does —
 * so the slug is normalized again to keep the dir-segment invariant.
 */
export const slugOf = (title: string): string => {
  let mapped = "";
  for (const char of title.normalize("NFC").toLowerCase().normalize("NFC")) {
    mapped += SLUG_CHAR.test(char) ? char : "-";
  }
  const slug = mapped.replaceAll(/-+/gu, "-").replaceAll(/^-+|-+$/gu, "");
  const capped = cutSlug(slug, CAPTURE_LIMITS.slugCodePoints, CAPTURE_LIMITS.slugBytes).replaceAll(
    /-+$/gu,
    "",
  );
  const base = capped === "" ? "page" : capped;
  return isReservedDirSegment(base) ? `${base}-page` : base;
};
