// This layer: runtime state (current document / dispatch to handlers / SSE broadcast); doesn't listen on ports, doesn't write daemon.json.

import type { IncomingMessage } from "node:http";
import { basename, dirname, join, relative, sep } from "node:path";

import { parseHtml } from "../html/parse";
import { decodeUtf8 } from "../io/bytes";
import { META_STORE_FILE } from "../io/doc-meta-store";
import { isInside, resolveTarget, type ResolvedTarget } from "../io/paths";
import type { PatchDeps } from "../io/ports";
import { loadDocument } from "../model/load";
import type { DocumentLoad } from "../model/load";
import type { StyleDeps } from "../style";
import { createAnnotateTokenBook } from "./annotate";
import { createCapabilityBook } from "./capability";
import { createStoreWatch, type StoreWatch } from "./store-watch";
import type { Reply, ThumbRender } from "./contracts";
import { diffNodes } from "./diff-nodes";
import { annotationDiffReply, annotationsReply } from "./annotation-replies";
import { docMetaReply } from "./meta-replies";
import { docAssetReply } from "./doc-assets";
import {
  docInfoReply,
  documentRedirectOf,
  globalModesReply,
  globalModesSetReply,
  LOCK_WAIT_MS,
  modelReply,
  outlineReply,
  type HandlerContext,
  type Written,
} from "./handlers";
import { dispatchWrite } from "./write-replies";
import { searchReply } from "./search-reply";
import { sidecarListReply } from "./sidecar-replies";
import { bodyRecordOf, headerOf, jsonOf } from "./http-io";
import type { Hub } from "./hub";
import { revisionOf } from "./revision";
import { paramOf, type Route } from "./routes";
import { assetReply, indexReply, themesReply, themeReply } from "./static";
import { createWatcher, isLibraryPath, type WatchFn, type Watcher } from "./watcher";
import { thumbReply } from "./thumb";

interface RuntimeDeps {
  readonly patch: PatchDeps;
  readonly style: StyleDeps;
  readonly watch?: WatchFn;
  readonly watchSweepMs?: number;
}

export interface Runtime {
  readonly remember: (docId: string) => Promise<ResolvedTarget>;
  /**
   * `announcedBefore` is the marker dispatch captured when this write began: the
   * last (realPath, revision) pair a doc.changed frame actually announced.
   * The echo dedupe compares it against the live marker to tell "the watcher
   * already broadcast this exact output inside the write window" from silent
   * state.revision moves like remember()'s. Omitted means "nothing was
   * announced when the write started" — publish normally.
   */
  readonly noteWrite: (written: Written, announcedBefore?: unknown) => void;
  readonly dispatch: (
    route: Route,
    params: Readonly<Record<string, string>>,
    req: IncomingMessage,
  ) => Promise<Reply>;
  readonly close: () => void;
}

interface Watched {
  active: ResolvedTarget | undefined;
  /** Cache the whole load result (incl. classification): swap it wholesale on each file change — don't re-walk the derive-throw-swallow path per foreign document. */
  load: DocumentLoad | undefined;
  revision: string | undefined;
  /**
   * The (realPath, revision) pair the last doc.changed frame announced — set
   * only at the two hub.publish("doc.changed") sites, never by remember(),
   * which moves `revision` silently. A fresh object per publish: comparing
   * the marker by identity tells "a frame went out since the snapshot".
   */
  announced: { readonly realPath: string; readonly revision: string } | undefined;
}

const loadOfBytes = (target: ResolvedTarget, bytes: Uint8Array): DocumentLoad =>
  loadDocument(parseHtml(decodeUtf8(bytes, target.realPath)));

const loadOfPath = async (deps: RuntimeDeps, target: ResolvedTarget): Promise<DocumentLoad> =>
  loadOfBytes(target, await deps.patch.fs.readFile(target.realPath));

interface PublishInput {
  readonly hub: Hub;
  readonly state: Watched;
  readonly load: DocumentLoad;
  readonly target: ResolvedTarget;
  readonly bytes: Uint8Array;
}

/** `revision` has exactly one accounting: first 16 of the file bytes' sha256 (same source as REST responses and `patch` receipts).
 *  Diff only when both sides are managed; a foreign document has no model, `changedNodes` stays empty, and the event still fires so the reader refreshes. */
