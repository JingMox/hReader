// This layer: one-click revert — reuses patch's same snapshot chain, only translating "no history" into the outward code.
// Doesn't duplicate undo logic: `undoPatch` is already the single definition of "take most recent snapshot → verify hash → atomic restore → drop snapshot".

import { HrError } from "../hr-error";
import type { PatchOptions, PatchTargetInput, UndoResult } from "../io/contracts";
import type { PatchDeps } from "../io/ports";
import { undoPatch } from "../io/undo";

export interface RevertResult extends UndoResult {
  /** Same meaning as `undo`'s return: the restored content hash, for SSE/frontend revision alignment. */
  readonly revision: string;
}

const asNothingToUndo = (error: unknown): unknown => {
  if (error instanceof HrError && error.code === "undo_unavailable") {
    return new HrError("nothing_to_undo", "没有可撤销的历史快照", { cause: error });
  }
  return error;
};

/** Revert the most recent write (patch / style / annotation share the same chain). */
export const revertLast = async (
  input: PatchTargetInput,
  deps: PatchDeps,
  options: PatchOptions = {},
): Promise<RevertResult> => {
  try {
    const result = await undoPatch(input, deps, options);
    return { ...result, revision: result.sha256.slice(0, 16) };
  } catch (error: unknown) {
    throw asNothingToUndo(error);
  }
};
