// This layer: translating HTTP semantics into core calls (validate → lock → land), returning "status + headers + body"; doesn't touch sockets, doesn't dispatch routes.

import { basename } from "node:path";

import { z } from "zod";

import { HrError } from "../hr-error";
import type { DocMetaRecord } from "../docmeta";
import { decodeUtf8, encodeUtf8 } from "../io/bytes";
import { writeAtomic } from "../io/atomic";
import { nonce } from "../io/digest";
import { runLocked } from "../io/lock";
import type { ResolvedTarget } from "../io/paths";
import { resolveTarget } from "../io/paths";
import type { PatchDeps } from "../io/ports";
import { patchFile } from "../io/patch-file";
import {
  effectiveOf,
  levelOfScripts,
  patchDocGrant,
  readDocGrant,
  readGlobalModes,
  writeGlobalModes,
  type DocGrant,
  type EffectivePermissions,
  type GlobalModes,
  type TrustLevel,
} from "../io/permissions";
import { parseHtml } from "../html/parse";
import { stripPrefetchLinks } from "../html/prefetch";
import { hasExecutableContent } from "../html/sanitize";
import { attributeOf } from "../model/attrs";
import { classifyDocument } from "../model/classify";
import { toDocumentModel } from "../model/derive";
import type { DocumentModel } from "../model/constants";
import type { HtmlElementNode } from "../html/constants";
import { isDocKind, KIND_ATTRIBUTE, type DocKind } from "../layout/kinds";
import { buildOutline } from "../ops/outline";
import { firstArticleOf } from "../ops/outline/locate";
import { normalizeFile } from "../ops/normalize-file";
import type { PatchAction, PatchRequest } from "../ops/patch-node";
import { applyStyle } from "../style/apply-file";
import type { StyleDeps } from "../style";
import { ANNOTATOR_NAME, annotateNonce, injectAnnotator, type AnnotateTokenBook } from "./annotate";
import { appendAnnotation, type AnnotationInput, type AnnotationOutcome } from "./annotation";
import type { CapabilityBook } from "./capability";
import type { Reply } from "./contracts";
import { diffNodes } from "./diff-nodes";
import { integer, optionalString, parseBody, requiredString } from "./body";
import { revisionOf } from "./revision";

export interface HandlerContext {
  readonly workspace: string;
  /** Build-artifact directory (`index.html` + `assets/`), passed in via `ServerOptions.appDir`. */
  readonly appDir: string;
  /** User-level config root (parent of `~/.hreader`): the global permission mode is written in its `.hreader/permissions.json`. */
  readonly home: string;
  readonly deps: PatchDeps;
  readonly styleDeps: StyleDeps;
  /** Doc-directory capability book: issues and resolves the caps `/f/` is gated by. */
  readonly caps: CapabilityBook;
  /** Single-use annotate tokens: minted by the annotate route, burned by `/f/` document serves. */
  readonly annotateTokens: AnnotateTokenBook;
  /**
   * Pinned per-document grant: when set, `permissionsOf` uses it instead of
   * re-reading the document's store. The export resolves the grant once at
   * plan time — an out-of-workspace document resolves DENIED because no
   * per-document store exists for it at all — and serves that snapshot.
   */
  readonly grantOverride?: DocGrant;
}

interface DocumentServe {
  readonly reply: Reply;
  readonly target: ResolvedTarget;
  readonly bytes: Uint8Array;
  readonly revision: string;
}

export interface Written {
  readonly reply: Reply;
  readonly target: ResolvedTarget;
  readonly revision: string;
  readonly changed: boolean;
  readonly changedNodes: readonly string[];
  /**
   * Only `docMetaSetReply` fills this: whether the meta record actually moved. `changed`
   * stays false there (doc bytes are untouched) so the runtime needs this flag to gate
   * `doc.meta` — a no-op write broadcasts nothing.
   */
  readonly metaChanged?: boolean;
  /**
   * `docMetaSetReply` carries the just-written record here (present exactly when
   * `metaChanged` is): the store watcher folds it into its diff snapshot so the
   * watcher's own echo of the write reads as "no change" instead of a second frame.
   */
  readonly meta?: DocMetaRecord;
  /**
   * The five sidecar write replies carry the just-written file's content hash:
   * same echo-suppression contract as `meta` — the watcher's reconcile finds the
   * identical bytes and stays silent.
   */
  readonly sidecarRevision?: string;
}

/** A write lock that can't be waited on answers 409: an HTTP request can't queue behind another indefinitely. */
export const LOCK_WAIT_MS = 5_000;

