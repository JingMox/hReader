// This layer: scrubbing host knowledge out of anything the native host might
// print or frame. stderr diagnostics and error `message` fields must never
// carry absolute host paths — a `/Users/…` fragment is an information leak to a
// caller that is supposed to see workspace-relative names only.

/**
 * Longest-first so a nested root (`/home/u/ws/sub`) can't leave a partial
 * (`/home/u`) behind: replace the longest spellings before their prefixes.
 * Every occurrence, not just the first — a message can name the same root
 * twice ("exists: /w — cannot create: /w").
 */
export const redactHostPaths = (text: string, roots: readonly string[]): string => {
  const ordered = [...roots]
    .filter((root) => root !== "")
    .sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  let out = text;
  for (const root of ordered) {
    // split+join, not a RegExp: roots are literals — `/w s (x)` must not become a pattern.
    out = out.split(root).join("<host>");
  }
  return out;
};

/** One diagnostic line is enough: cap echoes so a hostile input can't write a novel to stderr. */
export const DIAG_MAX = 2000;

export const redactDiag = (text: string, roots: readonly string[]): string =>
  redactHostPaths(text, roots).slice(0, DIAG_MAX);
