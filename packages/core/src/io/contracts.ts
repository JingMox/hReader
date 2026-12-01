// This layer: io's outward-facing bare input/result types; no logic, no fs.

import type { Diagnostic } from "../html/constants";
import type { PatchRequest, ReplacedId } from "../ops/patch-node";

export interface PatchTargetInput {
  readonly workspace: string;
  readonly file: string;
}

/**
 * The request is decided only inside the lock, after reading the original bytes: a caller wanting both
 * "target location" and "whether the document is writable" bound to the exact bytes being written supplies
 * it as a function (reading a separate snapshot outside the lock would let a document corrupted in between
 * slip through); a caller that already located it supplies the object directly.
 */
export type PatchRequestOf = (html: string) => PatchRequest;

export interface PatchFileInput extends PatchTargetInput {
  readonly request: PatchRequest | PatchRequestOf;
}

export interface PatchOptions {
  /** Lock-acquisition cap; concurrent tests must assert `locked` at second granularity, so it must be tunable. */
  readonly lockTimeoutMs?: number;
}

export interface PatchResult {
  readonly path: string;
  readonly bytes: number;
  readonly newIds: readonly string[];
  /** `replace`'s old-id → new-id mapping; empty when no other action/content changed. */
  readonly replacedIds: readonly ReplacedId[];
  /** Parse diagnostics of the fragment (`duplicate_attribute` etc.): it can land on disk but the user must know bytes were lost; absent means empty. */
  readonly warnings?: readonly Diagnostic[];
  /** `null` when nothing was written (`changed: false`): leaving no history is a hard requirement. */
  readonly historyPath: string | null;
  readonly changed: boolean;
  readonly undoable: boolean;
}

export interface UndoResult {
  readonly path: string;
  readonly bytes: number;
  readonly restoredFrom: string;
  readonly sha256: string;
}