const SECURITY = { "x-content-type-options": "nosniff" } as const;

const HTML_HEADERS: Readonly<Record<string, string>> = {
  ...SECURITY,
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  // Prefetch hints aren't governed by CSP: `<link rel=dns-prefetch>` still fires DNS probes — the header layer turns off the browser's own prefetch.
  "x-dns-prefetch-control": "off",
};

/**
 * The CSP served for a foreign document by effective permission (scripts × network, 2×2). The `sandbox`
 * directive is the key line of defense: even if someone opens `/f/<cap>/<doc>` directly in a browser tab
 * (top-level, not in an iframe), the document is forced into an opaque origin — scripts can't read cookies
 * or reach same-origin write APIs. **Never add `allow-same-origin` after `sandbox`.**
 *
 * "Network" is an all-covering switch: network resource loading (CDN scripts/styles/images/fonts/media)
 * and page-initiated requests (fetch/XHR/WebSocket/EventSource) share the same `http: https:` relaxation
 * plus `ws: wss:`. The argument that a networked document can't reach hReader's local API has three
 * independent backstops, all required:
 *  1. Credential backstop: the page carries an opaque origin — the browser doesn't send it `Cookie`
 *     (a sandboxed origin's cookies are isolated; the session cookie the local API wants is never in
 *     the request);
 *  2. The service's own host/origin/CSRF gates: even with credentials leaked, write APIs still refuse
 *     without the `x-hr-csrf` header, and read APIs are blocked again by `originAllowed` and the host
 *     whitelist — `Origin: null` is only allowed on `/f/`; every other route gets 403;
 *  3. `/f/` itself only serves one directory per cap: the cap doesn't leave its directory, so the page
 *     can't reach other documents (a cap is visible only to its bearer and can't be forged).
 *
 * Local resources (same-directory files under `/f/`) count as "local" and aren't governed by the network
 * switch, so every tier keeps `'self'`. The `'self'` argument under sandbox: CSP's `'self'` matches the
 * **document URL's origin** (`http://127.0.0.1:<port>`), not the opaque origin sandbox produces — the
 * latter only affects the DOM/cookie/storage side. So `img-src 'self'` etc. let the page request
 * same-origin `/f/`, `/assets/`, `/api/theme` and `/healthz` (the latter three never needed credentials
 * anyway, and the page's `Origin: null` still gets 403'd by the origin gate on non-`/f/` routes), while
 * never letting it read anything outside `/f/`: a same-origin HTTP access still needs a cookie
 * (unavailable to an opaque origin) or a cap (unforgeable). `script-src` and `connect-src` only add
 * `'self'` in the scripts-on tier: with scripts off the page can't run scripts or fetch anyway —
 * supplying those two sources would only add surface. `form-action`, `base-uri`, `frame-src`,
 * `frame-ancestors` are unrelated to network and stay tight in all four combinations (`<base>` rewriting
 * and meta-CSP overrides don't apply to a header-served CSP — a later stricter policy only stacks, never
 * replaces).
 */
// Outer key = scripts, inner key = network; both dimensions are on/off only, so the table is complete — a missing tier is a compile error, not a runtime fallback.
const FOREIGN_CSP: Readonly<Record<"off" | "on", Readonly<Record<"off" | "on", string>>>> = {
  off: {
    off:
      "default-src 'none'; script-src 'none'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data:; font-src 'self'; media-src 'self'; " +
      "frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox",
    on:
      "default-src 'none'; script-src 'none'; style-src 'self' 'unsafe-inline' http: https:; " +
      "img-src 'self' http: https: data: blob:; media-src 'self' http: https: data: blob:; " +
      "font-src 'self' http: https: data:; connect-src http: https: ws: wss:; " +
      "frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox",
  },
  on: {
    off:
      "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; " +
      "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; " +
      "font-src 'self' data:; connect-src 'self'; " +
      "frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; " +
      "sandbox allow-scripts",
    on:
      "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' http: https:; " +
      "style-src 'self' 'unsafe-inline' http: https:; img-src 'self' http: https: data: blob:; " +
      "media-src 'self' http: https: data: blob:; font-src 'self' http: https: data:; " +
      "connect-src 'self' http: https: ws: wss:; frame-src 'none'; form-action 'none'; " +
      "base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts",
  },
};

/** @internal the lookup itself stays in this file; the annotate row must reuse the same matrix (taken from here, never copied). */
export const foreignCspOf = (effective: EffectivePermissions): string =>
  FOREIGN_CSP[effective.scripts ? "on" : "off"][effective.network ? "on" : "off"];

