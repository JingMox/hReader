// This layer: title -> directory slug. Pure string work; no IO.

import { CAPTURE_LIMITS } from "./contracts";

/** Slug characters are the same letters/numbers/marks the dir-segment allowlist accepts, so every produced slug is itself a valid segment. */
const SLUG_CHAR = /[\p{L}\p{N}\p{M}]/u;

/**
 * The slug is a safe directory name derived from the page title: NFC first
 * (canonically equivalent spellings slug identically — but NOT NFKC, which
 * would fold fullwidth letters and ligatures into lookalike ASCII), lowercase,
 * every non-letter/number/mark run collapses to one `-`, edges trimmed, and
 * the result is capped at `slugCodePoints` code points (cut on code points —
 * never inside a surrogate pair). A title that yields nothing (all
 * non-letters, all punctuation, empty) falls back to `page` — it still
 * deduplicates through the `-2`/`-3` suffixes like any other slug.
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
  const capped = Array.from(slug)
    .slice(0, CAPTURE_LIMITS.slugCodePoints)
    .join("")
    .replaceAll(/-+$/gu, "");
  return capped === "" ? "page" : capped;
};