const publishChanged = (input: PublishInput): void => {
  const previous = input.state.load;
  const changedNodes =
    previous !== undefined && previous.ok && input.load.ok
      ? diffNodes(previous.model, input.load.model)
      : [];
  input.state.load = input.load;
  const revision = revisionOf(input.bytes);
  // The sha gate at the call site runs in the same task as this publish, so a repeat frame for
  // identical bytes cannot slip through; "no model difference" ≠ "file unchanged" (attributes, new nodes without ids).
  input.state.revision = revision;
  input.state.announced = { realPath: input.target.realPath, revision };
  input.hub.publish("doc.changed", {
    docId: input.target.relative,
    revision,
    changedNodes,
  });
};

/** One recursive whole-library mount covers all subdirectories (a library is document-scale; internal dirs get pruned wholesale by `ignored`);
 *  the served document additionally gets a file-level watch — the mount blind-window reconcile heartbeat only runs on file-level mounts. */
const watchOf = (
  deps: RuntimeDeps,
  hub: Hub,
  state: Watched,
  workspace: string,
  diagnose: ((message: string) => void) | undefined,
): { readonly watcher: Watcher; readonly stores: StoreWatch } => {
  // Event paths must share realPath's accounting: when the workspace contains symlinks (macOS /var→/private/var,
  // a symlinked home dir), an event path joined on the unresolved prefix never equals active.realPath — the active document's
  // changes would be misreported as library.changed (which the browser ignores), and MCP/CLI writes lose their refresh. The whole-dir watch therefore
  // mounts on the resolved real path; on realpath failure it falls back to the lexical path (keeps old behavior — still better than not reporting).
  let root = workspace;
  const stores = createStoreWatch({ deps: deps.patch, hub, root: () => root });
  const onFileChange = (path: string, probe?: boolean): void => {
    // Store paths first: the meta table and the sidecar dir feed doc.meta /
    // doc.annotations through the store watcher's content diff, never library.changed.
    if (path === join(root, ".hreader", META_STORE_FILE)) {
      void stores.onMetaFile();
      return;
    }
    if (isInside(join(root, ".hreader", "annotations"), path)) {
      void stores.onSidecarFile(path);
      return;
    }
    const active = state.active;
    // Blind-window reconcile only makes sense for the active document: probes for inactive paths mustn't amplify into a library.changed flood
    // (one per heartbeat tick). A never-opened document's first open reads it in full anyway — losing it to the blind window is no pity.
    if (path !== active?.realPath) {
      // The internal accounting only gates "whether to broadcast library.changed": an active document inside node_modules/ or similar
      // internal directories still takes the realPath comparison above for its doc.changed.
      if (probe !== true && isLibraryPath(root, path)) {
        // The payload only carries the workspace-relative path: absolute paths never reach the browser; the separator shares "/" with docId (same accounting as doc.changed).
        hub.publish("library.changed", { path: relative(root, path).split(sep).join("/") });
      }
      return;
    }
    const docPath = relative(root, path).split(sep).join("/");
    // Read bytes and compare sha first: self-write echo/mtime flicker short-circuits on identical bytes, skipping a whole model re-parse;
    // only truly changed bytes go through load+diff+publish. Writes from other processes (MCP/CLI/editors) must pass this gate —
    // the old 200ms echo window would swallow external writes landing inside it (no reader refresh after annotation resolve).
    void deps.patch.fs.readFile(active.realPath).then(
      (bytes) => {
        if (revisionOf(bytes) === state.revision) return;
        try {
          publishChanged({ hub, state, load: loadOfBytes(active, bytes), target: active, bytes });
        } catch {
          hub.publish("doc.error", { path: docPath });
        }
      },
      () => {
        hub.publish("doc.error", { path: docPath });
      },
    );
  };
  const watcher = createWatcher(
    {
      onFileChange,
      fs: deps.patch.fs,
      ...(diagnose === undefined ? {} : { diagnose }),
      ...(deps.watchSweepMs === undefined ? {} : { reconcileSweepMs: deps.watchSweepMs }),
    },
    deps.watch,
  );
  // The workspace mount is unconditional: a store table that never resolves (a hung
  // fs read, a wedged device) must not hold the library watch hostage — doc.changed
  // and library.changed route around the store chain entirely.
  // The meta file-mount still waits on the seed: its reconcile heartbeat diffs
  // against the baseline snapshot, so the baseline must land before the mount
  // attaches — the heartbeat then also covers the mount's own blind window.
  const arm = (dir: string): void => {
    watcher.add(dir, undefined);
    void stores.seed().then(
      () => {
        watcher.add(join(dir, ".hreader"), META_STORE_FILE);
      },
      () => undefined,
    );
  };
  void deps.patch.fs.realpath(workspace).then(
    (real) => {
      root = real;
      arm(real);
    },
    () => {
      arm(workspace);
    },
  );
  return { watcher, stores };
};