/**
 * Annotate-mode CSP: surgery on the same matrix, so the two strings can never
 * drift apart.
 * - Scripts off: `script-src 'none'` → `script-src 'nonce-N'` (the injected
 *   tag is the only script allowed to run), and bare `sandbox` → `sandbox
 *   allow-scripts` (still no `allow-same-origin`);
 * - Scripts on: the row is returned byte-identical — the injected script is
 *   already `'self'`, and adding a nonce would switch `'unsafe-inline'` off
 *   (nonce and the inline relaxation are mutually exclusive).
 * @internal
 */
export const annotateCspOf = (effective: EffectivePermissions, nonce: string): string => {
  const csp = foreignCspOf(effective);
  if (effective.scripts) return csp;
  return csp
    .replace("script-src 'none'", `script-src 'nonce-${nonce}'`)
    .replace("; sandbox", "; sandbox allow-scripts");
};

/** Per-document grant + global mode read once; `info`/`/s/`/the three write handlers share this one outlet. */
const permissionsOf = async (
  ctx: HandlerContext,
  target: ResolvedTarget,
  bytes: Uint8Array,
): Promise<{
  readonly grant: DocGrant;
  readonly modes: GlobalModes;
  readonly effective: EffectivePermissions;
}> => {
  const [modes, grant] = await Promise.all([
    readGlobalModes(ctx.home, ctx.deps),
    ctx.grantOverride === undefined
      ? readDocGrant({ target, bytes }, ctx.deps)
      : Promise.resolve(ctx.grantOverride),
  ]);
  return { grant, modes, effective: effectiveOf(modes, grant) };
};

const JSON_HEADERS: Readonly<Record<string, string>> = {
  ...SECURITY,
  "content-type": "application/json; charset=utf-8",
};

/** @internal Reused by annotation-replies.ts handlers; not part of the public export surface. */
export const jsonReply = (status: number, value: unknown): Reply => ({
  status,
  headers: JSON_HEADERS,
  body: JSON.stringify(value),
});

const htmlReply = (body: Uint8Array | string): Reply => ({
  status: 200,
  headers: HTML_HEADERS,
  body,
});

export const healthzReply = (uptimeMs: number): Reply =>
  jsonReply(200, { ok: true, uptimeMs, pid: process.pid });

const modelOf = (bytes: Uint8Array, label: string): DocumentModel =>
  toDocumentModel(parseHtml(decodeUtf8(bytes, label)));

/** @internal Same: the annotation handler resolves targets by docId. */
export const targetOf = (ctx: HandlerContext, docId: string): Promise<ResolvedTarget> =>
  resolveTarget({ workspace: ctx.workspace, file: docId }, ctx.deps.fs);

const bytesOf = (ctx: HandlerContext, target: ResolvedTarget): Promise<Uint8Array> =>
  ctx.deps.fs.readFile(target.realPath);

/** `locked` is the normal "another write request is running" state — expressed to HTTP as 409, not 500. */
/** @internal The `locked` → 409 translation should exist in exactly one place. */
export const busy = async <T>(work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (error: unknown) {
    if (error instanceof HrError && error.code === "locked") {
      throw new HrError("busy", "文档正被另一个写请求占用，请稍后重试", { cause: error });
    }
    throw error;
  }
};

const loadDocument = async (
  ctx: HandlerContext,
  docId: string,
): Promise<Omit<DocumentServe, "reply">> => {
  const target = await targetOf(ctx, docId);
  const bytes = await bytesOf(ctx, target);
  return {
    target,
    bytes,
    revision: revisionOf(bytes),
  };
};

export const modelReply = async (ctx: HandlerContext, docId: string): Promise<Reply> => {
  const doc = await loadDocument(ctx, docId);
  return jsonReply(200, { revision: doc.revision, model: modelOf(doc.bytes, doc.target.realPath) });
};

export const outlineReply = async (ctx: HandlerContext, docId: string): Promise<Reply> => {
  const doc = await loadDocument(ctx, docId);
  const parsed = parseHtml(decodeUtf8(doc.bytes, doc.target.realPath));
  // Frozen contract: the non-managed 422/409 accounting lives only inside derive — let it throw, don't copy the wording.
  // (`remember` no longer throws for foreign documents, and `buildOutline` itself doesn't judge article.)
  // Stryker disable next-line ConditionalExpression,StringLiteral: let toDocumentModel throw itself — however the cls condition changes, non-managed documents blow up there; calling once more for managed is side-effect-free.
  if (classifyDocument(parsed).cls !== "managed") toDocumentModel(parsed);
  const outline = buildOutline(parsed);
  return jsonReply(200, { revision: doc.revision, outline });
};

