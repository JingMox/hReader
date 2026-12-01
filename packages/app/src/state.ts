// This layer owns: all reader state and state transitions (pure functions). No DOM, no timers,
// no fetch: `reduce(state, intent)` returning the **same reference** means "nothing changed", and
// `store` uses that to skip notifying subscribers.

import {
  initialNoteSlice,
  isDiffIntent,
  isNoteIntent,
  reduceDiff,
  reduceNote,
  type DiffIntent,
  type DiffSlice,
  type NoteIntent,
  type NoteSlice,
} from "./notes-state.ts";
import { closedDiff } from "./notes.ts";

export interface OutlineNode {
  readonly id: string;
  readonly level: number;
  readonly text: string;
  readonly children?: readonly OutlineNode[];
}

export type ConnState = "connecting" | "live" | "reconnecting" | "offline";

export type Panel = "closed" | "sidenote";

/** All present-mode state: only "open or not + which page"; in-page steps are a DOM fact the widget accounts for itself. */
export interface PresentMode {
  readonly active: boolean;
  /** 0-based page number; kept after exit so a re-entry resumes where it left off. */
  readonly page: number;
}

export interface ReaderState extends NoteSlice, DiffSlice {
  readonly docId: string;
  readonly revision: string;
  /** The actually applied theme (only updated on `themeSettled ok:true`). */
  readonly theme: string;
  /** The theme `<select>` displays: the one the user just picked; reverts to `theme` on failure. */
  readonly themeRequested: string;
  readonly outline: readonly OutlineNode[];
  /** Block ids (`data-hr-id`) in document order — `j`/`k` and TOC highlighting both follow it. */
  readonly blocks: readonly string[];
  /** Present pages (`data-hr-id` in document order): top-level `h1`/`section`; when neither exists, degrades to all top-level blocks. */
  readonly pages: readonly string[];
  readonly present: PresentMode;
  readonly activeId: string | undefined;
  readonly sidenoteId: string | undefined;
  readonly panel: Panel;
  readonly focus: boolean;
  readonly conn: ConnState;
  readonly searchOpen: boolean;
  /** The doc-metadata panel (statusbar info button): same transient kind as `searchOpen`, and the two are mutually exclusive. */
  readonly metaOpen: boolean;
  readonly themePending: boolean;
  /** Immersive mode: hides all chrome (banner/statusbar/sidebar), leaving only the reading surface; independent of present mode. */
  readonly immersive: boolean;
  /** Most recently fetched body HTML (input for block-level diff; `canvas` keeps its own `revision` bookkeeping). */
  readonly documentHtml: string;
  /** Blocks named by the latest `doc.changed` (empty means "the whole document may have changed"). */
  readonly changedNodes: readonly string[];
}

export type ReaderIntent =
  | {
      readonly kind: "blocksLoaded";
      readonly blocks: readonly string[];
      readonly outline: readonly OutlineNode[];
      readonly revision?: string;
      readonly html?: string;
      /** Absent means "keep the current page table": the first-screen bookkeeping dispatch has no model and must not clear the table. */
      readonly pages?: readonly string[];
    }
  | { readonly kind: "outlineLoaded"; readonly outline: readonly OutlineNode[] }
  | { readonly kind: "move"; readonly delta: 1 | -1 }
  | { readonly kind: "scrollTo"; readonly id: string }
  | {
      readonly kind: "documentChanged";
      readonly revision: string;
      readonly blocks?: readonly string[];
      readonly changedNodes?: readonly string[];
      readonly html?: string;
    }
  | { readonly kind: "toggleFocus" }
  | { readonly kind: "openSidenote"; readonly id: string }
  | { readonly kind: "panelClosed" }
  | { readonly kind: "searchOpened" }
  | { readonly kind: "metaOpened" }
  | { readonly kind: "conn"; readonly conn: ConnState }
  | { readonly kind: "themeSelected"; readonly theme: string }
  | { readonly kind: "themeSettled"; readonly theme: string; readonly ok: boolean }
  | { readonly kind: "presentEntered"; readonly page?: number }
  | { readonly kind: "presentExited" }
  | { readonly kind: "presentMoved"; readonly page: number }
  | { readonly kind: "presentAdvanced" }
  | { readonly kind: "presentBack" }
  | { readonly kind: "immersiveToggled" }
  | NoteIntent
  | DiffIntent;

