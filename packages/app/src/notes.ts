// This layer owns: **data types + pure helpers** for annotations and diff (no DOM, no IO, no
// timers). state.ts / notes-state.ts / boot.ts / widgets all depend only on this file's types
// and pure functions; they do not reference each other.

export type AnnotationStatus = "pending" | "resolved";

/** The two ways an anchor goes stale: the block was deleted / the body text was rewritten. */
export type AnnotationLost = "anchor_lost" | "orphaned";

/** One card in the right column. `optimistic` = rendered optimistically, not yet confirmed by the server. */
export interface AnnotationCard {
  readonly id: string;
  readonly nodeId: string;
  readonly note: string;
  readonly status: AnnotationStatus;
  readonly resolvedAt?: string;
  readonly resolutionNote?: string;
  readonly lost?: AnnotationLost;
  readonly optimistic?: boolean;
}

/** The anchor obtained from a text selection (isomorphic to `@hreader/core`'s `TextAnchor`; app does not depend on core). */
export interface NoteAnchor {
  readonly exact: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly start: number;
}

/** An annotation pending submission: anchor + the draft in the input box. */
export interface NoteTarget {
  readonly nodeId: string;
  readonly anchor: NoteAnchor;
}

type DiffKind = "same" | "ins" | "del";

export interface DiffChunk {
  readonly kind: DiffKind;
  readonly text: string;
}

/** While closed, `nodeId` is the empty string (a sentinel), so the render side needs no `?? ""` fallback. */
export interface DiffState {
  readonly open: boolean;
  readonly nodeId: string;
  readonly chunks: readonly DiffChunk[];
  readonly degraded: boolean;
  /** Why it degraded (from the server, e.g. "block not found in history"); absent means use generic copy. */
  readonly reason?: string;
}

export const closedDiff: DiffState = { open: false, nodeId: "", chunks: [], degraded: false };

/** An optimistic card's id: the `tmp-` prefix guarantees it can never collide with the server's `an-…` (it is the key used when rolling back). */
export const optimisticCardOf = (
  target: NoteTarget,
  note: string,
  seq: number,
): AnnotationCard => ({
  id: `tmp-${String(seq)}`,
  nodeId: target.nodeId,
  note,
  status: "pending",
  optimistic: true,
});

/** Rollback on failure: remove only the optimistic cards; every other card stays as-is. */
export const withoutOptimistic = (cards: readonly AnnotationCard[]): readonly AnnotationCard[] =>
  cards.filter((card) => card.optimistic !== true);
