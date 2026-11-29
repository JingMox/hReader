// This layer: title -> directory slug. Pure string work; no IO.

import { CAPTURE_LIMITS } from "./contracts";

/**
 * The slug is a safe directory name derived from the page title: NFKC first
 * (compatibility lookalikes fold to ASCII before the charset test), lowercase,
 * every non-`[a-z0-9]` run collapses to one `-`, edges trimmed, and the result
 * is capped at `slugCodePoints` code points. A title that yields nothing (all
 * non-ASCII, all punctuation, empty) falls back to `page` — it still
 * deduplicates through the `-2`/`-3` suffixes like any other slug.
 */
export const slugOf = (title: string): string => {
  let mapped = "";
  for (const char of title.normalize("NFKC").toLowerCase()) {
    mapped += (char >= "a" && char <= "z") || (char >= "0" && char <= "9") ? char : "-";
  }
  const slug = mapped
    .replaceAll(/-+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, CAPTURE_LIMITS.slugCodePoints)
    .replaceAll(/-+$/gu, "");
  return slug === "" ? "page" : slug;
};