export const initialState = (docId: string, theme: string): ReaderState => ({
  ...initialNoteSlice,
  diff: closedDiff,
  docId,
  revision: "",
  theme,
  themeRequested: theme,
  outline: [],
  blocks: [],
  pages: [],
  present: { active: false, page: 0 },
  activeId: undefined,
  sidenoteId: undefined,
  panel: "closed",
  focus: false,
  conn: "connecting",
  searchOpen: false,
  metaOpen: false,
  themePending: false,
  immersive: false,
  documentHtml: "",
  changedNodes: [],
});

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index]);

/** No wraparound at the ends: `j` on the last block stays put (returns the same reference). */
const movedOf = (state: ReaderState, delta: 1 | -1): string | undefined => {
  const at = state.activeId === undefined ? -1 : state.blocks.indexOf(state.activeId);
  const next = at === -1 ? 0 : Math.min(state.blocks.length - 1, at + delta);
  if (at === -1) return state.blocks[0];
  if (delta === 1 && at >= state.blocks.length - 1) return undefined;
  if (delta === -1 && at <= 0) return undefined;
  return state.blocks[next];
};

const withPanel = (state: ReaderState, id: string): ReaderState => ({
  ...state,
  sidenoteId: id,
  panel: "sidenote",
  activeId: id,
});

type IntentOf<K extends ReaderIntent["kind"]> = Extract<ReaderIntent, { kind: K }>;

type DocIntent = IntentOf<"blocksLoaded"> | IntentOf<"documentChanged"> | IntentOf<"outlineLoaded">;
type NavIntent = IntentOf<"move"> | IntentOf<"scrollTo"> | IntentOf<"toggleFocus">;
type PanelIntent =
  | IntentOf<"openSidenote">
  | IntentOf<"panelClosed">
  | IntentOf<"searchOpened">
  | IntentOf<"metaOpened">;

/** When the page table shrinks, pull present mode back into the legal range: no pages means exit present (a blank present screen is worse than "pressing does nothing"). */
const presentOfPages = (present: PresentMode, pages: readonly string[]): PresentMode => {
  if (pages.length === 0) return present.active ? { ...present, active: false } : present;
  if (present.page < pages.length) return present;
  return { ...present, page: pages.length - 1 };
};

const reduceBlocks = (state: ReaderState, intent: IntentOf<"blocksLoaded">): ReaderState => {
  const pages = intent.pages ?? state.pages;
  const same =
    sameList(state.blocks, intent.blocks) &&
    state.outline === intent.outline &&
    sameList(state.pages, pages);
  const html = intent.html ?? state.documentHtml;
  const present = presentOfPages(state.present, pages);
  if (same && html === state.documentHtml && present === state.present) return state;
  return {
    ...state,
    revision: intent.revision ?? state.revision,
    blocks: intent.blocks,
    outline: intent.outline,
    pages,
    documentHtml: html,
    present,
    activeId: state.activeId ?? intent.blocks[0],
  };
};

const reduceChanged = (state: ReaderState, intent: IntentOf<"documentChanged">): ReaderState => {
  const blocks = intent.blocks ?? state.blocks;
  const activeStill = state.activeId !== undefined && blocks.includes(state.activeId);
  return {
    ...state,
    revision: intent.revision,
    blocks,
    documentHtml: intent.html ?? state.documentHtml,
    changedNodes: intent.changedNodes ?? [],
    activeId: activeStill ? state.activeId : blocks[0],
  };
};

const reduceOutline = (state: ReaderState, intent: IntentOf<"outlineLoaded">): ReaderState =>
  state.outline === intent.outline ? state : { ...state, outline: intent.outline };

const reduceDoc = (state: ReaderState, intent: DocIntent): ReaderState => {
  if (intent.kind === "outlineLoaded") return reduceOutline(state, intent);
  return intent.kind === "blocksLoaded"
    ? reduceBlocks(state, intent)
    : reduceChanged(state, intent);
};

const reduceNav = (state: ReaderState, intent: NavIntent): ReaderState => {
  if (intent.kind === "toggleFocus") return { ...state, focus: !state.focus };
  if (intent.kind === "scrollTo")
    return state.activeId === intent.id ? state : { ...state, activeId: intent.id };
  const next = movedOf(state, intent.delta);
  return next === undefined || next === state.activeId ? state : { ...state, activeId: next };
};

