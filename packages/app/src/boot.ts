// This layer owns: assembly (store ← sse ← widgets ← keys ← style). No business rules:
// state transitions live in `state.ts`, rendering in `widgets/**`, full state → DOM sync in
// `wiring.ts`'s `syncView`, backoff in `sse.ts`; here there is only "wiring + serial pump".

import type { Host } from "./dom.ts";
import { intentOf, type KeyLike } from "./keys.ts";
import type { Sse, SseEvent, SseHandlers } from "./sse.ts";
import type { ConnState, OutlineNode, ReaderIntent, ReaderState } from "./state.ts";
import type { Store } from "./store.ts";
import type { StyleSwitch } from "./style-switch.ts";
import { changedNodesOf, flashChanged, type Schedule } from "./flash.ts";
import type { DocMetaReply, SearchHit, SearchReply } from "./guard.ts";
import { mountCanvas } from "./widgets/canvas.ts";
import type { Widget } from "./widgets/library.ts";
import { mountLibrary } from "./widgets/library.ts";
import { mountMeta, type MetaPanel } from "./widgets/meta.ts";
import { mountSearch } from "./widgets/search.ts";
import { mountSidenotes } from "./widgets/sidenotes.ts";
import { mountStatusbar } from "./widgets/statusbar.ts";
import { focusAnnotationCard, renderNotes, wireNotes, type NotesDeps } from "./notes-wire.ts";
import { missingAnchorsOf, reportMissingAnchors } from "./anchors.ts";
import type { RawSelection } from "./widgets/selection.ts";
import { COPY } from "./widgets/copy.ts";
import { mountPresent, type PresentShell, type PresentWidget } from "./widgets/present.ts";
import type { AnnPanelIo, AnnotateEnv, AnnotateIo } from "./widgets/annotate.ts";
import {
  mountForeign,
  type DocGate,
  type DocPermissions,
  type ForeignHandle,
  type ForeignInput,
  type PermissionPatch,
  type TrustLevel,
} from "./widgets/foreign.ts";
import { syncView } from "./wiring.ts";

// The doc-gate bridge push goes through window (delivered by the desktop shell's injected
// __HR_DESKTOP_CTX__ + location.assign).
declare const window: {
  readonly __HR_DESKTOP_CTX__?: { readonly bridgeToken?: string };
  readonly location: { assign(url: string): void };
};

export interface ModelResponse {
  readonly revision: string;
  readonly model: {
    readonly children?: readonly { readonly id?: string; readonly tag?: string }[];
  };
}

export interface OutlineResponse {
  readonly outline: { readonly nodes: readonly OutlineNode[] };
}

export interface BootDeps {
  readonly host: Host;
  readonly store: Store;
  /** Called by boot with the handlers; returns the connection object (`main.ts` supplies the real `EventSource`). */
  readonly openSse: (handlers: SseHandlers) => Sse;
  /** Timer for the flash; defaults to the real `setTimeout` (when `main.ts` does not pass one, the real implementation is used). */
  readonly schedule?: Schedule;
  readonly style: StyleSwitch;
  /** Document body HTML (`GET /s/<docId>`). */
  readonly documentHtml: string;
  /** Theme list and default name from the server: the client does not hardcode theme names. */
  readonly themes: readonly string[];
  /** Default name from the server; falls back to the first list item (tests may omit it — no magic strings in source). */
  readonly defaultTheme?: string;
  readonly fetchDocument: () => Promise<string>;
  readonly fetchModel: () => Promise<ModelResponse>;
  readonly fetchOutline: () => Promise<OutlineResponse>;
  /** Keyboard event source (the real implementation is `window`, injected by `main.ts`). */
  readonly keySource: (handler: (event: KeyLike) => void) => () => void;
  /** Wiring for annotations and diff; when absent, all annotation-related intents have no side effects. */
  readonly notes?: NotesDeps;
  /** Library search (the D61 panel opened by `/`); when absent, `/` only writes a statusbar hint. */
  readonly search?:
    | {
        /** `GET /api/search?q=…&limit=…` wrapper. */
        readonly fetch: (query: string) => Promise<SearchReply>;
        /** Hit navigation: the browser goes to `/?doc=`, the desktop shell goes through the `/open` bridge (the caller stashes `annotationId` across the page load). */
        readonly navigate: (path: string, annotationId?: string) => void;
      }
    | undefined;
  /** Doc-metadata panel (the statusbar info button): `GET`/`POST /api/doc/<id>/meta` wrappers; absent = the button writes a statusbar hint only. */
  readonly meta?:
    | {
        readonly fetch: () => Promise<DocMetaReply>;
        /** Delta bodies only (`addTags`/`removeTags`/`sourceUrl`) — a full `tags` list is never sent. */
        readonly post: (body: Readonly<Record<string, unknown>>) => Promise<DocMetaReply>;
        /** Desktop-shell external opener (`/open-external` bridge); absent = the link's `_blank` default. */
        readonly openExternal?: (url: string) => void;
      }
    | undefined;
  /** Annotation id to focus right after boot (read from sessionStorage by `main.ts` after a cross-doc annotation-hit navigation). */
  readonly focusAnnotation?: string | undefined;
  /** Browser environment for present mode (fullscreen / hash); absent = both side effects degrade to no-ops. */
  readonly present?: PresentShell;
  /** Diagnostic outlet (missing-anchor and other "must fail visibly" messages); `main.ts` wires it to `console.error`. */
  readonly logger?: (message: string) => void;
}