/** `/`, `/assets/*`, `/api/theme[/<id>]` don't touch document state — the static layer produces `Reply` directly. */
interface StaticInput {
  readonly context: HandlerContext;
  readonly route: Route;
  readonly params: Readonly<Record<string, string>>;
  readonly docId: string;
  readonly hasDocQuery: boolean;
}

const onlyValueOf = (params: Readonly<Record<string, string>>): string =>
  Object.values(params).join("");

const staticOf = (input: StaticInput): Promise<Reply> => {
  switch (input.route.kind) {
    case "home":
      return indexReply(input.context, input.docId, input.hasDocQuery);
    case "themes":
      return themesReply(input.context);
    case "assets":
      return assetReply(input.context, onlyValueOf(input.params));
    default:
      return themeReply(input.context, onlyValueOf(input.params));
  }
};

type StaticKind = Extract<Route["kind"], "home" | "assets" | "theme" | "themes">;

const isStaticKind = (kind: Route["kind"]): kind is StaticKind =>
  kind === "home" || kind === "assets" || kind === "theme" || kind === "themes";

/** Read-kind routes (document/docInfo/model/outline/annotations/sidecar) share "remember first, then fetch". */
type ReadKind = Extract<
  Route["kind"],
  "document" | "docInfo" | "model" | "outline" | "annotations" | "sidecar" | "docMeta"
>;

const isReadKind = (kind: Route["kind"]): kind is ReadKind =>
  kind === "document" ||
  kind === "docInfo" ||
  kind === "model" ||
  kind === "outline" ||
  kind === "annotations" ||
  kind === "sidecar" ||
  kind === "docMeta";

/** The five sidecar writes: broadcast `doc.annotations` on success (noteWrite stays silent for them). */
const SIDECAR_WRITE_KINDS: ReadonlySet<Route["kind"]> = new Set([
  "sidecarAdd",
  "sidecarResolve",
  "sidecarReopen",
  "sidecarReply",
  "sidecarDelete",
]);

const readReplyOf = async (
  context: HandlerContext,
  kind: ReadKind,
  docId: string,
  remember: Runtime["remember"],
): Promise<Reply> => {
  const target = await remember(docId);
  // `/s/` only serves the entry: the page itself and same-directory resources go to `/f/` (the cap is registered here).
  if (kind === "document") return documentRedirectOf(context, target);
  if (kind === "docInfo") return docInfoReply(context, docId);
  if (kind === "annotations") return annotationsReply(context, docId);
  if (kind === "sidecar") return sidecarListReply(context, docId);
  if (kind === "docMeta") return docMetaReply(context, docId);
  return kind === "model" ? modelReply(context, docId) : outlineReply(context, docId);
};

