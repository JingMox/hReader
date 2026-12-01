// This layer owns: browser-side wiring (state → DOM full sync + right-column annotation/diff
// rendering + two write requests + `keydown` event-source adaptation); all rendering is pure
// functions, IO is injected.
// Split out of `main.ts` / `boot.ts`: the entry keeps only assembly; rendering and state sync
// live here.

import type { AppIo, RevisionResponse } from "./io.ts";
import type { Host } from "./dom.ts";
import { escapeAttr } from "./escape-attr.ts";
import { releaseFocusInside } from "./focus.ts";
import type { KeyLike } from "./keys.ts";
import type { ReaderState } from "./state.ts";
import type { Widget } from "./widgets/library.ts";
import { annotationSpecsOf, type AnnotationView } from "./widgets/sidenotes.ts";
import { diffSpecsOf, diffStatusOf, type DiffView } from "./widgets/diffview.ts";
import { selectionIntentOf, type RawSelection, type SelectionIntent } from "./widgets/selection.ts";

const ROOT = "#hr-root";

/** The chrome containers `data-hr-immersive` hides wholesale — the mirror of the styles.css list; a focus inside any of them must leave when the mode attribute lands (the clicked `#hr-immersive-btn` sits inside `#hr-statusbar`). `#hr-present` is the one exception: styles.css keeps it painted while presenting, and the sweep below skips it then. */
const IMMERSIVE_HIDDEN: readonly string[] = [
  `${ROOT} #hr-library`,
  `${ROOT} #hr-notes`,
  `${ROOT} #hr-ann-panel`,
  `${ROOT} #hr-statusbar`,
  `${ROOT} #hr-controls`,
  `${ROOT} #hr-foreign`,
  `${ROOT} #hr-present`,
];

/** Minimal view of a real `keydown`: reads `key`/`metaKey`/`ctrlKey`/`altKey`/`shiftKey` plus `target` (`tagName`/`isContentEditable`). `keys.ts`'s `KeyLike` is the single source of truth for this list — forward one fewer and a shortcut becomes permanently unreachable from the real entry (`shiftKey` was once dropped, and Shift+D could not produce `diffToggled`); when `keys.ts` reads a new field, this and `keySourceOf` must be updated in sync. */
interface KeyboardLike {
  readonly key: string;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly target?: { readonly tagName?: string; readonly isContentEditable?: boolean } | null;
  /** A prototype-chain method — must be wrapped in a forwarder (`this` must not be lost). */
  readonly preventDefault?: () => void;
}

/** Minimal declaration of browser globals (this repo's tsconfig has no DOM lib): this file's key source only uses these two members. */
declare const window: {
  readonly addEventListener: (type: string, listener: (event: KeyboardLike) => void) => void;
  readonly removeEventListener: (type: string, listener: (event: KeyboardLike) => void) => void;
};

/** `window`'s `keydown` → `KeyLike` (`boot` only accepts this injected function). */
export const keySourceOf = (handler: (event: KeyLike) => void): (() => void) => {
  const listener = (event: KeyboardLike): void => {
    handler({
      key: event.key,
      metaKey: event.metaKey === true,
      ctrlKey: event.ctrlKey === true,
      altKey: event.altKey === true,
      shiftKey: event.shiftKey === true,
      target: event.target ?? null,
      preventDefault: () => {
        event.preventDefault?.();
      },
    });
  };
  window.addEventListener("keydown", listener);
  return () => {
    window.removeEventListener("keydown", listener);
  };
};

const isRevisionResponse = (value: unknown): value is RevisionResponse =>
  typeof value === "object" && value !== null && typeof Reflect.get(value, "revision") === "string";

/** The two right-column annotation groups: `pending` / `resolved`. */
export const renderAnnotations = (
  host: Host,
  parent: string,
  view: readonly AnnotationView[],
): void => {
  const specs = annotationSpecsOf(view);
  host.children(`${parent} #hr-notes-pending`, specs.pending);
  host.children(`${parent} #hr-notes-resolved`, specs.resolved);
};

/** Diff panel: writes only to the right column; the body DOM is never touched. */
export const renderDiff = (host: Host, parent: string, view: DiffView): void => {
  host.children(`${parent} #hr-diff-chunks`, diffSpecsOf(view));
  host.text(`${parent} #hr-diff-status`, diffStatusOf(view));
};