export interface Booted {
  readonly destroy: () => void;
  /** Selection event entry (`main.ts` calls it on `mouseup`; cross-block/blank selections produce no intent). */
  readonly selection?: (selection: RawSelection) => void;
}

/** `GET /api/doc/<id>/info`: the sole basis for startup classification; `trust`/`scripts`/`permissions` only matter for foreign documents. */
export interface DocInfo {
  readonly revision: string;
  readonly cls: "managed" | "normalizable" | "foreign";
  readonly reason?: string;
  readonly kind?: string;
  readonly trust?: TrustLevel;
  readonly scripts?: boolean;
  /** Effective permission view for a foreign document (scripts/network + source + global mode); absent on managed/normalizable. */
  readonly permissions?: DocPermissions;
  /** `/f/<cap>/<file>` iframe entry minted by the server; absent on older servers. */
  readonly frameUrl?: string;
}

/** Page data needed only on the managed path (theme list + body HTML); the iframe path does not fetch the body. */
export interface ManagedPage {
  readonly themes: readonly string[];
  readonly defaultTheme?: string;
  readonly documentHtml: string;
}

export interface ClassifiedBootDeps extends Omit<
  BootDeps,
  "documentHtml" | "themes" | "defaultTheme"
> {
  /** `GET /api/doc/<id>/info`: classify first, then decide between `boot` and the iframe path. */
  readonly fetchInfo: () => Promise<DocInfo>;
  /** Data source for the managed branch: foreign/normalizable first screens never call it (the iframe loads `/s/` itself). */
  readonly fetchPage: () => Promise<ManagedPage>;
  /** `POST /api/doc/:docId/permissions`; resolves to the effective view confirmed by the server. */
  readonly postPermissions: (patch: PermissionPatch) => Promise<DocPermissions>;
  /** `POST /normalize`; the response body is not read — after success `bootDocument` re-fetches info to re-classify. */
  readonly postNormalize: () => Promise<unknown>;
  /** `GET /api/theme`: the foreign shell's theme dropdown also needs the list (managed gets it via `fetchPage`). */
  readonly fetchThemes: () => Promise<{
    readonly themes: readonly string[];
    readonly default: string;
  }>;
  /** `POST /api/style {docId, visualId}`: a foreign document's theme is written into the file's `<style id="hr-theme">`. */
  readonly postStyle: (visualId: string) => Promise<unknown>;
  /** Annotate-mode IO + message env; absent = the annotate button never appears (tests/legacy shells). */
  readonly annotate?:
    | {
        readonly io: AnnotateIo;
        readonly env: AnnotateEnv;
        /** D55 side panel's write ops (mounted alongside annotate when present). */
        readonly panel?: { readonly io: AnnPanelIo } | undefined;
      }
    | undefined;
}

const ROOT = "#hr-root";

const blocksOfModel = (model: ModelResponse): readonly string[] =>
  (model.model.children ?? []).flatMap((node) => (node.id === undefined ? [] : [node.id]));

/**
 * Present pages = top-level `h1` (cover) + top-level `section` (one page per section), in document
 * order. When there are no sections at all, degrade to all top-level blocks — a foreign document
 * has no sections, and paging block by block still works.
 */