/**
 * The binding pair an `?annotate=<token>` consumes against: values must come from the capability book's grant, not the raw URL.
 * @internal
 */
export interface AnnotateRequest {
  readonly cap: string;
  readonly docName: string;
  readonly token: string;
}

/**
 * The fixed effective row for a normalizable document: it is framed through
 * the same bare-sandbox shell as a foreign doc, so it must carry a CSP that
 * lets its same-directory assets load — the foreign scripts-off/network-off
 * row. The permission store is never consulted for it: the row is a class
 * property, not a grant.
 */
const NORMALIZABLE_EFFECTIVE: EffectivePermissions = {
  scripts: false,
  network: false,
  scriptsSource: "global",
  networkSource: "global",
};

/**
 * Serve one resolved document with the permission-matrix headers. `/f/` calls
 * this for the doc-itself exception; `/s/` used to (it now only redirects);
 * the unbuilt home page borrows it for the article excerpt.
 *
 * `annotate` (one `?annotate=` token) only means something for foreign
 * documents: a successful burn injects the annotator and swaps in the
 * annotate CSP; invalid/expired/cross-document all fall back to the plain
 * document — not even "close" is observable. Managed and normalizable
 * documents take their early-return branches and the parameter is never read.
 * @internal
 */
export const documentServeOf = async (
  ctx: HandlerContext,
  target: ResolvedTarget,
  annotate?: AnnotateRequest,
): Promise<DocumentServe> => {
  const bytes = await bytesOf(ctx, target);
  const doc = { target, bytes, revision: revisionOf(bytes) };
  const text = decodeUtf8(doc.bytes, doc.target.realPath);
  const parsed = parseHtml(text);
  const cls = classifyDocument(parsed).cls;
  // Managed documents keep their headers and bytes byte-identical; only
  // foreign and normalizable documents get a permission-matrix CSP.
  if (cls === "managed") return { ...doc, reply: htmlReply(doc.bytes) };
  if (cls === "normalizable") {
    // Same defense story as the foreign off/off row: `sandbox` keeps the page
    // an opaque origin even top-level, and 'self' is what lets the doc's own
    // directory assets through. The prefetch strip applies too — prefetch
    // hints are not governed by CSP and would bypass the network gate.
    return {
      ...doc,
      reply: {
        status: 200,
        headers: {
          ...HTML_HEADERS,
          "content-security-policy": foreignCspOf(NORMALIZABLE_EFFECTIVE),
        },
        body: stripPrefetchLinks(text),
      },
    };
  }
  const { effective } = await permissionsOf(ctx, doc.target, doc.bytes);
  // With network off, `<link rel=dns-prefetch|preconnect|prefetch|prerender|modulepreload>` is stripped from the served
  // bytes: prefetch hints aren't bound by CSP and are a residual channel around the network gate. Response only — the file isn't touched.
  const body =
    // Stryker disable next-line ConditionalExpression: with network on the bytes are served verbatim — strip is a pure string transform.
    effective.network ? text : stripPrefetchLinks(text);
  // Tokens burn on read: consuming here leaves exactly two response shapes — injected or plain — with no third distinguishable form.
  const granted =
    annotate !== undefined &&
    ctx.annotateTokens.consume(annotate.cap, annotate.docName, annotate.token);
  if (granted) {
    const scriptNonce = annotateNonce();
    return {
      ...doc,
      reply: {
        status: 200,
        headers: {
          ...HTML_HEADERS,
          "content-security-policy": annotateCspOf(effective, scriptNonce),
        },
        body: injectAnnotator(body, annotate.cap, scriptNonce),
      },
    };
  }
  return {
    ...doc,
    reply: {
      status: 200,
      headers: { ...HTML_HEADERS, "content-security-policy": foreignCspOf(effective) },
      body,
    },
  };
};

export const documentReply = async (ctx: HandlerContext, docId: string): Promise<DocumentServe> =>
  documentServeOf(ctx, await targetOf(ctx, docId));

/**
 * `/s/<docId>` no longer serves bytes — it hands out the frame URL. The page
 * itself (and every sibling asset it references) is served by `/f/` under the
 * directory cap this call registers. Query is dropped on purpose: the assets
 * route sends `no-store`, so cache-busting tags have nothing left to defeat.
 */
export const documentRedirectOf = (ctx: HandlerContext, target: ResolvedTarget): Reply => ({
  status: 302,
  headers: {
    location: ctx.caps.frameUrlOf(target),
    "cache-control": "no-store",
  },
  body: "",
});

