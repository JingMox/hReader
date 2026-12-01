// This layer owns: the **wiring details** for annotations/diff (DOM events + single-exit side
// effects + right-column rendering).
// `boot` has only two exits: `before(intent)` is evaluated **before** dispatch (the guard),
// `after(intent)` runs **after** dispatch (for rendering).
// Both responsibilities live here so a guard can never again read post-dispatch state.

import type { Host, TargetLike } from "./dom.ts";
import { escapeAttr } from "./escape-attr.ts";
import {
  annotationIntentOf,
  renderAnnotations,
  renderDiff,
  revertOf,
  submitAnnotationOf,
} from "./wiring.ts";
import type { AppIo } from "./io.ts";
import type { RawSelection } from "./widgets/selection.ts";
import { optimisticCardOf, type AnnotationCard, type NoteAnchor } from "./notes.ts";
import { withLost } from "./notes-state.ts";
import type { ReaderIntent, ReaderState } from "./state.ts";
import type { Store } from "./store.ts";

/** A try/catch selector: an illegal id always means "not found" — exceptions never escape the callback. */
const foundNodeOf = (host: Host, id: string): string | undefined => {
  try {
    return host.has?.(`#hr-root [data-hr-id="${escapeAttr(id)}"]`) === true ? id : undefined;
  } catch {
    return undefined;
  }
};

/** Annotation-related IO and text sources: all injected — `boot` only does the wiring. */
export interface NotesDeps {
  readonly io: AppIo;
  readonly fetchAnnotations: () => Promise<{
    readonly annotations: readonly AnnotationCard[];
    readonly lost?: readonly string[];
    /** Human-readable diagnostics for dirty meta: `load` joins them into `noteError`. */
    readonly diagnostics?: readonly string[];
  }>;
  /** The diff computed by the server (the browser has no second algorithm). */
  readonly fetchDiff?: (annotationId: string) => Promise<{
    /**
     * The real id of this block in the **current** document (`AnnotationDiffBody.nodeId` in
     * `contracts.ts`): after a successful re-identification it differs from the id recorded in
     * the annotation. The panel marks blocks by it, so it trusts the response, not the local
     * `activeId`.
     */
    readonly nodeId: string;
    readonly chunks: readonly { readonly kind: "same" | "ins" | "del"; readonly text: string }[];
    readonly degraded: boolean;
    readonly degradedReason?: string;
  }>;
  readonly textOf: (id: string) => string | undefined;
}

const ROOT = "#hr-root";

const noteAnchorOfWorkable = (
  deps: NotesDeps,
  store: Store,
):
  | {
      readonly nodeId: string;
      readonly anchor: {
        readonly exact: string;
        readonly prefix: string;
        readonly suffix: string;
        readonly start: number;
      };
    }
  | undefined => {
  const id = store.get().activeId;
  if (id === undefined) return undefined;
  const text = deps.textOf(id);
  if (text === undefined || text.trim() === "") return undefined;
  return { nodeId: id, anchor: { exact: text, prefix: "", suffix: "", start: 0 } };
};

interface NotesScope {
  readonly host: Host;
  readonly notes: NotesDeps;
  readonly reload: () => Promise<void>;
  readonly store: Store;
  readonly pump: (task: () => Promise<void>) => void;
  readonly dispatch: (intent: ReaderIntent) => void;
}

/** The single exit for submits: optimistic card → POST → success swaps in the real card / failure rolls back + a notice. */
const submitFlow =
  (scope: NotesScope): ((card: AnnotationCard, anchor?: NoteAnchor) => void) =>
  (card, anchor) => {
    const { notes, store } = scope;
    scope.pump(async () => {
      try {
        await submitAnnotationOf(notes.io, store.get().docId, {
          nodeId: card.nodeId,
          note: card.note,
          ...(anchor === undefined ? {} : { anchor }),
        });
        // POST success ≠ right column refreshed: keep `optimistic:true` and only end
        // "submitting"; the `reload` that follows replaces the optimistic card with the server
        // card (`listOf` claims it by same-block-same-text);
        // flipping it to confirmed early would make that `tmp-*` card undeletable if the reload
        // fails.
        store.dispatch({ kind: "noteSettled", ok: true });
        await scope.reload();
      } catch (error: unknown) {
        store.dispatch({
          kind: "noteSettled",
          ok: false,
          message: error instanceof Error ? error.message : "提交失败",
        });
      }
    });
  };