const pagesOfModel = (model: ModelResponse): readonly string[] => {
  const children = model.model.children ?? [];
  const hasSection = children.some((node) => node.tag === "section");
  if (!hasSection) return blocksOfModel(model);
  return children.flatMap((node) =>
    node.id !== undefined && (node.tag === "h1" || node.tag === "section") ? [node.id] : [],
  );
};

/** Only one refresh runs at a time; later ones queue up (patches to the same document emit several events in a row). */
const createPump = (): ((task: () => Promise<void>) => void) => {
  let tail: Promise<void> = Promise.resolve();
  return (task) => {
    tail = tail.then(task, task);
  };
};

interface Mounted {
  readonly widgets: readonly Widget[];
  /** The present widget is kept separately: its `before` must intercept `presentAdvanced` before dispatch (revealing a step must not turn the page). */
  readonly present: PresentWidget;
}

const mountAll = (
  deps: BootDeps,
  forward: (intent: ReaderIntent) => void,
  extras: readonly Widget[] = [],
): Mounted => {
  const state = deps.store.get();
  const present = mountPresent({
    host: deps.host,
    parent: ROOT,
    shell: deps.present ?? {},
    onIntent: forward,
  });
  return {
    widgets: [
      mountLibrary(deps.host, ROOT, state, forward),
      mountCanvas({
        host: deps.host,
        parent: ROOT,
        state,
        input: { html: deps.documentHtml, themes: deps.themes },
        onIntent: forward,
      }),
      mountSidenotes(deps.host, ROOT),
      mountStatusbar(deps.host, ROOT, forward),
      present,
      ...extras,
    ],
    present,
  };
};

/** The single exit through which a theme choice lands (`@internal` export: tests can `await settleTheme(...)` instead of black-box waiting on the pump). */
export const settleTheme = async (
  deps: Pick<BootDeps, "store" | "style">,
  intent: { readonly theme: string; readonly previous: string },
): Promise<boolean> => {
  const outcome = await deps.style.select(intent.theme, intent.previous);
  const ok = outcome.status !== "failed";
  deps.store.dispatch({ kind: "themeSettled", theme: intent.theme, ok });
  return ok;
};

/** Theme selection goes through IO (`GET /api/theme/<id>`), so it gets its own pump task. */
const themeSwitcher =
  (deps: BootDeps, pump: (task: () => Promise<void>) => void) =>
  (intent: Extract<ReaderIntent, { kind: "themeSelected" }>): void => {
    pump(async () => {
      await settleTheme(deps, { theme: intent.theme, previous: deps.store.get().theme });
    });
  };

const dispatchLoaded = (
  store: Store,
  model: ModelResponse,
  outline: OutlineResponse,
  html: string,
): readonly string[] => {
  const blocks = blocksOfModel(model);
  store.dispatch({
    kind: "blocksLoaded",
    blocks,
    outline: outline.outline.nodes,
    revision: model.revision,
    html,
    pages: pagesOfModel(model),
  });
  return blocks;
};

const reloadOf =
  (deps: BootDeps, store: Store, refresh: () => Promise<void>) => async (): Promise<void> => {
    const [model, outline, html] = await Promise.all([
      deps.fetchModel(),
      deps.fetchOutline(),
      deps.fetchDocument(),
    ]);
    const blocks = dispatchLoaded(store, model, outline, html);
    store.dispatch({
      kind: "documentChanged",
      revision: model.revision,
      blocks,
      changedNodes: [],
      html,
    });
    await refresh();
  };

const hydrateOf = (deps: BootDeps, store: Store) => async (): Promise<void> => {
  const [model, outline] = await Promise.all([deps.fetchModel(), deps.fetchOutline()]);
  dispatchLoaded(store, model, outline, deps.documentHtml);
};

const keyHandlerOf =
  (store: Store, dispatchIntent: (intent: ReaderIntent) => void) =>
  (raw: KeyLike): void => {
    const intent = intentOf(raw, store.get());
    if (intent === undefined) return;
    // A consumed event must block the default behavior: space/arrows would scroll, F5 would refresh, `/` would trigger quick find.
    raw.preventDefault?.();
    dispatchIntent(intent);
  };