/** `kind` is only meaningful with exactly one `<article>`: a foreign document may contain several articles — none counts as "the document shape". */
const docKindOf = (article: HtmlElementNode | undefined): DocKind | undefined => {
  if (article === undefined) return undefined;
  const value = attributeOf(article, KIND_ATTRIBUTE);
  // Stryker disable next-line ConditionalExpression: isDocKind(undefined) is invariably false — short-circuiting or not gives the same value.
  return value !== undefined && isDocKind(value) ? value : undefined;
};

/** The classification query doesn't judge managed-or-not: a foreign document must also get `cls`/`reason` — the 422 contract of `model`/`outline` doesn't move here. */
export const docInfoReply = async (ctx: HandlerContext, docId: string): Promise<Reply> => {
  const target = await targetOf(ctx, docId);
  const bytes = await bytesOf(ctx, target);
  const parsed = parseHtml(decodeUtf8(bytes, target.realPath));
  const classification = classifyDocument(parsed);
  const kind = docKindOf(classification.articles === 1 ? firstArticleOf(parsed.root) : undefined);
  // Permissions only make sense for foreign documents: managed/normalizable never execute document scripts, don't read grants, don't carry
  // a `permissions` field — and this also keeps stale "first granted as foreign, later made managed" records from leaking out.
  const perms =
    // Stryker disable next-line ConditionalExpression: non-foreign documents don't read the grant store — the missing field is part of the contract.
    classification.cls === "foreign" ? await permissionsOf(ctx, target, bytes) : undefined;
  return jsonReply(200, {
    revision: revisionOf(bytes),
    cls: classification.cls,
    // Frozen contract: the `trust` field maps to "are scripts in effect"; old-client semantics unchanged.
    // Stryker disable next-line ConditionalExpression: when perms===undefined, trust is invariably "off" — synonymous with the branch.
    ...(perms === undefined
      ? { trust: "off" as TrustLevel }
      : { trust: levelOfScripts(perms.effective.scripts) }),
    scripts: hasExecutableContent(parsed.root),
    // Stryker disable next-line ConditionalExpression: { permissions: undefined } is dropped by JSON.stringify — same output as {}.
    ...(perms === undefined ? {} : { permissions: permissionInfo(perms) }),
    // Stryker disable next-line ConditionalExpression: { reason: undefined } is dropped by JSON.stringify — same output as {}.
    ...(classification.reason === undefined ? {} : { reason: classification.reason }),
    // Stryker disable next-line ConditionalExpression: same — { kind: undefined } disappears after serialization.
    ...(kind === undefined ? {} : { kind }),
    // The reader iframe's direct entry (F1 multi-file pages): `/f/` serves the page plus its same-directory resources.
    frameUrl: ctx.caps.frameUrlOf(target),
  });
};

/** The shared blob in `info`/`permissions` responses: effective value + provenance + current global mode. */
const permissionInfo = (perms: {
  readonly effective: EffectivePermissions;
  readonly modes: GlobalModes;
}): Readonly<Record<string, unknown>> => ({
  scripts: perms.effective.scripts,
  network: perms.effective.network,
  scriptsSource: perms.effective.scriptsSource,
  networkSource: perms.effective.networkSource,
  modes: { scripts: perms.modes.scripts, network: perms.modes.network },
});

/**
 * Every content write derives first, then proceeds: `modelOf(before)` runs before the write call —
 * foreign/non-derivable documents never reach `writeAtomic`, leaving no "reported failure but disk
 * already changed" half-product (a sha-keyed trust record would be invalidated on the spot).
 * undo/resolve don't take this gate: they only restore/rewrite server-produced snapshots and hr-meta —
 * no new content injected — and undo is the only recovery path after an external edit corrupts a
 * document.
 */
const diffOf = (beforeModel: DocumentModel, after: Uint8Array, label: string): readonly string[] =>
  diffNodes(beforeModel, modelOf(after, label));

/** Annotated as `ZodType<PatchAction>`: a non-`PatchAction` value slipping into the enum errors at compile time. */
const patchAction: z.ZodType<PatchAction, z.ZodTypeDef, unknown> = z.enum([
  "replace",
  "insert_before",
  "insert_after",
  "append",
  "delete",
]);

const patchBody = z.object({
  docId: requiredString,
  targetId: requiredString,
  // Judge "was it given" before "is it known": an empty string reports a missing field, not "unknown action:".
  action: requiredString.pipe(patchAction),
  fragment: optionalString,
});