/**
 * One state → render sync (reads state only, no IO). `renderNotes` is injected by `boot`: this
 * file cannot reference `notes-wire.ts` back (it imports this file's render functions — that
 * would be a cycle).
 */
export const syncView = (view: {
  readonly host: Host;
  readonly widgets: readonly Widget[];
  /** Absent = the annotation layer is not wired. */
  readonly renderNotes?: (state: ReaderState) => void;
}): ((next: ReaderState) => void) => {
  const { host, widgets, renderNotes } = view;
  return (next: ReaderState): void => {
    for (const widget of widgets) widget.update(next);
    renderNotes?.(next);
    // Immersive only flips a data attribute on the root: which chrome exits is entirely a style-layer matter (`data-hr-doc`/`data-hr-present` follow the same pattern).
    host.attr(ROOT, "data-hr-immersive", next.immersive ? "" : undefined);
    // The hidden chrome must not keep DOM focus (#54 rule): the clicked
    // `#hr-immersive-btn` itself sits inside `#hr-statusbar`, so any focus held
    // in the hiding containers releases to the body.
    if (next.immersive) {
      for (const hidden of IMMERSIVE_HIDDEN) {
        // While presenting, #hr-present stays painted inside immersive (the decided escape
        // hatch): it is not a hidden container then, so a still-visible control's focus holds.
        if (hidden === `${ROOT} #hr-present` && next.present.active) continue;
        releaseFocusInside(host, hidden);
      }
    } else {
      // `#hr-immersive-exit` is a direct child of the root, display:none only
      // outside immersive — the entry sweep cannot reach it, so exiting
      // releases its focus here (else Space/Enter re-clicks the hidden button
      // and silently re-enters).
      releaseFocusInside(host, `${ROOT} #hr-immersive-exit`);
    }
    host.cls(`${ROOT} #hr-notes`, "sidenotes--open", next.panel === "sidenote" || next.diff.open);
    host.cls(`${ROOT} #hr-note-editor`, "sidenote-editor--open", next.noteEditorOpen);
    // The editor hides via the class flip above — a focused draft/submit/cancel
    // inside must not keep DOM focus once it is display:none.
    if (!next.noteEditorOpen) releaseFocusInside(host, `${ROOT} #hr-note-editor`);
    host.cls(`${ROOT} #hr-diff`, "diff--open", next.diff.open);
    // `#hr-note-btn` starts with `hidden` in the template (the no-JS fallback); this is the only
    // place responsible for removing/restoring it:
    // a selection exists (`noteTarget` set) → remove it; selection cancelled/submitted → put it
    // back. `[hidden]` is not overridden via CSS.
    host.attr(`${ROOT} #hr-note-btn`, "hidden", next.noteTarget === undefined ? "" : undefined);
    if (next.noteTarget === undefined) releaseFocusInside(host, `${ROOT} #hr-note-btn`);
    // `hr-note-target` outlines share the same fact source: when the selection is gone they are
    // all swept away — after selecting across several blocks, multiple orange outlines remain;
    // `cls` only changes the first match, so each block must be named by `data-hr-id`.
    if (next.noteTarget === undefined) {
      for (const element of host.all(`${ROOT} .hr-note-target`)) {
        const id = element.getAttribute("data-hr-id");
        if (id !== null)
          host.cls(`${ROOT} [data-hr-id="${escapeAttr(id)}"]`, "hr-note-target", false);
      }
    }
  };
};

/** Diff's Revert: sends a single undo; the body is refreshed by the `doc.changed` that follows. */
export const revertOf = async (io: AppIo, docId: string): Promise<RevisionResponse> => {
  if (io.post === undefined) throw new Error("当前 IO 未实现写请求（POST）");
  return await io.post(`/api/doc/${encodeURIComponent(docId)}/undo`, {}, isRevisionResponse);
};

/** Submit an annotation: on failure the caller withdraws the optimistically rendered one. */
export const submitAnnotationOf = async (
  io: AppIo,
  docId: string,
  body: Readonly<Record<string, unknown>>,
): Promise<RevisionResponse> => {
  if (io.post === undefined) throw new Error("当前 IO 未实现写请求（POST）");
  return await io.post(
    `/api/doc/${encodeURIComponent(docId)}/annotations`,
    body,
    isRevisionResponse,
  );
};

/** Text selection → intent: persistence is `annotationOps`'s job; this only produces the descriptor. */
export const annotationIntentOf = (selection: RawSelection): SelectionIntent =>
  selectionIntentOf(selection);