const applyFirstTheme = (deps: BootDeps, pump: (task: () => Promise<void>) => void): void => {
  const first = deps.defaultTheme ?? deps.themes[0];
  if (first === undefined) return;
  pump(async () => {
    await settleTheme(deps, { theme: first, previous: first });
  });
};

const defaultSchedule: Schedule = (ms, run) => {
  const handle = setTimeout(run, ms);
  return () => {
    clearTimeout(handle);
  };
};

const sseHandlersOf = (
  deps: BootDeps,
  store: Store,
  pump: (task: () => Promise<void>) => void,
  hooks: {
    readonly reload: () => Promise<void>;
    readonly flash: { stop?: () => void };
    /** The `doc.meta` exit (the panel only fetches while open); absent = the meta panel is not wired. */
    readonly meta?: MetaPanel;
  },
): SseHandlers => {
  // Coalesce consecutive doc.changed events: reload is a "full refetch", so a queued one that
  // has not run yet is guaranteed to fetch the newest state — an event landing on the queued
  // segment does not stack another pump task; one landing on the running segment queues a new
  // task (its change is newer than the in-flight fetch).
  // Without coalescing, a burst of patches would pile up as multiple full refetches on the pump,
  // and under high load the last refresh would drag past the wait budget.
  let reloadQueued = false;
  return {
    onEvent: (event: SseEvent): void => {
      // `doc.meta` carries only {docId}: refetch only when it names the current doc —
      // events for other docs never touch the panel.
      if (event.type === "doc.meta") {
        if (event.payload["docId"] === store.get().docId) hooks.meta?.refresh();
        return;
      }
      if (event.type !== "doc.changed" && event.type !== "doc.reloaded") return;
      // Reclaim the previous flash timer first: a burst of `doc.changed` must not leave orphan timers behind (this is also what makes `clearTimeout` reachable).
      hooks.flash.stop?.();
      hooks.flash.stop = flashChanged(
        deps.host,
        changedNodesOf(event.payload),
        deps.schedule ?? defaultSchedule,
      );
      if (reloadQueued) return;
      reloadQueued = true;
      pump(async () => {
        reloadQueued = false;
        await hooks.reload();
      });
    },
    onState: (conn: ConnState): void => {
      store.dispatch({ kind: "conn", conn });
    },
  };
};

const bootedOf = (wired: ReturnType<typeof wireNotes> | undefined, stop: () => void): Booted => ({
  ...(wired === undefined
    ? {}
    : {
        selection: (raw: RawSelection): void => {
          wired.selection(raw);
        },
      }),
  destroy: stop,
});

interface FlowScope {
  readonly deps: BootDeps;
  readonly store: Store;
  readonly pump: (task: () => Promise<void>) => void;
  readonly dispatch: (intent: ReaderIntent) => void;
  readonly reload: () => Promise<void>;
  /** Mounted meta panel (absent when `deps.meta` is undefined): `doc.meta` events reach it here. */
  readonly metaPanel?: MetaPanel;
}

const wiredOf = (scope: FlowScope): ReturnType<typeof wireNotes> | undefined => {
  const { deps, store, pump, dispatch, reload } = scope;
  if (deps.notes === undefined) return undefined;
  const wired = wireNotes({ host: deps.host, notes: deps.notes, reload, store, pump, dispatch });
  wired.wireDom();
  return wired;
};

/** First-screen bookkeeping + theme + outline/model hydration + SSE + keyboard: returns the teardown function (`boot` only keeps scheduling and assembly). */
const startFlows = (scope: FlowScope): (() => void) => {
  const { deps, store, pump, dispatch, reload } = scope;
  store.dispatch({
    kind: "blocksLoaded",
    blocks: store.get().blocks,
    outline: store.get().outline,
    html: deps.documentHtml,
  });
  applyFirstTheme(deps, pump);
  pump(hydrateOf(deps, store));
  const flash: { stop?: () => void } = {};
  const sse = deps.openSse(
    sseHandlersOf(deps, store, pump, {
      reload,
      flash,
      ...(scope.metaPanel === undefined ? {} : { meta: scope.metaPanel }),
    }),
  );
  const unbindKeys = deps.keySource(keyHandlerOf(store, dispatch));
  sse.start();
  return () => {
    flash.stop?.();
    unbindKeys();
    sse.close();
    deps.host.destroy();
  };
};