const reducePanel = (state: ReaderState, intent: PanelIntent): ReaderState => {
  // Search and meta panels are mutually exclusive — opening one closes the other
  // (two stacked fixed overlays are unusable).
  if (intent.kind === "searchOpened")
    return state.searchOpen ? state : { ...state, searchOpen: true, metaOpen: false };
  if (intent.kind === "metaOpened")
    return state.metaOpen ? state : { ...state, metaOpen: true, searchOpen: false };
  if (intent.kind === "panelClosed")
    return state.panel === "closed" && !state.searchOpen && !state.metaOpen
      ? state
      : { ...state, panel: "closed", searchOpen: false, metaOpen: false };
  return state.panel === "sidenote" && state.sidenoteId === intent.id
    ? state
    : withPanel(state, intent.id);
};

const reduceConn = (state: ReaderState, intent: IntentOf<"conn">): ReaderState =>
  state.conn === intent.conn ? state : { ...state, conn: intent.conn };

type PresentIntent =
  | IntentOf<"presentEntered">
  | IntentOf<"presentExited">
  | IntentOf<"presentMoved">
  | IntentOf<"presentAdvanced">
  | IntentOf<"presentBack">;

const isPresentIntent = (intent: ReaderIntent): intent is PresentIntent =>
  intent.kind === "presentEntered" ||
  intent.kind === "presentExited" ||
  intent.kind === "presentMoved" ||
  intent.kind === "presentAdvanced" ||
  intent.kind === "presentBack";

/** Page numbers always converge to `[0, pages.length-1]`: Home/End and out-of-range hashes share this one clamp point. */
const clampPage = (state: ReaderState, page: number): number =>
  Math.min(Math.max(page, 0), state.pages.length - 1);

const reducePresent = (state: ReaderState, intent: PresentIntent): ReaderState => {
  if (intent.kind === "presentExited")
    return state.present.active
      ? { ...state, present: { ...state.present, active: false } }
      : state;
  if (intent.kind === "presentEntered") {
    // With nothing to paginate, do not enter present mode — a blank screen is worse than "pressing does nothing".
    if (state.pages.length === 0 || state.present.active) return state;
    return {
      ...state,
      present: { active: true, page: clampPage(state, intent.page ?? state.present.page) },
    };
  }
  if (!state.present.active) return state;
  const target =
    intent.kind === "presentMoved"
      ? intent.page
      : intent.kind === "presentAdvanced"
        ? state.present.page + 1
        : state.present.page - 1;
  const page = clampPage(state, target);
  return page === state.present.page ? state : { ...state, present: { ...state.present, page } };
};

const reduceTheme = (
  state: ReaderState,
  intent: IntentOf<"themeSelected"> | IntentOf<"themeSettled">,
): ReaderState => {
  if (intent.kind === "themeSelected") {
    return state.themePending || state.themeRequested === intent.theme
      ? state
      : { ...state, themePending: true, themeRequested: intent.theme };
  }
  // Success: the applied theme follows; failure: the dropdown falls back to the truly applied one (no hardcoded default name).
  return intent.ok
    ? { ...state, themePending: false, theme: intent.theme, themeRequested: intent.theme }
    : { ...state, themePending: false, themeRequested: state.theme };
};

const isDocIntent = (intent: ReaderIntent): intent is DocIntent =>
  intent.kind === "blocksLoaded" ||
  intent.kind === "documentChanged" ||
  intent.kind === "outlineLoaded";

const isNavIntent = (intent: ReaderIntent): intent is NavIntent =>
  intent.kind === "move" || intent.kind === "scrollTo" || intent.kind === "toggleFocus";

const isPanelIntent = (intent: ReaderIntent): intent is PanelIntent =>
  intent.kind === "openSidenote" ||
  intent.kind === "panelClosed" ||
  intent.kind === "searchOpened" ||
  intent.kind === "metaOpened";

/** The top level only "dispatches to groups", so each group's switch/branch complexity stays manageable on its own. */
export const reduce = (state: ReaderState, intent: ReaderIntent): ReaderState => {
  if (isDocIntent(intent)) return reduceDoc(state, intent);
  if (isNoteIntent(intent)) {
    const next = reduceNote(state, intent);
    return next === state ? state : { ...state, ...next };
  }
  if (isDiffIntent(intent)) {
    const next = reduceDiff(state, intent);
    return next === state ? state : { ...state, ...next };
  }
  if (isNavIntent(intent)) return reduceNav(state, intent);
  if (isPanelIntent(intent)) return reducePanel(state, intent);
  if (isPresentIntent(intent)) return reducePresent(state, intent);
  if (intent.kind === "immersiveToggled") return { ...state, immersive: !state.immersive };
  if (intent.kind === "conn") return reduceConn(state, intent);
  return reduceTheme(state, intent);
};
