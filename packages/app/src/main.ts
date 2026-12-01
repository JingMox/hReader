// This layer owns: the single browser entry — it pushes the real `document`/`fetch`/
// `EventSource`/`window` into the pure layers.
// (`wiring.ts`'s `keySourceOf` also holds a minimal `window` declaration so the keyboard event
// source lives in one place.)

import {
  boot,
  bootDocument,
  type Booted,
  type DocInfo,
  type ModelResponse,
  type OutlineResponse,
} from "./boot.ts";
import type { AppIo } from "./io.ts";
export type { AppIo, RevisionResponse } from "./io.ts";
import { createDomHost, type DocumentLike, type Host } from "./dom.ts";
import { isAnnotationList, isDiffResponse, isDocMetaReply, isSearchReply } from "./guard.ts";
import { rawSelectionOf, type BlockElementLike } from "./widgets/selection.ts";
import { textOfBlocks } from "./widgets/blocks-text.ts";
import { createSse, type SseHandlers, type SourceLike } from "./sse.ts";
import { measureSelection } from "./measure.ts";
import { errorLogger } from "./log.ts";
import { initialState } from "./state.ts";
import { keySourceOf } from "./wiring.ts";
export {
  annotationIntentOf,
  renderAnnotations,
  renderDiff,
  revertOf,
  submitAnnotationOf,
} from "./wiring.ts";
import { createStore, type Store } from "./store.ts";
import { createStyleSwitch } from "./style-switch.ts";
import type { PresentShell } from "./widgets/present.ts";
import type { AnnotateEnv } from "./widgets/annotate.ts";
import { sidecarListOf, type WireAnchor } from "./annotate-proto.ts";
import type { DocPermissions, PermissionMode, PermissionSource } from "./widgets/foreign.ts";

/** Minimal declaration of browser globals (this repo's tsconfig has no DOM lib): only the members we actually use. */
declare const document: DocumentLike;
declare const window: {
  readonly location: {
    readonly href: string;
    readonly hash?: string;
    readonly pathname?: string;
    readonly search?: string;
    /** Doc navigation for a search hit (`/?doc=` or the desktop `/open` bridge); test shells may omit it. */
    readonly assign?: (url: string) => void;
  };
  /** Bridge context injected by the desktop shell: a `bridgeToken` proves we run inside it. */
  readonly __HR_DESKTOP_CTX__?: { readonly bridgeToken?: string };
  /** Stash for a cross-doc annotation hit (same-origin sessionStorage survives the page load); may be absent in private mode. */
  readonly sessionStorage?: {
    readonly getItem: (key: string) => string | null;
    readonly setItem: (key: string, value: string) => void;
    readonly removeItem: (key: string) => void;
  };
  /** `replaceState` writes the hash without piling up history entries; absent means the environment does not support it (hash degrades to read-only). */
  readonly history?: {
    readonly replaceState: (data: unknown, unused: string, url: string) => void;
  };
  /** Text selection: only reads `anchorNode/anchorOffset/focusNode/focusOffset`. */
  readonly getSelection?: () => {
    readonly anchorNode: {
      readonly parentElement: { readonly closest: BlockElementLike["closest"] } | null;
    } | null;
    readonly anchorOffset: number;
    readonly focusNode: {
      readonly parentElement?: { readonly closest: BlockElementLike["closest"] } | null;
    } | null;
    readonly focusOffset: number;
    /** When a Range exists it is used to measure in-block character offsets; otherwise fall back to anchor/focus offsets. */
    readonly rangeCount?: number;
    readonly getRangeAt?: (index: number) => {
      readonly startContainer: unknown;
      readonly startOffset: number;
      readonly endContainer: unknown;
      readonly endOffset: number;
    };
  } | null;
  readonly innerWidth: number;
  readonly innerHeight: number;
  /** `never` params let every event listener signature assign in (message/mouseup/pagehide/keydown each carry their own event face). */
  readonly addEventListener: (type: string, listener: (event: never) => void) => void;
  readonly removeEventListener: (type: string, listener: (event: never) => void) => void;
};
declare const EventSource: new (
  url: string,
  init?: { withCredentials?: boolean },
) => BrowserEventSource;

interface BrowserEventSource {
  readonly addEventListener: (
    type: string,
    listener: (event: { readonly data: string; readonly lastEventId: string }) => void,
  ) => void;
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  readonly close: () => void;
}