const subscribeOf = (deps: BootDeps, widgets: readonly Widget[]): (() => void) =>
  deps.store.subscribe(
    syncView({
      host: deps.host,
      widgets,
      ...(deps.notes === undefined
        ? {}
        : {
            renderNotes: (state: ReaderState) => {
              renderNotes(deps.host, state);
            },
          }),
    }),
  );

export const boot = (deps: BootDeps): Booted => {
  const { host, store } = deps;
  const pump = createPump();
  const selectTheme = themeSwitcher(deps, pump);
  const wiredRef: { current: ReturnType<typeof wireNotes> | undefined } = { current: undefined };
  const presentRef: { current: PresentWidget | undefined } = { current: undefined };
  function dispatchIntent(intent: ReaderIntent): void {
    // Guards must be evaluated **before** dispatch: whether `w` applies depends on whether the
    // panel is open "right now", and whether `presentAdvanced` should turn the page depends on
    // whether the current page still has unrevealed steps "right now".
    if (wiredRef.current !== undefined && !wiredRef.current.before(intent)) return;
    if (presentRef.current !== undefined && !presentRef.current.before(intent)) return;
    store.dispatch(intent);
    if (intent.kind === "themeSelected") selectTheme(intent);
    // No search dep (test shells / older shells): `/` must not be a dead key — write a visible "unavailable" hint.
    if (intent.kind === "searchOpened" && deps.search === undefined) {
      host.text(`${ROOT} #hr-hint`, COPY.searchUnavailable);
    }
    // Same fallback for the info button: without a meta dep it is not a dead control.
    if (intent.kind === "metaOpened" && deps.meta === undefined) {
      host.text(`${ROOT} #hr-hint`, COPY.metaUnavailable);
    }
    wiredRef.current?.after(intent);
  }
  const reload = reloadOf(deps, store, async () => {
    await wiredRef.current?.load();
  });
  const meta = deps.meta;
  const metaW =
    meta === undefined
      ? undefined
      : mountMeta({
          host,
          parent: ROOT,
          fetch: meta.fetch,
          post: meta.post,
          onIntent: dispatchIntent,
          ...(meta.openExternal === undefined ? {} : { openExternal: meta.openExternal }),
        });
  const scope: FlowScope = {
    deps,
    store,
    pump,
    dispatch: dispatchIntent,
    reload,
    ...(metaW === undefined ? {} : { metaPanel: metaW }),
  };
  const search = deps.search;
  const searchW =
    search === undefined
      ? undefined
      : mountSearch({
          host,
          parent: ROOT,
          fetch: search.fetch,
          openHit: (hit: SearchHit): void => {
            const ann = hit.kind === "annotation" ? hit.annotationId : undefined;
            // Same-doc annotation → scroll the anchored block into view and flag it
            // (`focusAnnotationCard` renders synchronously — no pump needed); cross-doc →
            // navigate (annotationId rides along in the stash); a same-doc doc hit has no new page to open.
            if (ann !== undefined && hit.path === store.get().docId) {
              focusAnnotationCard({ host, store, dispatch: dispatchIntent }, ann);
              return;
            }
            if (ann !== undefined || hit.path !== store.get().docId) {
              search.navigate(hit.path, ann);
            }
          },
          onIntent: dispatchIntent,
          schedule: deps.schedule ?? defaultSchedule,
        });
  const panelWidgets = [searchW, metaW].flatMap((w) => (w === undefined ? [] : [w]));
  const mounted = mountAll(deps, dispatchIntent, panelWidgets);
  presentRef.current = mounted.present;
  const wired = wiredOf(scope);
  wiredRef.current = wired;
  host.attr(`${ROOT} #hr-search`, "title", COPY.searchBox);
  if (host.has !== undefined) {
    reportMissingAnchors(host, deps.logger ?? (() => undefined), missingAnchorsOf(host));
  }
  const unsubscribe = subscribeOf(deps, mounted.widgets);
  if (wired !== undefined) {
    pump(async () => {
      await wired.load();
      // Arrived via a cross-doc annotation hit: once notes render, scroll the anchored block into view (`focusAnnotationCard` has its own card-lookup guard).
      if (deps.focusAnnotation !== undefined) {
        focusAnnotationCard({ host, store, dispatch: dispatchIntent }, deps.focusAnnotation);
      }
    });
  }
  const stopFlows = startFlows(scope);
  return bootedOf(wired, () => {
    unsubscribe();
    stopFlows();
  });
};

