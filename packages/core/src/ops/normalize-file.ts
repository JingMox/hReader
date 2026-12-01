// This layer: `hr normalize`'s landing orchestration (read → fill ids → optional in-place write-back); doesn't define the id algorithm or judge parameters.

import { hasArticle } from "../html/article";
import { injectNodeIds } from "../html/inject";
import { parseHtml } from "../html/parse";
import { serializeHtml } from "../html/serialize";
import { HrError } from "../hr-error";
import { writeAtomic } from "../io/atomic";
import { decodeUtf8, encodeUtf8, readBytes } from "../io/bytes";
import type { PatchOptions } from "../io/contracts";
import { pruneSnapshots, writeSnapshot } from "../io/history";
import { runLocked } from "../io/lock";
import { historyDirOf, resolveTarget } from "../io/paths";
import type { PatchDeps } from "../io/ports";

export interface NormalizeInput {
  readonly workspace: string;
  readonly file: string;
  /** `true` = write back in place; `false` = compute the result only, not one byte of disk touched. */
  readonly write: boolean;
  /**
   * `true` = store the original bytes into `.hreader/history` before writing back (same snapshot chain as
   * patch, undo can roll back). `hr normalize --write` doesn't pass it: "normalize leaves no history" is
   * the CLI's existing behavior — don't change it on the side.
   */
  readonly history?: boolean;
}

export interface NormalizeResult {
  /** The real path: the caller cross-checks it against `--out`/`stat`. */
  readonly path: string;
  /** Whether the document on disk still lacks ids (invariably `false` after write-back). */
  readonly needsNormalize: boolean;
  /** How many ids this run filled; invariably 0 for a document that already had `data-hr-id`. */
  readonly injected: number;
  /** The normalized full text; the original text verbatim when no normalization was needed. */
  readonly html: string;
  readonly bytes: number;
  readonly changed: boolean;
}

/**
 * Return the original text verbatim when no normalization is needed: `parseHtml` + `serializeHtml` would
 * normalize quote styles/self-closing forms, and overlaying it onto an already-legal document means
 * gratuitously changing the user's bytes (a second run must be md5-identical).
 */
const normalizedOf = (original: string): { html: string; injected: number } => {
  const parsed = parseHtml(original);
  if (!hasArticle(parsed)) {
    throw new HrError("invalid_document", "文档里没有 <article>：这不是可规范化的文档");
  }
  const injected = injectNodeIds(parsed);
  return injected.injected.length === 0
    ? { html: original, injected: 0 }
    : { html: serializeHtml(injected.parsed), injected: injected.injected.length };
};

/** Write-back takes patch's same lock + atomic write: normalize and patch racing the same file must not interleave. */
export const normalizeFile = async (
  input: NormalizeInput,
  deps: PatchDeps,
  options: PatchOptions = {},
): Promise<NormalizeResult> => {
  const target = await resolveTarget({ workspace: input.workspace, file: input.file }, deps.fs);
  const original = await readBytes(deps.fs, target.realPath);
  const normalized = normalizedOf(decodeUtf8(original, target.realPath));
  const incomplete = normalized.injected > 0;
  const bytes = encodeUtf8(normalized.html);
  const result: NormalizeResult = {
    path: target.realPath,
    // `needsNormalize` describes the post-write state of disk: `--write` has already landed these ids,
    // and reporting back the pre-write `true` would make the user think the write-back didn't take. A failed write throws and never reaches here.
    needsNormalize: incomplete && !input.write,
    injected: normalized.injected,
    html: normalized.html,
    bytes: bytes.length,
    changed: input.write && incomplete,
  };
  if (!result.changed) return result;
  await runLocked(target, deps, options, async () => {
    // Same order as patch-file: back up before writing, prune after — mid-way failure with one extra history entry is acceptable; one fewer loses undo data.
    if (input.history === true) {
      await writeSnapshot(
        { dir: historyDirOf(target), workspace: target.workspace, data: original },
        deps,
      );
    }
    await writeAtomic({ path: target.realPath, workspace: target.workspace, data: bytes }, deps);
    if (input.history === true) await pruneSnapshots(deps, historyDirOf(target));
  });
  return result;
};
