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
 * Replace each declared path occurrence in `message` with its display spelling. Only entries whose
 * `resolved` is absolute(-looking) participate — relative spellings are already user-facing and stay verbatim.
 * The longest `embedded` substring goes first so a nested path cannot shadow its parent's
 * replacement, and each `embedded` is substituted at most once.
 */
export const substituteErrorPaths = (
  message: string,
  paths: readonly ErrorPath[],
  displayOf: (resolved: string) => string,
): string => {
  const done = new Set<string>();
  let text = message;
  const entries = [...paths].sort(
    (left, right) =>
      (right.embedded ?? right.resolved).length - (left.embedded ?? left.resolved).length,
  );
  for (const entry of entries) {
    if (!isAbsolute(entry.resolved) && !WINDOWS_ABSOLUTE.test(entry.resolved)) continue;
    const embedded = entry.embedded ?? entry.resolved;
    if (embedded === "" || done.has(embedded)) continue;
    done.add(embedded);
    text = text.replaceAll(embedded, displayOf(entry.resolved));
  }
  return text;
};