const foreignSseOf = (
  store: Store,
  foreign: ForeignHandle,
  resync: () => void,
  onMeta?: () => void,
): SseHandlers => ({
  onEvent: (event: SseEvent): void => {
    // A global permission-mode change affects every open foreign document: pull info again and let syncInfo decide whether the iframe must reload.
    if (event.type === "permissions.changed") {
      resync();
      return;
    }
    // Annotation writes (incl. this client's own saves) broadcast doc.annotations: drop other docs' events.
    if (event.type === "doc.annotations") {
      if (event.payload["docId"] === store.get().docId) foreign.annotationsChanged();
      return;
    }
    // Same docId gate as annotations: a `doc.meta` event for another doc is not ours.
    if (event.type === "doc.meta") {
      if (event.payload["docId"] === store.get().docId) onMeta?.();
      return;
    }
    if (event.type !== "doc.changed" && event.type !== "doc.reloaded") return;
    const revision = event.payload["revision"];
    foreign.refresh(typeof revision === "string" ? revision : undefined);
    // After a write/sha change the server's permissions/cls may have changed too: pull info back
    // asynchronously to reconcile, not just swap src.
    resync();
  },
  onState: (conn: ConnState): void => {
    store.dispatch({ kind: "conn", conn });
  },
});

/**
 * Push the foreign shell's navigation-gate state to the desktop shell: delivered via an
 * `hr-desktop.local/doc-state` bridge navigation (the shell intercepts it in on_navigation and
 * never actually navigates). The bridge token exists only in the `__HR_DESKTOP_CTX__` the desktop
 * shell injects; in a browser it is absent and the whole call exits early.
 */
const reportDocGate = (gate: DocGate): void => {
  // Outside a browser (unit tests) there is no window: the desktop context must be absent — same early exit as a missing token.
  if (typeof window === "undefined") return;
  const token = (window as { __HR_DESKTOP_CTX__?: { bridgeToken?: string } }).__HR_DESKTOP_CTX__
    ?.bridgeToken;
  if (typeof token !== "string" || token === "") return;
  const query = `doc=${encodeURIComponent(gate.docId)}&foreign=${gate.foreign ? "1" : "0"}&net=${
    gate.network ? "1" : "0"
  }&t=${encodeURIComponent(token)}`;
  window.location.assign(`http://hr-desktop.local/doc-state?${query}`);
};

/**
 * Foreign/not-normalized path: iframe + banner + theme dropdown + statusbar are the entire UI —
 * model-based features (editing, annotations, outline, present, shortcuts) are simply not wired,
 * rather than "wired and then disabled". `doc.changed` reloads the iframe and re-fetches info.
 */