/** Focus an annotation card: dispatch `annotationOpened` (the single intent exit), then scroll
 *  the anchored block into view and flag it. Card clicks and "search hit → same-doc annotation"
 *  share this path (the D61 search panel calls it too). */
export const focusAnnotationCard = (
  scope: {
    readonly host: Host;
    readonly store: Store;
    readonly dispatch: (intent: ReaderIntent) => void;
  },
  id: string,
): void => {
  const { host, store, dispatch } = scope;
  dispatch({ kind: "annotationOpened", id });
  const card = store.get().annotations.find((item) => item.id === id);
  if (card === undefined || card.lost !== undefined) return;
  const target = foundNodeOf(host, card.nodeId);
  if (target === undefined) return;
  host.scrollTo(`${ROOT} [data-hr-id="${escapeAttr(target)}"]`);
  host.cls(`${ROOT} [data-hr-id="${escapeAttr(target)}"]`, "hr-note-target", true);
};

const wireNotesDom = (host: Host, store: Store, dispatch: (intent: ReaderIntent) => void): void => {
  host.on(`${ROOT} #hr-note-btn`, "click", () => {
    dispatch({ kind: "annotateButton" });
  });
  host.on(`${ROOT} #hr-note-cancel`, "click", () => {
    dispatch({ kind: "annotateCancel" });
  });
  host.on(`${ROOT} #hr-note-draft`, "input", (event) => {
    dispatch({ kind: "noteChanged", text: event.value ?? "" });
  });
  const onCardClick = (event: TargetLike): void => {
    const id = event.closest?.("[data-hr-annotation]")?.getAttribute("data-hr-annotation");
    if (id === null || id === undefined) return;
    focusAnnotationCard({ host, store, dispatch }, id);
  };
  host.on(`${ROOT} #hr-notes-body`, "click", onCardClick);
  host.on(`${ROOT} #hr-notes-pending`, "click", onCardClick);
  host.on(`${ROOT} #hr-notes-resolved`, "click", onCardClick);
};

const wireSubmit = (
  host: Host,
  store: Store,
  dispatch: (intent: ReaderIntent) => void,
  submit: (card: AnnotationCard, anchor?: NoteAnchor) => void,
): void => {
  host.on(`${ROOT} #hr-note-submit`, "click", () => {
    // The submit button's availability depends on the draft; an empty draft sends no request.
    const state = store.get();
    const note = state.noteDraft.trim();
    const target = state.noteTarget;
    if (target === undefined || note === "") return;
    const card = optimisticCardOf(target, note, state.noteSeq);
    // Dispatch `noteSubmitted` first (optimistic card / close editor / clear draft / `noteBusy` /
    // `noteSeq` all live in the reducer), then do IO;
    // the anchor must be grabbed **before** dispatch — the reducer clears `noteTarget`.
    dispatch({ kind: "noteSubmitted", card });
    submit(card, target.anchor);
  });
};

/** State → right column: two annotation groups + the diff panel; the body DOM is never touched. */
export const renderNotes = (host: Host, state: ReaderState): void => {
  renderAnnotations(host, ROOT, state.annotations);
  host.text(`${ROOT} #hr-note-draft`, state.noteDraft);
  // Empty state writes an empty string (not "undefined"): the error element stays mounted; only its text changes.
  host.text(`${ROOT} #hr-note-error`, state.noteError ?? "");
  const { diff } = state;
  if (!diff.open) return;
  renderDiff(host, ROOT, {
    nodeId: diff.nodeId,
    chunks: diff.chunks,
    degraded: diff.degraded,
    ...(diff.reason === undefined ? {} : { reason: diff.reason }),
  });
};

interface NotesWire {
  readonly submit: (card: AnnotationCard, anchor?: NoteAnchor) => void;
  /** **Before** dispatch: only answers "may this intent pass". */
  readonly before: (intent: ReaderIntent) => boolean;
  /** **After** dispatch: only side effects and rendering (called once per intent). */
  readonly after: (intent: ReaderIntent) => void;
  readonly wireDom: () => void;
  readonly load: () => Promise<void>;
  readonly selection: (raw: RawSelection) => void;
}

