// This layer: the route table and exact matching (segment-by-segment `/` comparison, no regex, no backtracking); doesn't parse request bodies, doesn't write responses.

export type HttpMethod = "GET" | "POST";

/** `token` = entries allowing `?t=` / `?token=` (`/` and `/s/<docId>`); `cookie+csrf` = write commands;
 *  `capability` = the `/f/<cap>/` directory capability token — cookie neither required nor trusted; checking is in the dispatch layer. */
export type AuthKind = "none" | "cookie" | "token" | "cookie+csrf" | "capability";

export type RouteKind =
  | "home"
  | "assets"
  | "docAsset"
  | "theme"
  | "themes"
  | "healthz"
  | "document"
  | "docInfo"
  | "model"
  | "outline"
  | "patch"
  | "style"
  | "annotation"
  | "annotations"
  | "annotationAdd"
  | "annotationResolve"
  | "annotationDiff"
  | "undo"
  | "docTrust"
  | "docAnnotate"
  | "docPermissions"
  | "permissionsGet"
  | "permissionsSet"
  | "docNormalize"
  | "thumb"
  | "sidecar"
  | "sidecarAdd"
  | "sidecarResolve"
  | "sidecarReopen"
  | "sidecarReply"
  | "sidecarDelete"
  | "docMeta"
  | "docMetaSet"
  | "events"
  | "search";

const DOC_PARAM = ":docId";

/** Annotation id (`an-<8 hex>`): occupies one segment, never matches a value containing `/`. */
const AN_PARAM = ":anId";

/** Swallows all remaining segments (`/assets/<path>`, subdirectories allowed); empty segments and out-of-bounds are re-judged by `handlers.assetReply`. */
const REST_PARAM = ":path";

/** `/f/<cap>`'s directory capability token: occupies one segment — base64url has no `/` to swallow. */
const CAP_PARAM = ":cap";

/** `%2F` decodes to `/`, so there are only the two placeholders `DOC_PARAM` and `REST_PARAM` — no regex. */

export interface Route {
  readonly method: HttpMethod;
  /** Literal segments compare verbatim; `DOC_PARAM` occupies one segment (whose `%2F` may decode to a subpath). */
  readonly segments: readonly string[];
  readonly auth: AuthKind;
  readonly kind: RouteKind;
}

type RouteLookup =
  | {
      readonly kind: "route";
      readonly route: Route;
      readonly params: Readonly<Record<string, string>>;
    }
  | { readonly kind: "method"; readonly allowed: readonly HttpMethod[] }
  | { readonly kind: "none" };

const route = (
  method: HttpMethod,
  segments: readonly string[],
  auth: AuthKind,
  kind: RouteKind,
): Route => Object.freeze({ method, segments: Object.freeze(segments), auth, kind });

export const ROUTES: readonly Route[] = Object.freeze([
  // `/` also takes a token: `hr serve` prints `/?token=…`; after the first visit drops the cookie it 302s back to a clean `/`.
  route("GET", [], "token", "home"),
  route("GET", ["assets", REST_PARAM], "none", "assets"),
  route("GET", ["f", CAP_PARAM, REST_PARAM], "capability", "docAsset"),
  route("GET", ["api", "theme"], "none", "themes"),
  route("GET", ["api", "theme", ":styleId"], "none", "theme"),
  route("GET", ["healthz"], "none", "healthz"),
  route("GET", ["s", DOC_PARAM], "token", "document"),
  route("GET", ["api", "doc", DOC_PARAM, "info"], "cookie", "docInfo"),
  route("GET", ["api", "doc", DOC_PARAM, "model"], "cookie", "model"),
  route("GET", ["api", "doc", DOC_PARAM, "outline"], "cookie", "outline"),
  route("POST", ["api", "patch"], "cookie+csrf", "patch"),
  route("POST", ["api", "style"], "cookie+csrf", "style"),
  route("POST", ["api", "annotation"], "cookie+csrf", "annotation"),
  route("GET", ["api", "doc", DOC_PARAM, "annotations"], "cookie", "annotations"),
  route("POST", ["api", "doc", DOC_PARAM, "annotations"], "cookie+csrf", "annotationAdd"),
  route(
    "POST",
    ["api", "doc", DOC_PARAM, "annotations", AN_PARAM, "resolve"],
    "cookie+csrf",
    "annotationResolve",
  ),
  route("GET", ["api", "doc", DOC_PARAM, "notes", AN_PARAM, "diff"], "cookie", "annotationDiff"),
  route("POST", ["api", "doc", DOC_PARAM, "undo"], "cookie+csrf", "undo"),
  route("POST", ["api", "doc", DOC_PARAM, "trust"], "cookie+csrf", "docTrust"),
  route("POST", ["api", "doc", DOC_PARAM, "annotate"], "cookie+csrf", "docAnnotate"),
  route("POST", ["api", "doc", DOC_PARAM, "permissions"], "cookie+csrf", "docPermissions"),
  route("GET", ["api", "permissions"], "cookie", "permissionsGet"),
  route("POST", ["api", "permissions"], "cookie+csrf", "permissionsSet"),
  route("POST", ["api", "doc", DOC_PARAM, "normalize"], "cookie+csrf", "docNormalize"),
  // First-screen thumbnails: cookie auth like the other reads; the renderer is injected (cli's Chrome pipeline).
  route("GET", ["api", "doc", DOC_PARAM, "thumb"], "cookie", "thumb"),
  // Sidecar annotations: a merged meta/sidecar read view plus five write commands.
  // Reads take the cookie, writes cookie+csrf — the same auth layering as the
  // existing annotation routes. Add-only: these six entries are the whole delta.
  route("GET", ["api", "doc", DOC_PARAM, "sidecar"], "cookie", "sidecar"),
  route("POST", ["api", "doc", DOC_PARAM, "sidecar"], "cookie+csrf", "sidecarAdd"),
  route(
    "POST",
    ["api", "doc", DOC_PARAM, "sidecar", AN_PARAM, "resolve"],
    "cookie+csrf",
    "sidecarResolve",
  ),
  route(
    "POST",
    ["api", "doc", DOC_PARAM, "sidecar", AN_PARAM, "reopen"],
    "cookie+csrf",
    "sidecarReopen",
  ),
  route(
    "POST",
    ["api", "doc", DOC_PARAM, "sidecar", AN_PARAM, "reply"],
    "cookie+csrf",
    "sidecarReply",
  ),
  route(
    "POST",
    ["api", "doc", DOC_PARAM, "sidecar", AN_PARAM, "delete"],
    "cookie+csrf",
    "sidecarDelete",
  ),
  // Document metadata (tags + source URL): one read plus one merged write against the
  // shared `.hreader/meta.json` table — same auth layering as the sidecar routes.
  route("GET", ["api", "doc", DOC_PARAM, "meta"], "cookie", "docMeta"),
  route("POST", ["api", "doc", DOC_PARAM, "meta"], "cookie+csrf", "docMetaSet"),
  route("GET", ["api", "events"], "cookie", "events"),
  // Library-wide full-text search: one read route, same cookie layering as the other reads.
  route("GET", ["api", "search"], "cookie", "search"),
]);