const bootForeign = (
  deps: ClassifiedBootDeps,
  cls: ForeignInput["cls"],
  info: DocInfo,
  themes: { readonly themes: readonly string[]; readonly default: string },
): Booted => {
  const { host, store } = deps;
  const pump = createPump();
  let inner: Booted | undefined;
  let stopped = false;

  const foreign = mountForeign({
    host,
    parent: ROOT,
    docId: store.get().docId,
    info: {
      cls,
      scripts: info.scripts === true,
      ...(info.permissions === undefined ? {} : { permissions: info.permissions }),
      ...(info.frameUrl === undefined ? {} : { frameUrl: info.frameUrl }),
    },
    setPermissions: deps.postPermissions,
    normalize: async () => {
      await deps.postNormalize();
      await reboot();
    },
    theme:
      themes.themes.length === 0
        ? undefined
        : {
            themes: themes.themes,
            current: themes.default,
            apply: async (id) => {
              await deps.postStyle(id);
            },
          },
    reportGate: reportDocGate,
    annotate: deps.annotate,
    schedule: deps.schedule,
  });
  // The foreign shell also wires the keyboard and the immersive toggle: block-navigation intents
  // like j/k harmlessly no-op on empty blocks; only immersive and conn state have an outlet.
  const dispatchIntent = (intent: ReaderIntent): void => {
    store.dispatch(intent);
    // Same fallback as managed: without a search dep, `/` writes a visible hint rather than being a dead key.
    if (intent.kind === "searchOpened" && deps.search === undefined) {
      host.text(`${ROOT} #hr-hint`, COPY.searchUnavailable);
    }
    if (intent.kind === "metaOpened" && deps.meta === undefined) {
      host.text(`${ROOT} #hr-hint`, COPY.metaUnavailable);
    }
  };
  const statusbar = mountStatusbar(host, ROOT, dispatchIntent);
  host.text(`${ROOT} #hr-shortcuts`, COPY.foreignShortcuts);
  // D61: the foreign shell mounts the same search panel — a hit on this doc's annotation enters
  // annotate mode and selects the card; everything else goes through `navigate`.
  const search = deps.search;
  const searchW =
    search === undefined
      ? undefined
      : mountSearch({
          host,
          parent: ROOT,
          fetch: search.fetch,
          openHit: (hit: SearchHit): void => {
            const ann = hit.kind === "annotation" ? hit.annotationId : undefined;
            if (ann !== undefined && hit.path === store.get().docId) {
              foreign.focusAnnotation(ann);
              return;
            }
            if (ann !== undefined || hit.path !== store.get().docId) {
              search.navigate(hit.path, ann);
            }
          },
          onIntent: dispatchIntent,
          schedule: deps.schedule ?? defaultSchedule,
        });
  // The foreign shell mounts the same meta panel: meta IO rides the same routes as managed.
  const meta = deps.meta;
  const metaW =
    meta === undefined
      ? undefined
      : mountMeta({
          host,
          parent: ROOT,
          fetch: meta.fetch,
          post: meta.post,
          onIntent: dispatchIntent,
          ...(meta.openExternal === undefined ? {} : { openExternal: meta.openExternal }),
        });
  const widgets: readonly Widget[] = [statusbar, searchW, metaW].flatMap((w) =>
    w === undefined ? [] : [w],
  );
  const unbindKeys = deps.keySource(keyHandlerOf(store, dispatchIntent));
  const unsubscribe = deps.store.subscribe(syncView({ host, widgets }));
  // Arrived via a cross-doc annotation hit: enter annotate mode and select the card on the next list render (the `pendingSelect` queue lives in annotate).
  if (deps.focusAnnotation !== undefined) foreign.focusAnnotation(deps.focusAnnotation);
  const sse = deps.openSse(
    foreignSseOf(
      store,
      foreign,
      () => {
        pump(async () => {
          const next = await deps.fetchInfo();
          if (stopped) return;
          // A doc reclassified as managed re-boots through the full shell — the same path as normalize.
          if (next.cls === "managed") {
            await reboot();
            return;
          }
          foreign.syncInfo({
            cls: next.cls,
            scripts: next.scripts === true,
            ...(next.permissions === undefined ? {} : { permissions: next.permissions }),
            ...(next.frameUrl === undefined ? {} : { frameUrl: next.frameUrl }),
          });
        });
      },
      metaW?.refresh,
    ),
  );
  sse.start();

  // Re-run the full classification instead of assembling managed in place: after normalize or a
  // cls change, info/themes/body must all be re-fetched.
  // Runs at most once: after destroy sets `stopped`, a later run exits early; after success,
  // destroy is delegated to `inner`.
  async function reboot(): Promise<void> {
    const next = await bootDocument(deps);
    if (stopped) {
      next.destroy();
      return;
    }
    teardown();
    inner = next;
  }

  // The click callback can only fire after assembly completes; the hoisted function declaration lets normalize/reboot forward-reference it.
  function teardown(): void {
    sse.close();
    unbindKeys();
    unsubscribe();
    foreign.destroy();
  }

  return {
    destroy: () => {
      if (stopped) return;
      stopped = true;
      if (inner === undefined) {
        teardown();
        return;
      }
      inner.destroy();
    },
  };
};

/** Startup classification: `info` first — managed goes through `boot` as-is; normalizable/foreign take the iframe shell. */
export const bootDocument = async (deps: ClassifiedBootDeps): Promise<Booted> => {
  const info = await deps.fetchInfo();
  if (info.cls === "managed") {
    const page = await deps.fetchPage();
    return boot({ ...deps, ...page });
  }
  const themes = await deps.fetchThemes();
  return bootForeign(deps, info.cls, info, themes);
};
