// This layer owns: state transitions for annotations and diff (pure functions; same reference
// means unchanged); dispatched by intent from `state.ts`.
// Split into its own file so `state.ts` can hold `max-lines: 300` and `complexity: 10`.

import {
  closedDiff,
  withoutOptimistic,
  type AnnotationCard,
  type DiffState,
  type NoteAnchor,
  type NoteTarget,
} from "./notes.ts";

export interface NoteSlice {
  readonly annotations: readonly AnnotationCard[];
  readonly noteTarget: NoteTarget | undefined;
  readonly noteDraft: string;
  readonly noteError: string | undefined;
  readonly noteBusy: boolean;
  readonly noteSeq: number;
  readonly noteEditorOpen: boolean;
}

export const initialNoteSlice: NoteSlice = {
  annotations: [],
  noteTarget: undefined,
  noteDraft: "",
  noteError: undefined,
  noteBusy: false,
  noteSeq: 0,
  noteEditorOpen: false,
};

export type NoteIntent =
  | { readonly kind: "annotateStart"; readonly nodeId: string; readonly anchor: NoteAnchor }
  | { readonly kind: "selectionMade"; readonly nodeId: string; readonly anchor: NoteAnchor }
  | { readonly kind: "annotateButton" }
  | { readonly kind: "annotateCancel" }
  | { readonly kind: "noteChanged"; readonly text: string }
  /** A user-visible annotation notice (e.g. a cross-block selection — "cannot annotate but must say so"); not a submit failure. */
  | { readonly kind: "noteError"; readonly message: string }
  | { readonly kind: "noteSubmitted"; readonly card: AnnotationCard }
  | {
      readonly kind: "noteSettled";
      readonly ok: boolean;
      readonly message?: string;
    }
  | { readonly kind: "annotationsLoaded"; readonly list: readonly AnnotationCard[] }
  | { readonly kind: "annotationOpened"; readonly id: string };

export type DiffIntent =
  | { readonly kind: "diffToggled" }
  | {
      readonly kind: "diffShown";
      readonly nodeId: string;
      readonly chunks: DiffState["chunks"];
      readonly degraded: boolean;
      readonly reason?: string;
    }
  | { readonly kind: "revert" };

const NOTE_KINDS: readonly string[] = [
  "annotateStart",
  "selectionMade",
  "annotateButton",
  "annotateCancel",
  "noteChanged",
  "noteError",
  "noteSubmitted",
  "noteSettled",
  "annotationsLoaded",
  "annotationOpened",
];

const DIFF_KINDS: readonly string[] = ["diffToggled", "diffShown", "revert"];

export const isNoteIntent = (intent: { readonly kind: string }): intent is NoteIntent =>
  NOTE_KINDS.includes(intent.kind);

export const isDiffIntent = (intent: { readonly kind: string }): intent is DiffIntent =>
  DIFF_KINDS.includes(intent.kind);

/** Loaded annotations + a `lost` id list → greyed-out cards (marks only; data is not changed). */
export const withLost = (
  cards: readonly AnnotationCard[],
  lostIds: readonly string[],
): readonly AnnotationCard[] =>
  cards.map((card) =>
    lostIds.includes(card.id) && card.lost === undefined ? { ...card, lost: "anchor_lost" } : card,
  );

/** The key by which an optimistic card claims a server card: POST returns only `revision` (no id), so claiming works by "same block, same text". */
const keyOf = (card: AnnotationCard): string => `${card.nodeId}\u0000${card.note}`;

/**
 * When the full list lands: server cards win (optimistic cards yield), but an optimistic card
 * with no counterpart yet must be kept — before the POST resolves it exists only locally and
 * must not be overwritten by the first-screen list.
 */
const pendingOf = (
  state: NoteSlice,
  list: readonly AnnotationCard[],
): readonly AnnotationCard[] => {
  const spare = new Map<string, number>();
  for (const card of list) spare.set(keyOf(card), (spare.get(keyOf(card)) ?? 0) + 1);
  return state.annotations.filter((card) => {
    if (card.optimistic !== true) return false;
    const left = spare.get(keyOf(card)) ?? 0;
    if (left === 0) return true;
    spare.set(keyOf(card), left - 1);
    return false;
  });
};

const listOf = (state: NoteSlice, list: readonly AnnotationCard[]): NoteSlice => {
  const pending = pendingOf(state, list);
  if (pending.length === 0) {
    return state.annotations === list ? state : { ...state, annotations: list };
  }
  return { ...state, annotations: [...list, ...pending] };
};