const dispatchOf =
  (
    context: HandlerContext,
    options: {
      readonly docId: string;
      readonly thumb?: ThumbRender | undefined;
    },
    runtime: {
      readonly remember: Runtime["remember"];
      readonly noteWrite: Runtime["noteWrite"];
      readonly hub: Hub;
      /** The store watcher's snapshots: HTTP write results fold in so watcher echoes dedupe to zero. */
      readonly stores: StoreWatch;
      /** The announce marker at the moment a write enters dispatch: the echo dedupe's window start. */
      readonly announcedNow: () => Watched["announced"];
    },
    bodyMs: number,
  ) =>
  async (
    route: Route,
    params: Readonly<Record<string, string>>,
    req: IncomingMessage,
  ): Promise<Reply> => {
    // The global permission mode has no docId: it doesn't take docIdOf's write queue (it's the setting for "all foreign documents",
    // not for one document); broadcasting takes the separate `permissions.changed` event.
    if (route.kind === "permissionsGet") return globalModesReply(context);
    if (route.kind === "permissionsSet") {
      const body = await bodyRecordOf(req, bodyMs);
      const { reply, modes } = await globalModesSetReply(context, body, LOCK_WAIT_MS);
      runtime.hub.publish("permissions.changed", { modes });
      return reply;
    }
    // `/f/` is unrelated to the docId system: the cap is the sole credential — the directory is looked up in the capability book.
    if (route.kind === "docAsset") {
      // A missing `req.url` can only come from a hand-made request object: same verdict as the static routes, a testable 400.
      if (req.url === undefined) {
        return jsonOf(400, { code: "invalid_request", message: "请求行缺少 URL" });
      }
      // The `annotate` token rides in the query: only the document exception branch consumes it; every other asset path ignores it outright.
      const annotate = new URL(req.url, "http://local").searchParams.get("annotate") ?? undefined;
      return docAssetReply(
        context,
        paramOf(params, "cap", ""),
        paramOf(params, "path", ""),
        annotate,
      );
    }
    if (isStaticKind(route.kind)) {
      // `req.url` always has a value on HTTP/1.1 origin-form requests; missing can only come from a "hand-rolled request object",
      // so here it gets a testable 400 rather than a never-reachable `?? "/"` default.
      if (req.url === undefined) {
        return jsonOf(400, { code: "invalid_request", message: "请求行缺少 URL" });
      }
      const url = new URL(req.url, "http://local");
      const input = { context, route, params, docId: options.docId };
      return staticOf({ ...input, hasDocQuery: url.searchParams.has("doc") });
    }
    if (route.kind === "search") {
      // Same hand-made-request guard as the static routes: real HTTP always carries `req.url`.
      if (req.url === undefined) {
        return jsonOf(400, { code: "invalid_request", message: "请求行缺少 URL" });
      }
      return searchReply(context, new URL(req.url, "http://local"));
    }
    if (route.kind === "annotationDiff") {
      return annotationDiffReply(context, {
        docId: paramOf(params, "docId", options.docId),
        anId: paramOf(params, "anId", ""),
      });
    }
    // Thumbnails are docId-scoped but not a read-kind: `remember` would load the
    // model (foreign docs can't) and seize the watcher for a request that only
    // needs the file's bytes + hash.
    if (route.kind === "thumb") {
      return thumbReply(
        context,
        paramOf(params, "docId", options.docId),
        headerOf(req, "if-none-match"),
        options.thumb,
      );
    }
    if (isReadKind(route.kind)) {
      const docId = paramOf(params, "docId", options.docId);
      return readReplyOf(context, route.kind, docId, runtime.remember);
    }
    const announcedBefore = runtime.announcedNow();
    const written = await dispatchWrite(context, route, params, { req, bodyMs });
    runtime.noteWrite(written, announcedBefore);
    // Fold the committed result into the store snapshots before the watcher can see
    // this write's echo: the reconcile then diffs to zero instead of doubling the frame.
    const fold = runtime.stores.noteWritten(written);
    // A sidecar write never touches document bytes (changed:false → doc.changed stays
    // silent); annotation changes ride their own event — success broadcasts, failure says nothing.
    if (SIDECAR_WRITE_KINDS.has(route.kind)) {
      runtime.hub.publish("doc.annotations", { docId: written.target.relative });
    }
    // Same contract as doc.annotations, plus one more gate: doc.meta fires only when the
    // record actually changed — a no-op write (changed:false) must stay silent. A thrown
    // dispatchWrite (validation, lock, IO) never reaches this line either way. And like
    // noteWrite's announced marker, the publish dedupes on the state actually announced:
    // a store reconcile inside the write window (commit → noteWritten) already put this
    // exact record on the wire — publishing again would double the frame.
    if (route.kind === "docMetaSet" && written.metaChanged === true && !fold.metaAlreadyAnnounced) {
      runtime.hub.publish("doc.meta", { docId: written.target.relative });
    }
    return written.reply;
  };

/** Our own writes broadcast directly (fs events still take watch → downstream sha dedup); the watch owns every on-disk change. */
interface NoteContext {
  readonly deps: RuntimeDeps;
  readonly hub: Hub;
  readonly state: Watched;
  readonly watcher: Watcher;
}

const noteWriterOf =
  (context: NoteContext): Runtime["noteWrite"] =>
  (written, announcedBefore) => {
    const { deps, hub, state, watcher } = context;
    if (!written.changed) return;
    // A write route may be this document's first contact: without a remembered run there's no file-level mount for it —
    // the blind-window reconcile heartbeat only runs on file-level mounts; without a mount, one external edit inside the mount blind window is lost.
    watcher.add(dirname(written.target.realPath), basename(written.target.realPath));
    // Between patchFile's disk write and this call sits an async window: a queued fs
    // event or the reconcile heartbeat can read the new bytes and let publishChanged
    // announce the same revision first — republishing is the duplicate frame.
    // The dedupe key is the last announced (realPath, revision) pair, not
    // state.revision: remember() moves revision without publishing, and a write
    // whose bytes never move revision (grants, trust) still has to broadcast.
    // Skipping needs all three — an announcement exists, it went out inside this
    // write's window (the marker changed since dispatch's snapshot), and it
    // announced exactly this write's output.
    const announced =
      state.announced !== undefined &&
      state.announced !== announcedBefore &&
      state.announced.realPath === written.target.realPath &&
      state.announced.revision === written.revision;
    state.active = written.target;
    if (announced) return;
    state.revision = written.revision;
    state.announced = { realPath: written.target.realPath, revision: written.revision };
    hub.publish("doc.changed", {
      docId: written.target.relative,
      revision: written.revision,
      changedNodes: written.changedNodes,
    });
    void loadOfPath(deps, written.target).then(
      (load) => {
        state.load = load;
      },
      () => undefined,
    );
  };

