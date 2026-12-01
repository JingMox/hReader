// This layer: patch's vocabulary and bare data types; no logic, no IO, no ID assignment.

import type { Diagnostic } from "../../html/constants";
import { DANGEROUS_URL_PREFIXES, FORBIDDEN_CONTAINER_TAGS } from "../../html/sanitize";

export type PatchAction = "replace" | "insert_before" | "insert_after" | "append" | "delete";

export interface PatchRequest {
  /** The target's `data-hr-id`; `"root"` means the outermost `<article>` itself (its attributes are kept). */
  readonly targetId: string;
  readonly action: PatchAction;
  /** Required for replace / insert_before / insert_after / append; must be absent for delete. */
  readonly html?: string;
}

/** `replace` recomputes the target's own id with its content: the old id is dead, and the caller needs to know what it became. */
export interface ReplacedId {
  readonly from: string;
  readonly to: string;
}

export interface PatchOutcome {
  readonly html: string;
  /** IDs newly assigned this run, document order; existing IDs are never touched. */
  readonly newIds: readonly string[];
  /** Entries exist only for `replace` where the target id really changed; empty for all other actions. */
  readonly replacedIds: readonly ReplacedId[];
  /** The fragment's own parse diagnostics (`duplicate_attribute` etc.): surfaced even without byte changes — not silently dropped. */
  readonly warnings: readonly Diagnostic[];
  readonly changed: boolean;
}

export const ROOT_TARGET_ID = "root";

export const PATCH_ACTIONS: readonly PatchAction[] = [
  "replace",
  "insert_before",
  "insert_after",
  "append",
  "delete",
];

/** Executable containers and external-resource containers: vocabulary shares its source with sanitize's wholesale-drop list (one list, no drift between two places). */
export const FORBIDDEN_TAGS = FORBIDDEN_CONTAINER_TAGS;

/** These values aren't URLs but "can execute / can swap the document" schemes — strip whitespace and control characters, then lowercase before comparing. */
export const FORBIDDEN_VALUE_PREFIXES = DANGEROUS_URL_PREFIXES;

/** Animation elements only take effect inside `<svg>`; the judgment must look at svg context (`attributeName` is lowercased by parse5). */
export const SVG_CONTAINER = "svg";

export const SVG_EVENT_TAGS: ReadonlySet<string> = new Set(["animate", "set"]);
