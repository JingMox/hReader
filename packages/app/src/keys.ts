// This layer owns: a pure keyboard → Intent mapping (no `document`/`window` reads). `KeyLike`
// carries only what single-key judgment needs, so "single-key shortcuts do not fire while focus
// is in an input" can also be tested as a pure function (the `target`'s tag name comes from the
// caller).

import type { ReaderIntent, ReaderState } from "./state.ts";

export interface KeyTargetLike {
  readonly tagName?: string;
  readonly isContentEditable?: boolean;
}

export interface KeyLike {
  readonly key: string;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly target?: KeyTargetLike | null;
  /** Called once by `boot` when the event was consumed: arrow keys/space/F5 must be blocked or the browser pages or refreshes first. */
  readonly preventDefault?: () => void;
}

const EDITABLE_TAGS: readonly string[] = ["INPUT", "TEXTAREA", "SELECT"];

/** A modifier key means it is not a single-key command: ⌘J / Ctrl+K are reserved for the browser and a future panel search. */
const modified = (event: KeyLike): boolean =>
  event.metaKey === true || event.ctrlKey === true || event.altKey === true;

const isEditableTarget = (target: KeyTargetLike | null | undefined): boolean =>
  target !== null &&
  target !== undefined &&
  (target.isContentEditable === true ||
    EDITABLE_TAGS.includes((target.tagName ?? "").toUpperCase()));

const diffShortcutOf = (event: KeyLike): ReaderIntent | undefined => {
  if (event.shiftKey === true && (event.key === "D" || event.key === "d"))
    return { kind: "diffToggled" };
  // `w` is Revert (undo the previous revision), not "accept" — the kind name must match the semantics.
  return event.key === "w" ? { kind: "revert" } : undefined;
};

const isPrintableShortcut = (event: KeyLike, state: ReaderState): ReaderIntent | undefined => {
  const diffIntent = diffShortcutOf(event);
  if (diffIntent !== undefined) return diffIntent;
  if (event.key === "/") return { kind: "searchOpened" };
  if (event.key === "j") return { kind: "move", delta: 1 };
  if (event.key === "k") return { kind: "move", delta: -1 };
  if (event.key === "h") return { kind: "toggleFocus" };
  if (event.key === "c")
    return state.activeId === undefined ? undefined : { kind: "openSidenote", id: state.activeId };
  return undefined;
};

/** In present mode the keyboard only accepts paging/exit: every other key is swallowed wholesale — read-write keys like `j`/`w` must never leak into reader state. */
const presentIntentOf = (event: KeyLike, state: ReaderState): ReaderIntent | undefined => {
  switch (event.key) {
    case "ArrowRight":
    case "ArrowDown":
    case " ":
    case "PageDown":
      return { kind: "presentAdvanced" };
    case "ArrowLeft":
    case "ArrowUp":
    case "PageUp":
      return { kind: "presentBack" };
    case "Home":
      return { kind: "presentMoved", page: 0 };
    case "End":
      return { kind: "presentMoved", page: state.pages.length - 1 };
    case "Escape":
    case "p":
    case "F5":
      return { kind: "presentExited" };
    default:
      return undefined;
  }
};

export const intentOf = (event: KeyLike, state: ReaderState): ReaderIntent | undefined => {
  if (modified(event) || isEditableTarget(event.target)) return undefined;
  if (state.present.active) {
    // In present mode Shift counts as a modifier too: there is no Shift+D-style command to let
    // through, and Shift+arrow paging would be a misfire.
    // The immersive shortcut (i) does not respond during present — the present shell has its own
    // exit key; the two states don't stack shortcuts.
    return event.shiftKey === true ? undefined : presentIntentOf(event, state);
  }
  // Esc exits immersive before closing a panel: immersive is the outer shell, and the sidebar is
  // invisible inside it, so "close panel" is meaningless there.
  if (event.key === "Escape")
    return state.immersive ? { kind: "immersiveToggled" } : { kind: "panelClosed" };
  // Only a bare lowercase "i" toggles: a synthetic event can carry key "i" with shiftKey set,
  // and that must not toggle. Real Shift+I and CapsLock both deliver "I", which is already dead.
  if (event.key === "i" && event.shiftKey !== true) return { kind: "immersiveToggled" };
  if (event.key === "p" || event.key === "F5") return { kind: "presentEntered" };
  return isPrintableShortcut(event, state);
};