const rememberOf =
  (ctx: {
    readonly options: { readonly workspace: string };
    readonly deps: RuntimeDeps;
    readonly state: Watched;
    readonly watcher: Watcher;
  }): ((docId: string) => Promise<ResolvedTarget>) =>
  async (docId) => {
    const target = await resolveTarget(
      { workspace: ctx.options.workspace, file: docId },
      ctx.deps.patch.fs,
    );
    if (ctx.state.active?.realPath === target.realPath) return target;
    // Load first, then claim active: a binary/bad-UTF-8 document failing to load must not repoint,
    // otherwise the previous document's external edits would leak out as library.changed.
    // One read feeds both the load and the revision baseline: a second read can land after an
    // external write and adopt its sha — the watcher's sha-dedupe then drops that write's
    // doc.changed silently.
    const bytes = await ctx.deps.patch.fs.readFile(target.realPath);
    const load = loadOfBytes(target, bytes);
    ctx.state.active = target;
    // Foreign documents aren't refused: `remember` only locates and caches the classification; managed-or-not is judged by `model`/`outline` individually (422/409 contract as usual).
    ctx.state.load = load;
    ctx.state.revision = revisionOf(bytes);
    ctx.watcher.add(dirname(target.realPath), basename(target.realPath));
    return target;
  };

export const createRuntime = (
  options: {
    readonly workspace: string;
    readonly docId: string;
    readonly bodyMs: number;
    /** Build-artifact root; defaults to empty string (only `/`, `/assets/*`, `/api/theme/*` need it). */
    readonly appDir?: string;
    /**
     * User-level config root (parent of `~/.hreader`): the global permission mode is written under `<home>/.hreader/`.
     * Defaults back to `workspace` — the global setting then lands in the workspace `.hreader/`,
     * so tests that start only runtime (not server) never touch the real HOME.
     */
    readonly home?: string;
    /** The thumbnail renderer (`ServerOptions.thumb` passed through verbatim): unset = the thumb route answers the no-Chrome error body. */
    readonly thumb?: ThumbRender;
    /** Server diagnostics outlet (`ServerOptions.diagnose` passed through): watcher-level findings like a truncated ready-reconcile report through it. */
    readonly diagnose?: (message: string) => void;
  },
  deps: RuntimeDeps,
  hub: Hub,
): Runtime => {
  const state: Watched = {
    active: undefined,
    load: undefined,
    revision: undefined,
    announced: undefined,
  };
  const context: HandlerContext = {
    workspace: options.workspace,
    appDir: options.appDir ?? "",
    home: options.home ?? options.workspace,
    deps: deps.patch,
    styleDeps: deps.style,
    // Per-runtime secret: a restart mints a fresh key and every old cap dies.
    caps: createCapabilityBook(),
    // Same lifetime rule for annotate tokens: injected clock, per-runtime book.
    annotateTokens: createAnnotateTokenBook(deps.patch.clock),
  };
  const { watcher, stores } = watchOf(deps, hub, state, options.workspace, options.diagnose);
  // The served document gets a file-level watch at startup, not at first HTTP touch: inside the mount→ready blind window,
  // the event source sees no writes (the initial scan counts window contents as existing state), and under load ready can take tens of seconds —
  // writes inside the blind window have only reconcile as backstop, converging too late. A startup mount narrows the blind window to the
  // "server not up yet" period; test and real-client writes both land after ready. A nonexistent document isn't mounted (remember walks it later as usual).
  void resolveTarget({ workspace: options.workspace, file: options.docId }, deps.patch.fs).then(
    (target) => {
      watcher.add(dirname(target.realPath), basename(target.realPath));
    },
    () => undefined,
  );
  const noteWrite = noteWriterOf({ deps, hub, state, watcher });
  const remember = rememberOf({ options, deps, state, watcher });
  return {
    remember,
    noteWrite,
    dispatch: dispatchOf(
      context,
      options,
      { remember, noteWrite, hub, stores, announcedNow: () => state.announced },
      options.bodyMs,
    ),
    close: () => {
      watcher.close();
    },
  };
};
