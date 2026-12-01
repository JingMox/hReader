// This layer: patch-landing orchestration (path validation → lock → backup → atomic write → prune); no HTML transformation.

import { applyPatch, type PatchOutcome } from "../ops/patch-node";
import { writeAtomic } from "./atomic";
import { decodeUtf8, encodeUtf8, readBytes } from "./bytes";
import type { PatchFileInput, PatchOptions, PatchResult, PatchTargetInput } from "./contracts";
import { latestOf, listSnapshots, pruneSnapshots, writeSnapshot } from "./history";
import { runLocked } from "./lock";
import { historyDirOf, resolveTarget, type ResolvedTarget } from "./paths";
import type { PatchDeps } from "./ports";

/** Evaluate the write-back inside the lock on *these* bytes: a locate result only holds for the tree being written, so reading twice is not allowed. */
type PatchOutcomeOf<O extends PatchOutcome> = (html: string) => O;

/**
 * Reading and evaluating must share one set of bytes: `original` and `outcome` may only
 * come from the same read — no second read, and passing only the html down is not enough.
 */
const readAndApply = async <O extends PatchOutcome>(
  target: ResolvedTarget,
  outcomeOf: PatchOutcomeOf<O>,
  deps: PatchDeps,
): Promise<{ original: Uint8Array; outcome: O }> => {
  const original = await readBytes(deps.fs, target.realPath);
  // Decode only, no BOM normalization: the BOM travels verbatim inside the source span, and isn't re-assembled on write-back.
  const html = decodeUtf8(original, target.realPath);
  return { original, outcome: outcomeOf(html) };
};

/**
 * Back up before writing, prune after: on mid-way failure "one extra history entry" is acceptable; one
 * fewer means undo loses data. All validation (fragments included) completes before the write — when
 * validation fails the original file bytes are unchanged.
 */
const applyToFile = async <O extends PatchOutcome>(
  target: ResolvedTarget,
  outcomeOf: PatchOutcomeOf<O>,
  deps: PatchDeps,
): Promise<{ result: PatchResult; outcome: O }> => {
  const historyDir = historyDirOf(target);
  const { original, outcome } = await readAndApply(target, outcomeOf, deps);
  if (!outcome.changed) {
    const undoable = latestOf(await listSnapshots(deps, historyDir)) !== undefined;
    return {
      result: {
        path: target.realPath,
        bytes: original.length,
        newIds: [],
        replacedIds: [],
        warnings: outcome.warnings,
        historyPath: null,
        changed: false,
        undoable,
      },
      outcome,
    };
  }
  const historyPath = await writeSnapshot(
    { dir: historyDir, workspace: target.workspace, data: original },
    deps,
  );
  const bytes = encodeUtf8(outcome.html);
  await writeAtomic({ path: target.realPath, workspace: target.workspace, data: bytes }, deps);
  await pruneSnapshots(deps, historyDir);
  return {
    result: {
      path: target.realPath,
      bytes: bytes.length,
      newIds: outcome.newIds,
      replacedIds: outcome.replacedIds,
      warnings: outcome.warnings,
      historyPath,
      changed: true,
      undoable: true,
    },
    outcome,
  };
};

/**
 * The same on-disk pipeline (path check → lock → snapshot → atomic write → prune), but the
 * caller supplies the transform: `patchFile` runs managed-document `applyPatch` through it,
 * `patchBlock` runs block-address `applyBlockPatch`. The outcome also goes back to the
 * caller — non-managed writes carry extra fields (the new block address) only it can produce.
 */
export const patchFileOutcome = async <O extends PatchOutcome>(
  input: PatchTargetInput,
  deps: PatchDeps,
  options: PatchOptions,
  outcomeOf: PatchOutcomeOf<O>,
): Promise<{ result: PatchResult; outcome: O }> => {
  const target = await resolveTarget({ workspace: input.workspace, file: input.file }, deps.fs);
  return runLocked(target, deps, options, () => applyToFile(target, outcomeOf, deps));
};

export const patchFile = async (
  input: PatchFileInput,
  deps: PatchDeps,
  options: PatchOptions = {},
): Promise<PatchResult> => {
  const requestOf = input.request;
  // A function request is evaluated inside the lock on *these* bytes: its locate result must belong to the tree being written.
  const { result } = await patchFileOutcome(input, deps, options, (html) =>
    applyPatch(html, typeof requestOf === "function" ? requestOf(html) : requestOf),
  );
  return result;
};