const startOf = (state: NoteSlice, target: NoteTarget): NoteSlice => {
  const same =
    state.noteTarget?.nodeId === target.nodeId &&
    state.noteTarget.anchor.start === target.anchor.start &&
    state.noteTarget.anchor.exact === target.anchor.exact;
  return same ? state : { ...state, noteTarget: target, noteDraft: "", noteError: undefined };
};

const submittedOf = (state: NoteSlice, card: AnnotationCard): NoteSlice => ({
  ...state,
  annotations: [...state.annotations, card],
  noteTarget: undefined,
  noteDraft: "",
  noteError: undefined,
  noteBusy: true,
  noteSeq: state.noteSeq + 1,
  noteEditorOpen: false,
});

const settledOf = (
  state: NoteSlice,
  intent: Extract<NoteIntent, { kind: "noteSettled" }>,
): NoteSlice => {
  if (intent.ok) {
    // Success only ends "submitting": the optimistic card is **not** confirmed here — the real
    // card lands via the `reload` that follows.
    // If it were confirmed first and the reload then failed, that `tmp-*` card could never be
    // deleted (no longer unconfirmed) and clicking it would 404 for sure.
    return state.noteBusy ? { ...state, noteBusy: false, noteError: undefined } : state;
  }
  return {
    ...state,
    annotations: withoutOptimistic(state.annotations),
    noteBusy: false,
    noteError: intent.message ?? "提交失败",
  };
};

const panelOf = (state: NoteSlice, intent: NoteIntent): NoteSlice => {
  if (intent.kind !== "annotateCancel") {
    return state.noteTarget === undefined || state.noteEditorOpen
      ? state
      : { ...state, noteEditorOpen: true };
  }
  return state.noteTarget === undefined && !state.noteEditorOpen
    ? state
    : {
        ...state,
        noteTarget: undefined,
        noteDraft: "",
        noteEditorOpen: false,
        noteError: undefined,
      };
};

/** Draft / visible notice (same value returns the same reference). */
const draftOf = (state: NoteSlice, text: string): NoteSlice =>
  state.noteDraft === text ? state : { ...state, noteDraft: text };

const noticeOf = (state: NoteSlice, message: string): NoteSlice =>
  state.noteError === message ? state : { ...state, noteError: message };

/** The optimistic landing and settlement of a submit (success/failure). Both parameter and return are `NoteSlice`: `reduceNote` has already early-returned every other kind, so "unhandled" is impossible here. */
const outcomeOf = (
  state: NoteSlice,
  intent: Extract<
    NoteIntent,
    { readonly kind: "noteSubmitted" } | { readonly kind: "noteSettled" }
  >,
): NoteSlice => {
  if (intent.kind === "noteSubmitted") return submittedOf(state, intent.card);
  return settledOf(state, intent);
};

export const reduceNote = (state: NoteSlice, intent: NoteIntent): NoteSlice => {
  if (intent.kind === "annotateStart") {
    return {
      ...startOf(state, { nodeId: intent.nodeId, anchor: intent.anchor }),
      noteEditorOpen: true,
    };
  }
  if (intent.kind === "selectionMade") {
    return startOf(state, { nodeId: intent.nodeId, anchor: intent.anchor });
  }
  if (intent.kind === "annotateButton" || intent.kind === "annotateCancel") {
    return panelOf(state, intent);
  }
  if (intent.kind === "annotationOpened") return state;
  if (intent.kind === "noteChanged") return draftOf(state, intent.text);
  if (intent.kind === "noteError") return noticeOf(state, intent.message);
  // Only two kinds remain at this point (the early returns above are the exhaustiveness proof): one more kind would be a compile error here.
  return intent.kind === "annotationsLoaded"
    ? listOf(state, intent.list)
    : outcomeOf(state, intent);
};

export interface DiffSlice {
  readonly diff: DiffState;
}

/** `diffToggled` is followed by `notes-wire.ts`'s `afterOf`, which dispatches `diffShown` once the server result arrives; here only the open/close state lands (same reference = unchanged). */
export const reduceDiff = (state: DiffSlice, intent: DiffIntent): DiffSlice => {
  if (intent.kind === "diffShown") {
    return {
      ...state,
      diff: {
        open: true,
        nodeId: intent.nodeId,
        chunks: intent.chunks,
        degraded: intent.degraded,
        ...(intent.reason === undefined ? {} : { reason: intent.reason }),
      },
    };
  }
  if (intent.kind === "diffToggled") {
    return state.diff.open ? { ...state, diff: closedDiff } : state;
  }
  return state;
};