export const patchReply = async (
  ctx: HandlerContext,
  body: Readonly<Record<string, unknown>>,
  lockMs: number,
): Promise<Written> => {
  const { docId, targetId, action, fragment } = parseBody(patchBody, body);
  const request: PatchRequest =
    // Stryker disable next-line ConditionalExpression: html:undefined is synonymous with the field unset — downstream patchFile judges undefined.
    fragment === undefined ? { targetId, action } : { targetId, action, html: fragment };
  const target = await targetOf(ctx, docId);
  const before = await bytesOf(ctx, target);
  const beforeModel = modelOf(before, target.realPath);
  const result = await busy(() =>
    // Stryker disable next-line ObjectLiteral: empty options only lands the default lock timeout — same behavior.
    patchFile({ workspace: ctx.workspace, file: docId, request }, ctx.deps, {
      lockTimeoutMs: lockMs,
    }),
  );
  const after = await bytesOf(ctx, target);
  const changedNodes = diffOf(beforeModel, after, target.realPath);
  return {
    reply: jsonReply(200, {
      changed: result.changed,
      revision: revisionOf(after),
      undoable: result.undoable,
      changedNodes,
      newIds: result.newIds,
    }),
    target,
    revision: revisionOf(after),
    changed: result.changed,
    changedNodes,
  };
};

const styleBody = z.object({ docId: requiredString, visualId: requiredString });

export const styleReply = async (
  ctx: HandlerContext,
  body: Readonly<Record<string, unknown>>,
  lockMs: number,
): Promise<Written> => {
  const { docId, visualId } = parseBody(styleBody, body);
  const target = await targetOf(ctx, docId);
  const before = await bytesOf(ctx, target);
  const parsed = parseHtml(decodeUtf8(before, target.realPath));
  // A foreign document has no derivable model, but a theme swap is the established exception: `applyStyle` only splices
  // the `<style id="hr-theme">` span. Skipping derivation and diff is what prevents "write first, then 422";
  // content writes (patch/annotation) still derive first — zero-write refusals.
  const foreign = classifyDocument(parsed).cls === "foreign";
  const beforeModel = foreign ? undefined : toDocumentModel(parsed);
  const result = await busy(() =>
    // Stryker disable next-line ObjectLiteral: empty options only lands the default lock timeout — same behavior.
    applyStyle({ workspace: ctx.workspace, file: docId, visualId }, ctx.styleDeps, {
      lockTimeoutMs: lockMs,
    }),
  );
  const after = await bytesOf(ctx, target);
  const changedNodes =
    // Stryker disable next-line ConditionalExpression: the theme mount point is in <head>, outside the content model — diff is invariably empty; beforeModel short-circuiting or not gives the same output.
    beforeModel !== undefined && result.changed ? diffOf(beforeModel, after, target.realPath) : [];
  return {
    reply: jsonReply(200, { changed: result.changed, revision: revisionOf(after), changedNodes }),
    target,
    revision: revisionOf(after),
    changed: result.changed,
    changedNodes,
  };
};

const annotationBody = z.object({
  docId: requiredString,
  start: integer,
  end: integer,
  text: requiredString,
  note: optionalString,
});

/** Read-modify-write must run entirely inside the lock: `appendAnnotation` reads the current `hr-meta` then rewrites the whole — reading outside the lock loses concurrent writes. */
const appendWithLock = async (
  ctx: HandlerContext,
  target: ResolvedTarget,
  input: AnnotationInput,
  lockMs: number,
): Promise<AnnotationOutcome> =>
  busy(() =>
    // Stryker disable next-line ObjectLiteral: empty options only lands the default lock timeout — same behavior.
    runLocked(target, ctx.deps, { lockTimeoutMs: lockMs }, async () => {
      const html = decodeUtf8(await bytesOf(ctx, target), target.realPath);
      // Timestamps only come from the injected clock (same source as `annotation-ops`), otherwise the same write isn't reproducible.
      const createdAt = ctx.deps.clock.now().toISOString();
      const outcome = appendAnnotation(html, input, `an_${nonce().slice(0, 8)}`, createdAt);
      // Stryker disable next-line ConditionalExpression: appendAnnotation's changed is invariably true (appending necessarily changes bytes).
      if (outcome.changed) {
        await writeAtomic(
          { path: target.realPath, workspace: ctx.workspace, data: encodeUtf8(outcome.html) },
          ctx.deps,
        );
      }
      return outcome;
    }),
  );

