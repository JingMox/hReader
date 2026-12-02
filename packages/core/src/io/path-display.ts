// This layer: presentation-time path substitution for error messages — the throw site declares
// which substring is which real path (`HrError.paths`); the boundary decides the spelling
// (workspace-relative / the typed argument / the hidden-path token). No regex scrubbing here:
// the only substitution source is what the message's own author declared.

import { isAbsolute, relative, sep } from "node:path";

import { HrError, type ErrorPath } from "../hr-error";
import { isInside } from "./paths";

/** The hidden-path token HTTP already emits: the three surfaces (HTTP, CLI, MCP) share one spelling. */
export const PATH_HIDDEN = "[路径已隐藏]";

/**
 * Workspace-relative POSIX spelling of `resolved` under `roots`, or `undefined` when it is not
 * strictly inside any root. A path equal to a root itself is not "inside" — the boundary's
 * outside-rule (typed argument / hidden token / cwd-relative) decides that spelling instead.
 */
export const workspaceRelativeOf = (
  resolved: string,
  roots: readonly string[],
): string | undefined => {
  // Only a POSIX-absolute `resolved` can be judged "inside": `isInside` would happily fold `C:\x` under a root.
  if (!isAbsolute(resolved)) return undefined;
  for (const root of roots) {
    if (isInside(root, resolved)) return relative(root, resolved).split(sep).join("/");
  }
  return undefined;
};

/**
 * Every `paths` entry on the error plus its HrError cause chain: a wrapper that embeds the cause's
 * wording (`HintedError`, `foldedOf`, `String(error)` concatenations) still reaches the cause's
 * declarations, and cyclic cause chains stop at the first repeat.
 */
export const errorPathsOf = (error: unknown): readonly ErrorPath[] => {
  const paths: ErrorPath[] = [];
  const seen = new Set<unknown>();
  for (
    let cursor: unknown = error;
    cursor instanceof HrError && !seen.has(cursor);
    cursor = cursor.cause
  ) {
    seen.add(cursor);
    paths.push(...cursor.paths);
  }
  return paths;
};

/**
 * Windows-absolute / UNC spellings (`C:\x`, `\\server\x`) join substitution too: `isAbsolute` only knows POSIX,
 * but every boundary here is POSIX — to it those spellings are "outside the workspace", never user-facing text.
 */
const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]|^\\\\/u;

/**
 * What may stand next to a path token in prose: letters, digits and the usual filename punctuation count as
 * "still the same token". Everything else — whitespace, quotes, brackets, CJK punctuation (`：`, `）`, `，`),
 * `=` after `key=` — is a boundary. `/` and `\` are separators: they end the current token but continue the
 * path itself.
 */
const PATH_CHAR = /[\p{L}\p{N}._~+@%-]/u;
const PATH_SEPARATOR = /[/\\]/u;

// `charAt` out of range answers "", which is neither a path char nor a separator — index 0 is a
// boundary without a special case.
const boundaryBefore = (text: string, index: number): boolean =>
  !PATH_CHAR.test(text.charAt(index - 1)) && !PATH_SEPARATOR.test(text.charAt(index - 1));

/**
 * Where a match may end: a declared path spelled inside a longer token (`/w` inside `/w2/doc`) is not a
 * match at all — splicing there would corrupt a path nobody declared. Trailing separators belong to the
 * path spelling itself (`/w/` is still the path `/w`), so they are consumed and the boundary is judged
 * after them; a separator followed by another token char means the match was only a directory prefix.
 * `charAt` past the end answers "": the loop stops on its own and end-of-text counts as a boundary.
 */
const boundaryAfter = (text: string, end: number): number | undefined => {
  let index = end;
  while (PATH_SEPARATOR.test(text.charAt(index))) index += 1;
  return PATH_CHAR.test(text.charAt(index)) ? undefined : index;
};

/** The first (longest-sorted) entry matching at `index`, or `undefined` when none does. */
const firstMatchAt = (
  text: string,
  index: number,
  entries: readonly { embedded: string; display: string }[],
): { end: number; display: string } | undefined => {
  for (const entry of entries) {
    if (!text.startsWith(entry.embedded, index)) continue;
    const matchEnd = boundaryAfter(text, index + entry.embedded.length);
    if (matchEnd !== undefined) return { end: matchEnd, display: entry.display };
  }
  return undefined;
};

/**
 * Replace each declared path occurrence in `message` with its display spelling. Only entries whose
 * `resolved` is absolute(-looking) participate — relative spellings are already user-facing and stay
 * verbatim. One left-to-right scan: at every position bounded by non-path text, the longest declared
 * embedded spelling wins and its display is emitted verbatim — a display that happens to contain another
 * declared substring is never rescanned, and replacements can never splice mid-token. Matching compares
 * NFC forms: macOS answers `readdir`/`realpath` decomposed while argv stays composed — the two spellings
 * are the same path.
 */
export const substituteErrorPaths = (
  message: string,
  paths: readonly ErrorPath[],
  displayOf: (resolved: string) => string,
): string => {
  const text = message.normalize("NFC");
  const entries: { embedded: string; display: string }[] = [];
  for (const entry of paths) {
    if (!isAbsolute(entry.resolved) && !WINDOWS_ABSOLUTE.test(entry.resolved)) continue;
    const embedded = (entry.embedded ?? entry.resolved).normalize("NFC");
    // "" would match at every boundary and could consume text forever; duplicate spellings are
    // harmless — the sort is stable, so the first declaration wins either way.
    if (embedded === "") continue;
    entries.push({ embedded, display: displayOf(entry.resolved) });
  }
  entries.sort((left, right) => right.embedded.length - left.embedded.length);
  let output = "";
  let index = 0;
  while (index < text.length) {
    const match = boundaryBefore(text, index) ? firstMatchAt(text, index, entries) : undefined;
    if (match === undefined) {
      output += text.charAt(index);
      index += 1;
    } else {
      output += match.display;
      index = match.end;
    }
  }
  return output;
};