/** Empty segments (`//`, trailing slash) are a non-match outright: the route table has no "loose" spellings, avoiding dual accounting for `%2f` vs `/`. */
const segmentsOf = (pathname: string): readonly string[] | undefined => {
  if (!pathname.startsWith("/")) return undefined;
  if (pathname === "/") return [];
  const segments = pathname.slice(1).split("/");
  return segments.some((segment) => segment.length === 0) ? undefined : segments;
};

const paramsOf = (
  candidate: Route,
  segments: readonly string[],
): Record<string, string> | undefined => {
  const pattern = candidate.segments;
  const restAt = pattern.indexOf(REST_PARAM);
  if (restAt === -1 ? pattern.length !== segments.length : segments.length <= restAt) {
    return undefined;
  }
  const params: Record<string, string> = {};
  // Walk by pattern, "take one" from the segments by position: `slice+join` produces no undefined values or dead branches,
  // and a missing segment's `""` is judged non-match by `wanted !== actual` below (empty segments were already refused by an earlier guard).
  for (const [index, wanted] of pattern.entries()) {
    const actual = segments.slice(index, index + 1).join("");
    if (wanted === REST_PARAM) {
      params["path"] = segments.slice(index).join("/");
      return params;
    }
    if (wanted.startsWith(":")) params[wanted.slice(1)] = actual;
    else if (wanted !== actual) return undefined;
  }
  return params;
};

export const matchRoute = (method: string, pathname: string): RouteLookup => {
  const segments = segmentsOf(pathname);
  if (segments === undefined) return { kind: "none" };
  // RFC 9110 §9.1: method tokens are case-sensitive — `get` isn't `GET`; no silent uppercasing allowed.
  const allowed: HttpMethod[] = [];
  for (const candidate of ROUTES) {
    const params = paramsOf(candidate, segments);
    if (params === undefined) continue;
    if (candidate.method === method) return { kind: "route", route: candidate, params };
    allowed.push(candidate.method);
  }
  return allowed.length === 0
    ? { kind: "none" }
    : { kind: "method", allowed: Object.freeze(allowed) };
};

/**
 * Named-parameter extraction: return on hit, `fallback` only when absent.
 * Written as a loop rather than `params[key] ?? fallback`, because the latter at sites where "the route
 * guarantees this parameter" would leave a **never-taken** default arm; the loop's two arms share one
 * line — both real paths.
 */
export const paramOf = (
  params: Readonly<Record<string, string>>,
  key: string,
  fallback: string,
): string => {
  for (const [name, value] of Object.entries(params)) if (name === key) return value;
  return fallback;
};

type DecodedParams =
  { readonly ok: true; readonly params: Readonly<Record<string, string>> } | { readonly ok: false };

/** Out-of-bounds like `%2e%2e%2f` can only be judged after decoding; a decode failure (bad `%`) is likewise `invalid_request`. */
export const decodeParams = (params: Readonly<Record<string, string>>): DecodedParams => {
  const decoded: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    try {
      decoded[key] = decodeURIComponent(value);
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, params: Object.freeze(decoded) };
};
