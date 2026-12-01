// This layer owns: `hr-meta` types and status constants; it does not parse JSON or produce diagnostics.

import type { Diagnostic } from "../html/constants";

/** The pending status of legacy meta; the new reader writes `pending`. */
const PENDING_ANNOTATION_STATUS = "pending_ai";

/** Statuses that count as `pendingAnnotations`: both legacy `pending_ai` and reader-written `pending` (same convention as the two-state normalization in `annotations/model`). */
export const PENDING_ANNOTATION_STATUSES: ReadonlySet<string> = new Set([
  PENDING_ANNOTATION_STATUS,
  "pending",
]);

export interface MetaAnnotation {
  readonly id: string;
  readonly targetId: string;
  readonly comment: string;
  readonly status: string;
}

export interface ParsedMeta {
  readonly annotations: readonly MetaAnnotation[];
  readonly diagnostics: readonly Diagnostic[];
}