export const annotationReply = async (
  ctx: HandlerContext,
  body: Readonly<Record<string, unknown>>,
  lockMs: number,
): Promise<Written> => {
  const { docId, start, end, text, note } = parseBody(annotationBody, body);
  const target = await targetOf(ctx, docId);
  const before = await bytesOf(ctx, target);
  const beforeModel = modelOf(before, target.realPath);
  const written = await appendWithLock(
    ctx,
    target,
    // Stryker disable next-line StringLiteral: an empty status falls back to "pending" via normalizeStatus — same record.
    { start, end, text, note, status: "pending" },
    lockMs,
  );
  const after = await bytesOf(ctx, target);
  return {
    reply: jsonReply(201, {
      id: written.newId,
      changed: written.changed,
      revision: revisionOf(after),
    }),
    target,
    revision: revisionOf(after),
    changed: written.changed,
    changedNodes: diffOf(beforeModel, after, target.realPath),
  };
};

const trustBody = z.object({ level: z.enum(["off", "local"]) });

/**
 * Every foreign-document grant write goes through the same gate: managed/normalizable documents don't
 * execute document scripts, so a grant has no object to apply to; it also reads target/bytes for the
 * caller on the way. Shared by the `trust` and `permissions` write entries.
 */
const foreignDocOf = async (
  ctx: HandlerContext,
  docId: string,
  action = "权限授权",
): Promise<{ readonly target: ResolvedTarget; readonly bytes: Uint8Array }> => {
  const target = await targetOf(ctx, docId);
  const bytes = await bytesOf(ctx, target);
  const classification = classifyDocument(parseHtml(decodeUtf8(bytes, target.realPath)));
  if (classification.cls !== "foreign") {
    // The 409 code table has no dedicated "document classification doesn't fit the operation" code: `needs_normalize` is the only
    // "document state doesn't apply to this operation" 409 semantics (all other 409s are lock/snapshot/port types).
    throw new HrError(
      "needs_normalize",
      `${action}只对普通 HTML 页面开放：该文档归作 ${classification.cls}，不执行脚本`,
    );
  }
  return { target, bytes };
};

export const trustReply = async (
  ctx: HandlerContext,
  docId: string,
  body: Readonly<Record<string, unknown>>,
  lockMs: number,
): Promise<Written> => {
  const { level } = parseBody(trustBody, body);
  const doc = await foreignDocOf(ctx, docId);
  // A legacy tier only maps the scripts dimension: local = scripts on, off = scripts off, network keeps its value —
  // old clients don't know the network dimension, so an already-on network can't be clawed back. The merge must happen inside the trust lock
  // (`patchDocGrant`): read-modify-write outside the lock would be lost to concurrent writes from an aliased docId.
  await busy(() =>
    patchDocGrant(
      { target: doc.target, patch: { scripts: level === "local" }, bytes: doc.bytes },
      ctx.deps,
      { lockTimeoutMs: lockMs },
    ),
  );
  // `trust` in the response reports "are scripts in effect": under a global deny, even a per-doc on still comes out off.
  const { effective } = await permissionsOf(ctx, doc.target, doc.bytes);
  return {
    reply: jsonReply(200, { trust: levelOfScripts(effective.scripts) }),
    target: doc.target,
    revision: revisionOf(doc.bytes),
    // Document bytes unchanged but served headers changed: the reader must reload the iframe — `changed` is the trigger for "push doc.changed".
    changed: true,
    changedNodes: [],
  };
};

const docPermissionsBody = z
  .object({ scripts: z.boolean().optional(), network: z.boolean().optional() })
  .refine((v) => v.scripts !== undefined || v.network !== undefined, {
    message: "至少要给 scripts 或 network 其中一个",
  });

/**
 * `POST /api/doc/:docId/annotate`: mints a single-use annotate token and
 * answers `{ frameUrl: /f/<cap>/<doc>?annotate=<t> }`.
 * The cap rides the same minting chain as `info.frameUrl` (register is
 * idempotent); the token is only burned inside `/f/` document responses.
 * Foreign documents only — managed/normalizable documents never enter an
 * iframe shell, so an annotator script means nothing to them.
 * Document bytes untouched, `changed: false`: noteWrite stays silent (there
 * is no content change to refresh).
 */
export const annotateReply = async (ctx: HandlerContext, docId: string): Promise<Written> => {
  const doc = await foreignDocOf(ctx, docId, "批注模式");
  // A document whose basename collides with the annotator resource can never be
  // framed: its `/f/<cap>/<docName>` URL serves the annotator script instead.
  if (basename(doc.target.realPath).toLowerCase() === ANNOTATOR_NAME) {
    throw new HrError("invalid_document", "文档名与批注脚本保留名冲突：无法进入批注模式");
  }
  const grant = ctx.caps.register(doc.target);
  const token = ctx.annotateTokens.mint(grant.cap, grant.docName);
  return {
    reply: jsonReply(200, { frameUrl: `${ctx.caps.frameUrlOf(doc.target)}?annotate=${token}` }),
    target: doc.target,
    revision: revisionOf(doc.bytes),
    changed: false,
    changedNodes: [],
  };
};