/** Theme list (`GET /api/theme`): the server is the sole source — the client does not hardcode names. */
export interface ThemeList {
  readonly themes: readonly string[];
  readonly default: string;
}

export interface MainOptions {
  readonly host?: Host;
  /** Read surface for the doc id: `document.body[data-doc-id]` and `location.href` are both injectable. */
  readonly docIdSource?: { readonly attr: string | null; readonly href: string };
  readonly io?: AppIo;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/** `EventSource` → `SourceLike`: the adaptation point is concentrated here; every other module only knows `SourceLike`. */
const sourceOf = (url: string): SourceLike => {
  const source = new EventSource(url, { withCredentials: true });
  return {
    addEventListener: (type, listener) => {
      source.addEventListener(type, (event) => {
        listener({ data: event.data, lastEventId: event.lastEventId });
      });
    },
    setOpen: (listener) => {
      source.onopen = () => {
        listener();
      };
    },
    setError: (listener) => {
      source.onerror = () => {
        listener();
      };
    },
    close: () => {
      source.close();
    },
  };
};

const openSse = (handlers: SseHandlers) =>
  createSse(
    "/api/events",
    {
      open: sourceOf,
      schedule: (ms, run) => {
        const handle = setTimeout(run, ms);
        return () => {
          clearTimeout(handle);
        };
      },
      random: () => Math.random(),
    },
    handlers,
  );

/** Shape guard for the theme list (`@internal`: unit-testable). */
export const isThemeList = (value: unknown): value is ThemeList => {
  if (!isRecord(value)) return false;
  const themes = value["themes"];
  const fallback = value["default"];
  return (
    Array.isArray(themes) &&
    themes.every((item) => typeof item === "string") &&
    typeof fallback === "string"
  );
};

/** The failure point fed into `io.json`: throws when the shape does not match (`@internal`; tests may call it directly). */
export const assertThemeList = (value: unknown, path = "/api/theme"): value is ThemeList => {
  if (!isThemeList(value)) throw new Error(`${path} → 响应形状不符`);
  return true;
};

export const isModelResponse = (value: unknown): value is ModelResponse =>
  isRecord(value) && typeof value["revision"] === "string" && isRecord(value["model"]);

export const isOutlineResponse = (value: unknown): value is OutlineResponse =>
  isRecord(value) && isRecord(value["outline"]) && Array.isArray(value["outline"]["nodes"]);

const isDocClass = (value: unknown): value is DocInfo["cls"] =>
  value === "managed" || value === "normalizable" || value === "foreign";

const isPermissionMode = (value: unknown): value is PermissionMode =>
  value === "allow" || value === "deny" || value === "per-doc";

const isPermissionSource = (value: unknown): value is PermissionSource =>
  value === "doc" || value === "global";

/** The effective view nested inside `info.permissions` / `POST /permissions` replies: when the shape is wrong, better to fail boot than guess. */
export const isDocPermissions = (value: unknown): value is DocPermissions =>
  isRecord(value) &&
  typeof value["scripts"] === "boolean" &&
  typeof value["network"] === "boolean" &&
  isPermissionSource(value["scriptsSource"]) &&
  isPermissionSource(value["networkSource"]) &&
  isRecord(value["modes"]) &&
  isPermissionMode(value["modes"]["scripts"]) &&
  isPermissionMode(value["modes"]["network"]);

const isPermissionsReply = (value: unknown): value is { readonly permissions: DocPermissions } =>
  isRecord(value) && isDocPermissions(value["permissions"]);

/** `GET /api/doc/<id>/info`: the sole basis for startup classification; when `permissions` is present its shape must be complete.
 *  `frameUrl` also rejects whitespace-only strings: `srcOf` writes it verbatim into the iframe `src`, and an
 *  empty/blank `src` resolves to the embedding reader page itself (a self-embed). */
export const isDocInfo = (value: unknown): value is DocInfo =>
  isRecord(value) &&
  typeof value["revision"] === "string" &&
  isDocClass(value["cls"]) &&
  (value["frameUrl"] === undefined ||
    (typeof value["frameUrl"] === "string" && value["frameUrl"].trim() !== "")) &&
  (value["permissions"] === undefined || isDocPermissions(value["permissions"]));

const isNormalizeResponse = (
  value: unknown,
): value is { readonly revision: string; readonly cls: DocInfo["cls"] } =>
  isRecord(value) && typeof value["revision"] === "string" && isDocClass(value["cls"]);

/** `POST /api/doc/<id>/annotate` → `{frameUrl}`: accepts only the `/f/` entry (the server's only exit), length-capped. */
const isAnnotateReply = (value: unknown): value is { readonly frameUrl: string } =>
  isRecord(value) &&
  typeof value["frameUrl"] === "string" &&
  value["frameUrl"].startsWith("/f/") &&
  value["frameUrl"].length <= 4096;

/** Write replies are used as a success signal only (the list is always re-fetched): any record qualifies. */
const isAnyRecord = (value: unknown): value is Readonly<Record<string, unknown>> => isRecord(value);

const isStyleResponse = (
  value: unknown,
): value is { readonly changed: boolean; readonly revision: string } =>
  isRecord(value) && typeof value["revision"] === "string" && typeof value["changed"] === "boolean";

/** The default `AppIo`: real `fetch` (`@internal`: tests may replace it without starting a server). */
export const createHttpIo = (): AppIo => ({
  text: async (path) => {
    const response = await fetch(path, { credentials: "same-origin" });
    if (!response.ok) throw new Error(`${path} → ${String(response.status)}`);
    return await response.text();
  },
  post: async (path, body, guard) => {
    const response = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-hr-csrf": "1",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${path} → ${String(response.status)}`);
    const parsed: unknown = await response.json();
    if (!guard(parsed)) throw new Error(`${path} → 响应形状不符`);
    return parsed;
  },
  json: async (path, guard) => {
    const response = await fetch(path, {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new Error(`${path} → ${String(response.status)}`);
    const body: unknown = await response.json();
    if (!guard(body)) throw new Error(`${path} → 响应形状不符`);
    return body;
  },
});

/** Assembles `boot`'s deps; all IO goes through injection (`@internal`: tests drive every branch with a fake io). */
export interface BootInput {
  readonly docId: string;
  readonly themes: ThemeList;
  readonly documentHtml: string;
  readonly io: AppIo;
  readonly host: Host;
  /** Browser environment for present mode; defaults to the real `document`/`window` (`@internal`: tests inject a stand-in). */
  readonly present?: PresentShell;
}

/** If any piece of the Fullscreen API is absent the whole thing degrades (the CSS fallback that fills the viewport in present mode is always there). */
const fullscreenOf = (): PresentShell["fullscreen"] => {
  if (
    document.documentElement?.requestFullscreen === undefined ||
    document.exitFullscreen === undefined
  ) {
    return undefined;
  }
  return {
    // Entering fullscreen can be rejected by the browser (no user gesture/permission); rejection
    // is a normal path, so it is swallowed — the layout fallback lives in CSS.
    enter: () => {
      void document.documentElement?.requestFullscreen?.().catch(() => undefined);
    },
    exit: () => {
      void document.exitFullscreen?.().catch(() => undefined);
    },
  };
};

const hashOfWindow = (): PresentShell["hash"] => ({
  read: () => (window.location.hash ?? "").replace(/^#/, ""),
  write: (hash) => {
    const base = `${window.location.pathname ?? ""}${window.location.search ?? ""}`;
    window.history?.replaceState(null, "", hash === "" ? base : `${base}#${hash}`);
  },
});

/** Environment surface for present mode: the three fullscreen pieces + hash read/write (`@internal`: tests may replace the globals and then call). */
export const presentShellOf = (): PresentShell => ({
  fullscreen: fullscreenOf(),
  isFullscreen: () =>
    document.fullscreenElement !== undefined && document.fullscreenElement !== null,
  onFullscreenChange: (handler) => {
    document.addEventListener?.("fullscreenchange", handler);
    return () => {
      document.removeEventListener?.("fullscreenchange", handler);
    };
  },
  hash: hashOfWindow(),
});

/** A block's plain text (the `c` key's whole-block anchor, diff's "after"); tags are stripped exactly once, here. */
const bindOf =
  (io: AppIo) =>
  <T>(path: string, guard: (value: unknown) => value is T): (() => Promise<T>) =>
  async () =>
    await io.json(path, guard);

/** Cross-page stash key for an annotation hit: `{doc, ann}` is written before navigation, read and cleared at the next boot. */
const SEARCH_FOCUS_KEY = "hr-search-focus";

const stashSearchFocus = (doc: string, ann: string): void => {
  try {
    window.sessionStorage?.setItem(SEARCH_FOCUS_KEY, JSON.stringify({ doc, ann }));
  } catch {
    // When storage is unavailable, degrade to "open the doc only" (the focus is lost, navigation is not).
  }
};

/** Take and consume the stash: always removed first (a stale stash must not survive into a later navigation); `ann` is returned only when `doc` matches. */
const takeSearchFocus = (docId: string): string | undefined => {
  try {
    const raw = window.sessionStorage?.getItem(SEARCH_FOCUS_KEY);
    if (raw === undefined || raw === null) return undefined;
    window.sessionStorage?.removeItem(SEARCH_FOCUS_KEY);
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) && parsed["doc"] === docId && typeof parsed["ann"] === "string"
      ? parsed["ann"]
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Doc navigation for a search hit: inside the desktop shell we go through the
 * `hr-desktop.local/open` bridge (the shell turns it into a controlled open in
 * on_navigation); in a plain browser it's `/?doc=`. `annotationId` only goes into
 * sessionStorage — never the URL: the `/open` bridge forwards just `doc`, extra
 * params/hashes would be lost.
 */
const navigateToDoc = (path: string, annotationId?: string): void => {
  if (annotationId !== undefined) stashSearchFocus(path, annotationId);
  const token = window.__HR_DESKTOP_CTX__?.bridgeToken;
  const doc = encodeURIComponent(path);
  if (typeof token === "string" && token !== "") {
    window.location.assign?.(
      `http://hr-desktop.local/open?doc=${doc}&t=${encodeURIComponent(token)}`,
    );
    return;
  }
  window.location.assign?.(`/?doc=${doc}`);
};

/**
 * Desktop-shell external opener: inside the shell a `target=_blank` click has no
 * new-window path, so it goes through the `hr-desktop.local/open-external` bridge —
 * the shell hands the URL to the system browser. In a plain browser the dep is
 * absent and the link's `_blank` default carries the click.
 */
const openExternalOf = (): ((url: string) => void) | undefined => {
  // "Inside the desktop shell" is decided by the ctx's existence, never the
  // token's value: init_script injects `bridgeToken:""` at document start and
  // the real token lands only later via the PageLoadEvent::Finished eval —
  // a boot-time read would see "" forever and leave the link dead. The click
  // reads the token lazily; an empty token then simply does nothing (the
  // widget already preventDefaulted — the webview must never navigate itself).
  if (window.__HR_DESKTOP_CTX__ === undefined) return undefined;
  return (url) => {
    const token = window.__HR_DESKTOP_CTX__?.bridgeToken;
    if (typeof token !== "string" || token === "") return;
    window.location.assign?.(
      `http://hr-desktop.local/open-external?url=${encodeURIComponent(url)}&t=${encodeURIComponent(token)}`,
    );
  };
};

/** Dependency assembly shared by both boot paths (the store is supplied by the caller: managed and iframe have different initial themes). */
const depsCoreOf = (core: {
  readonly docId: string;
  readonly io: AppIo;
  readonly host: Host;
  readonly present: PresentShell;
  readonly store: Store;
}) => {
  const { docId, io, host, present, store } = core;
  const encoded = encodeURIComponent(docId);
  const bind = bindOf(io);
  const openExternal = openExternalOf();
  return {
    /** D61 search panel: `q` is passed through verbatim (the server bounds by code points); limit is fixed at the default 20. */
    search: {
      fetch: async (query: string) =>
        await io.json(`/api/search?q=${encodeURIComponent(query)}&limit=20`, isSearchReply),
      navigate: navigateToDoc,
    },
    // The meta panel rides the same GET/POST channel as every other write: cookie
    // auth + `x-hr-csrf: 1`, docId only ever via `encodeURIComponent` in the path.
    meta: {
      fetch: bind(`/api/doc/${encoded}/meta`, isDocMetaReply),
      post: async (body: Readonly<Record<string, unknown>>) =>
        await postJson(io, `/api/doc/${encoded}/meta`, body, isDocMetaReply),
      ...(openExternal === undefined ? {} : { openExternal }),
    },
    focusAnnotation: takeSearchFocus(docId),
    host,
    store,
    openSse,
    style: createStyleSwitch({
      loadCss: (id) => io.text(`/api/theme/${encodeURIComponent(id)}`),
      applyCss: (css) => {
        host.text("#hr-theme", css);
      },
    }),
    fetchDocument: async () => await io.text(`/s/${encoded}`),
    fetchModel: bind(`/api/doc/${encoded}/model`, isModelResponse),
    fetchOutline: bind(`/api/doc/${encoded}/outline`, isOutlineResponse),
    keySource: keySourceOf,
    present,
    logger: errorLogger,
    notes: {
      io,
      fetchAnnotations: async () =>
        await io.json(`/api/doc/${encoded}/annotations`, isAnnotationList),
      // The diff is computed by the server (reusing core's `diffText`); the browser only renders chunks.
      fetchDiff: async (annotationId: string) =>
        await io.json(
          `/api/doc/${encoded}/notes/${encodeURIComponent(annotationId)}/diff`,
          isDiffResponse,
        ),
      textOf: textOfBlocks(host, () => store.get().documentHtml),
    },
  };
};

export const bootWith = (input: BootInput): ReturnType<typeof boot> => {
  const { docId, themes, documentHtml, io, host, present = presentShellOf() } = input;
  const store = createStore(initialState(docId, themes.default));
  return boot({
    ...depsCoreOf({ docId, io, host, present, store }),
    documentHtml,
    themes: themes.themes,
    defaultTheme: themes.default,
  });
};

export interface BootDocumentInput {
  readonly docId: string;
  readonly io: AppIo;
  readonly host: Host;
  readonly present?: PresentShell;
}

/** The single wrapping point for write commands: trust/normalize and annotations share the same cookie+csrf channel (absent `io.post` fails loudly). */
const postJson = async <T>(
  io: AppIo,
  path: string,
  body: Readonly<Record<string, unknown>>,
  guard: (value: unknown) => value is T,
): Promise<T> => {
  if (io.post === undefined) throw new Error("当前 IO 未实现写请求（POST）");
  return await io.post(path, body, guard);
};

/**
 * The real entry: `/info` classifies first — managed goes through `boot`; normalizable/foreign
 * take the iframe shell. After a successful normalize, `bootDocument` recursively re-enters the
 * managed path; only then are themes and the body fetched.
 */
export const bootDocumentWith = async (input: BootDocumentInput): Promise<Booted> => {
  const { docId, io, host, present = presentShellOf() } = input;
  const encoded = encodeURIComponent(docId);
  const bind = bindOf(io);
  // The iframe path has no theme selector: the theme name starts empty; on managed (including the
  // post-normalize re-entry) fetchPage lands it in the store.
  const store = createStore(initialState(docId, ""));
  return await bootDocument({
    ...depsCoreOf({ docId, io, host, present, store }),
    fetchInfo: bind(`/api/doc/${encoded}/info`, isDocInfo),
    fetchPage: async () => {
      const [themes, documentHtml] = await Promise.all([
        io.json("/api/theme", assertThemeList),
        io.text(`/s/${encoded}`),
      ]);
      return { themes: themes.themes, defaultTheme: themes.default, documentHtml };
    },
    postPermissions: async (patch) => {
      const body: Record<string, unknown> = {};
      if (patch.scripts !== undefined) body["scripts"] = patch.scripts;
      if (patch.network !== undefined) body["network"] = patch.network;
      return (await postJson(io, `/api/doc/${encoded}/permissions`, body, isPermissionsReply))
        .permissions;
    },
    postNormalize: async () => {
      await postJson(io, `/api/doc/${encoded}/normalize`, {}, isNormalizeResponse);
    },
    fetchThemes: bind(`/api/theme`, assertThemeList),
    postStyle: async (visualId) => {
      await postJson(io, `/api/style`, { docId, visualId }, isStyleResponse);
    },
    annotate: {
      io: {
        mint: async () =>
          (await postJson(io, `/api/doc/${encoded}/annotate`, {}, isAnnotateReply)).frameUrl,
        list: async () => sidecarListOf(await io.json(`/api/doc/${encoded}/sidecar`, isAnyRecord)),
        add: async (body: { anchor: WireAnchor; selector?: string; note: string }) => {
          await postJson(
            io,
            `/api/doc/${encoded}/sidecar`,
            body as Readonly<Record<string, unknown>>,
            isAnyRecord,
          );
        },
      },
      env: annotateEnvOf(),
      panel: {
        io: {
          resolve: async (id) => {
            await postJson(
              io,
              `/api/doc/${encoded}/sidecar/${encodeURIComponent(id)}/resolve`,
              {},
              isAnyRecord,
            );
          },
          reopen: async (id) => {
            await postJson(
              io,
              `/api/doc/${encoded}/sidecar/${encodeURIComponent(id)}/reopen`,
              {},
              isAnyRecord,
            );
          },
          reply: async (id, note) => {
            await postJson(
              io,
              `/api/doc/${encoded}/sidecar/${encodeURIComponent(id)}/reply`,
              { note },
              isAnyRecord,
            );
          },
          remove: async (id) => {
            await postJson(
              io,
              `/api/doc/${encoded}/sidecar/${encodeURIComponent(id)}/delete`,
              {},
              isAnyRecord,
            );
          },
        },
      },
    },
  });
};

/**
 * Annotate mode's message/geometry env: `contentWindow` and `getBoundingClientRect`
 * never pass through Host (they are not write points) — narrowed structurally exactly once
 * here (`@internal`: tests inject a fake env).
 */
interface FrameElementLike {
  readonly contentWindow?: {
    readonly postMessage: (message: unknown, targetOrigin: string) => void;
  } | null;
  readonly getBoundingClientRect?: () => {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

const annotateEnvOf = (): AnnotateEnv => {
  const frameEl = (): FrameElementLike | undefined =>
    (document.querySelector("#hr-foreign-frame") as FrameElementLike | null) ?? undefined;
  return {
    onMessage: (handler) => {
      const listener = (event: {
        readonly source?: unknown;
        readonly origin?: string;
        readonly data?: unknown;
      }): void => {
        handler({
          source: event.source,
          origin: typeof event.origin === "string" ? event.origin : "",
          data: event.data,
        });
      };
      window.addEventListener("message", listener);
      return () => {
        window.removeEventListener("message", listener);
      };
    },
    frameWindow: () => frameEl()?.contentWindow ?? null,
    postToFrame: (message) => {
      frameEl()?.contentWindow?.postMessage(message, "*");
    },
    frameRect: () => {
      const rect = frameEl()?.getBoundingClientRect?.();
      return rect === undefined
        ? undefined
        : { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    },
    viewport: () => ({ width: window.innerWidth, height: window.innerHeight }),
  };
};

/** Top-level fallback: any failure writes a readable line into the middle column instead of a blank screen (`@internal` for unit tests). */
export const reportFailure = (host: Host, error: unknown): void => {
  const message = error instanceof Error ? error.message : String(error);
  host.text("#hr-doc", `打开失败：${message}`);
};

/** The default visual surface: the real `document`. When tests inject a fake host, globals are never read. */
const defaultHost = (): Host => createDomHost(document);

export interface DocIdSource {
  readonly attr: string | null;
  readonly href: string;
}

/** Take the docId from the page's injection points: `data-doc-id` first, then `?doc=`. */
export const docIdOf = (source: DocIdSource): string => {
  if (source.attr !== null && source.attr !== "") return source.attr;
  const fromUrl = new URL(source.href).searchParams.get("doc");
  return fromUrl ?? "";
};

export const main = async (options: MainOptions = {}): Promise<void> => {
  const host = options.host ?? defaultHost();
  const io = options.io ?? createHttpIo();
  const source = options.docIdSource ?? {
    attr: document.body.getAttribute("data-doc-id"),
    href: window.location.href,
  };
  const docId = docIdOf(source);
  if (docId === "") {
    host.text("#hr-doc", "没有指定文档：用 /?doc=<docId> 打开");
    return;
  }
  const booted = await bootDocumentWith({ docId, io, host });
  // Text selection → selection descriptor: character offsets are measured with Range, cross-block
  // is decided by the "nearest block ancestor".
  window.addEventListener("mouseup", () => {
    const raw = rawSelectionOf(window.getSelection?.() ?? null, measureSelection());
    if (raw !== undefined) booted.selection?.(raw);
  });
  // Tear down listeners and the connection when the real page unloads (this is what makes `main.ts`'s destroy reachable).
  window.addEventListener("pagehide", () => {
    booted.destroy();
  });
};

// Entry: run as soon as the module is loaded (test stubs are installed before the import —
// same behavior as the previous version).
void main().catch((error: unknown) => {
  // main's failure may itself stem from "no document" (node/test environments importing
  // dynamically) — then even the surface for reporting does not exist, and building a host
  // would just throw another unhandled rejection from inside the catch.
  if (typeof document === "undefined") return;
  reportFailure(defaultHost(), error);
});