const revertFlow = (scope: NotesScope): (() => void) => {
  // The panel closes only on success (a failure must not pretend it closed), so a repeated `w`
  // while one is in flight is blocked here.
  let inFlight = false;
  return () => {
    if (inFlight) return;
    inFlight = true;
    scope.pump(async () => {
      try {
        await revertOf(scope.notes.io, scope.store.get().docId);
        // After a successful revert, close the panel first: pressing `w` again would otherwise reach the next revision the viewer cannot see.
        if (scope.store.get().diff.open) scope.store.dispatch({ kind: "diffToggled" });
        await scope.reload();
      } finally {
        inFlight = false;
      }
    });
  };
};

const diffFlow =
  (scope: NotesScope): (() => void) =>
  () => {
    const { notes, store } = scope;
    // `activeId` only picks "the annotation on the current block"; which block gets marked is decided by the server response (see below).
    const activeId = store.get().activeId;
    const fetchDiff = notes.fetchDiff;
    if (activeId === undefined || fetchDiff === undefined) return;
    const card = store
      .get()
      .annotations.find((item) => item.nodeId === activeId && item.lost === undefined);
    if (card === undefined) return;
    scope.pump(async () => {
      const diff = await fetchDiff(card.id);
      // Use the authoritative id from the response: after re-identification it differs from the
      // id recorded in the annotation — the local `activeId` would mark a block no longer in the DOM.
      store.dispatch({
        kind: "diffShown",
        nodeId: diff.nodeId,
        chunks: diff.chunks,
        degraded: diff.degraded,
        ...(diff.degradedReason === undefined ? {} : { reason: diff.degradedReason }),
      });
    });
  };

/** A successful text selection gets visible feedback: mark that block with `hr-note-target` — otherwise the user cannot tell what was selected. */
const highlightBlock = (scope: NotesScope, nodeId: string): void => {
  const target = foundNodeOf(scope.host, nodeId);
  if (target !== undefined) {
    scope.host.cls(`${ROOT} [data-hr-id="${escapeAttr(target)}"]`, "hr-note-target", true);
  }
};

const afterOf = (scope: NotesScope): ((intent: ReaderIntent) => void) => {
  const revert = revertFlow(scope);
  const openDiff = diffFlow(scope);
  return (intent) => {
    if (intent.kind === "selectionMade") highlightBlock(scope, intent.nodeId);
    if (intent.kind === "diffToggled" && !scope.store.get().diff.open) openDiff();
    if (intent.kind === "revert") revert();
    if (intent.kind === "openSidenote") {
      const anchor = noteAnchorOfWorkable(scope.notes, scope.store);
      if (anchor === undefined) return;
      scope.store.dispatch({ kind: "selectionMade", ...anchor });
      scope.store.dispatch({ kind: "annotateButton" });
    }
  };
};

/** `w` works only while the diff panel is open — the check must read the real state before dispatch. */
const beforeOf = (scope: NotesScope): ((intent: ReaderIntent) => boolean) => {
  return (intent) => intent.kind !== "revert" || scope.store.get().diff.open;
};

export const wireNotes = (scope: NotesScope): NotesWire => {
  const { host, store, dispatch } = scope;
  const submit = submitFlow(scope);
  return {
    submit,
    before: beforeOf(scope),
    after: afterOf(scope),
    wireDom: () => {
      wireNotesDom(host, store, dispatch);
      wireSubmit(host, store, dispatch, submit);
    },
    load: async () => {
      const loaded = await scope.notes.fetchAnnotations();
      store.dispatch({
        kind: "annotationsLoaded",
        list: withLost(loaded.annotations, loaded.lost ?? []),
      });
      const diagnostics = loaded.diagnostics ?? [];
      // The consequence of dirty meta is "fewer annotations" — without a notice it is a silent loss.
      if (diagnostics.length > 0) {
        store.dispatch({ kind: "noteError", message: diagnostics.join("；") });
      }
    },
    selection: (raw) => {
      const intent = annotationIntentOf(raw);
      if (intent.kind === "crossBlock") {
        // Cross-block anchoring is for a later version, but "selected yet nothing happens" is a
        // defect: give a visible notice.
        dispatch({ kind: "noteError", message: "跨块选区只支持块内批注：请只选一个段落内的文字" });
        return;
      }
      if (intent.kind !== "annotate") return;
      // Must go through `dispatchIntent` (not `store.dispatch` directly), otherwise the highlight in `after` never runs.
      dispatch({ kind: "selectionMade", nodeId: intent.nodeId, anchor: intent.anchor });
    },
  };
};