export const docPermissionsReply = async (
  ctx: HandlerContext,
  docId: string,
  body: Readonly<Record<string, unknown>>,
  lockMs: number,
): Promise<Written> => {
  const patch = parseBody(docPermissionsBody, body);
  const doc = await foreignDocOf(ctx, docId);
  // The merge must happen under the trust lock: an alias docId spelling
  // bypasses the per-doc request queue, so a read-then-write here could only
  // see a stale record and the second writer would drop the other's dimension.
  await busy(() =>
    patchDocGrant({ target: doc.target, patch, bytes: doc.bytes }, ctx.deps, {
      lockTimeoutMs: lockMs,
    }),
  );
  const after = await permissionsOf(ctx, doc.target, doc.bytes);
  return {
    reply: jsonReply(200, { permissions: permissionInfo(after) }),
    target: doc.target,
    revision: revisionOf(doc.bytes),
    changed: true,
    changedNodes: [],
  };
};

const globalModesBody = z
  .object({
    scripts: z.enum(["allow", "deny", "per-doc"]).optional(),
    network: z.enum(["allow", "deny", "per-doc"]).optional(),
  })
  .refine((v) => v.scripts !== undefined || v.network !== undefined, {
    message: "至少要给 scripts 或 network 其中一个",
  });

export const globalModesReply = async (ctx: HandlerContext): Promise<Reply> =>
  jsonReply(200, { modes: await readGlobalModes(ctx.home, ctx.deps) });

/**
 * Global-mode write. Only returns `{reply, modes}`, letting runtime decide how to broadcast:
 * `permissions.changed` isn't a document-write event and can't take doc.changed's changed/revision
 * contract.
 */
export const globalModesSetReply = async (
  ctx: HandlerContext,
  body: Readonly<Record<string, unknown>>,
  lockMs: number,
): Promise<{ readonly reply: Reply; readonly modes: GlobalModes }> => {
  const patch = parseBody(globalModesBody, body);
  const modes = await busy(() =>
    writeGlobalModes({ home: ctx.home, modes: patch }, ctx.deps, { lockTimeoutMs: lockMs }),
  );
  return { reply: jsonReply(200, { modes }), modes };
};

export const normalizeReply = async (
  ctx: HandlerContext,
  docId: string,
  lockMs: number,
): Promise<Written> => {
  const target = await targetOf(ctx, docId);
  const before = await bytesOf(ctx, target);
  const parsed = parseHtml(decodeUtf8(before, target.realPath));
  const classification = classifyDocument(parsed);
  if (classification.cls === "foreign") {
    throw new HrError(
      "invalid_document",
      classification.articles === 0
        ? // Same wording as ops/normalize-file.ts: `hr normalize` and the HTTP route report the same sentence.
          "文档里没有 <article>：这不是可规范化的文档"
        : `文档里有 ${String(classification.articles)} 个 <article>：这不是可规范化的文档`,
    );
  }
  // Stryker disable next-line ConditionalExpression,StringLiteral,BlockStatement: removing this early return only makes normalizeFile take one extra no-op lap on a managed document — no write, no snapshot, same-shaped receipt.
  if (classification.cls === "managed") {
    // no-op: a managed document already carries legal ids — no lock, no write, just the current revision back.
    return {
      reply: jsonReply(200, { revision: revisionOf(before), cls: "managed" }),
      target,
      revision: revisionOf(before),
      changed: false,
      // Stryker disable next-line ArrayDeclaration: changed is invariably false — no doc.changed push; changedNodes has no outlet.
      changedNodes: [],
    };
  }
  const result = await busy(() =>
    // Stryker disable next-line ObjectLiteral: empty options only lands the default lock timeout — same behavior.
    normalizeFile({ workspace: ctx.workspace, file: docId, write: true, history: true }, ctx.deps, {
      lockTimeoutMs: lockMs,
    }),
  );
  const after = await bytesOf(ctx, target);
  return {
    reply: jsonReply(200, { revision: revisionOf(after), cls: "managed" }),
    target,
    revision: revisionOf(after),
    changed: result.changed,
    // Before the write it's normalizable (no model), after it's managed: there's no diff to compute — the reader does a whole-page reload.
    changedNodes: [],
  };
};
