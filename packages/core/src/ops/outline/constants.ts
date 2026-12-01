// This layer: outline's type shapes and various caps; doesn't traverse the DOM, doesn't count words, doesn't trim bytes.

import type { Diagnostic } from "../../html/constants";

/** Container tags that enter the outline; `p`/`div`/lists/tables never do. */
export const OUTLINE_TAGS: ReadonlySet<string> = new Set(["section", "header"]);

/** These containers' text is invisible: word count doesn't include it, subtrees don't expand (`noscript` is fallback-visible content and still counts). */
export const NON_VISIBLE_TEXT_TAGS: ReadonlySet<string> = new Set([
  "style",
  "script",
  "textarea",
  "template",
]);

/** Per-node heading-text cap (in code points): overflow ends with `…`. */
export const OUTLINE_TEXT_LIMIT = 120;

/** Annotation `comment` cap (in code points). */
export const OUTLINE_ANNOTATION_LIMIT = 200;

/** Structural depth cap: article(0) → top-level nodes(1) → … → level 4; deeper levels don't expand. */
export const OUTLINE_DEPTH_LIMIT = 4;

/** Budget for `JSON.stringify(outline)` of a 1MB document. */
export const OUTLINE_BYTE_LIMIT = 8192;

/** The share annotations claim first (~3/10 of budget): annotations are one of `hr_outline`'s primary deliverables and mustn't be squeezed out entirely by a long tree. */
export const OUTLINE_ANNOTATION_BYTE_LIMIT = 2304;

/** Byte cap of the diagnostics section: shares the same 8KB budget as nodes/annotations; overflow folds by code. */
export const OUTLINE_DIAGNOSTIC_BYTE_LIMIT = 1024;

/** Max entries kept per `code` (same code + same message fold into one counted entry first). */
export const OUTLINE_DIAGNOSTIC_PER_CODE = 3;

/** Bytes reserved for the truncation diagnostic: diagnostics-section cap + count fields in the message. */
export const OUTLINE_RESERVE_BYTES = OUTLINE_DIAGNOSTIC_BYTE_LIMIT + 512;

/** Rough-trim by node count before budget search, avoiding repeated serialization on ten-thousand-node trees. */
export const OUTLINE_NODE_SCAN_LIMIT = 1024;

export interface OutlineNode {
  readonly id: string;
  readonly tag: string;
  /** Headings take 1–4; section/header take their first heading's level, inherit the parent's if none, top level records 0. */
  readonly level: number;
  readonly text: string;
  /** Word count of this node's subtree (same rule as `Outline.wordCount`). */
  readonly wordCount: number;
  readonly children: readonly OutlineNode[];
}

export interface PendingAnnotation {
  readonly id: string;
  readonly targetId: string;
  readonly comment: string;
}

export interface Outline {
  readonly nodes: readonly OutlineNode[];
  readonly pendingAnnotations: readonly PendingAnnotation[];
  readonly wordCount: number;
  readonly diagnostics: readonly Diagnostic[];
}
