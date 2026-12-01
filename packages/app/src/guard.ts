// This layer owns: runtime shape guards. The result of `JSON.parse` is `unknown` — it passes
// through here before entering logic; no `Reflect`, no `as` — `in` narrowing and array exclusion
// are enough.

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const stringOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

export const numberTextOf = (value: unknown): string | undefined =>
  typeof value === "number" || typeof value === "string" ? String(value) : undefined;

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

interface WireCard {
  readonly id: string;
  readonly nodeId: string;
  readonly note: string;
  readonly status: "pending" | "resolved";
  readonly resolvedAt?: string;
  readonly resolutionNote?: string;
  readonly lost?: "anchor_lost" | "orphaned";
}

const isStatusOf = (value: unknown): value is WireCard["status"] =>
  value === "pending" || value === "resolved";

const isLostOf = (value: unknown): value is NonNullable<WireCard["lost"]> =>
  value === "anchor_lost" || value === "orphaned";

const isOptionalString = (value: unknown): boolean =>
  value === undefined || typeof value === "string";

/** One card: `id`/`nodeId`/`note`/`status` are prerequisites for later selectors and rendering — required; the other fields must be right if given. */
const isAnnotationCard = (value: unknown): value is WireCard =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  typeof value["nodeId"] === "string" &&
  typeof value["note"] === "string" &&
  isStatusOf(value["status"]) &&
  isOptionalString(value["resolvedAt"]) &&
  isOptionalString(value["resolutionNote"]) &&
  (value["lost"] === undefined || isLostOf(value["lost"]));

/** `GET /api/doc/<id>/annotations` → card list + lost anchors + diagnostics. */
export const isAnnotationList = (
  value: unknown,
): value is {
  readonly annotations: readonly WireCard[];
  readonly lost?: readonly string[];
  readonly diagnostics?: readonly string[];
} =>
  isRecord(value) &&
  Array.isArray(value["annotations"]) &&
  value["annotations"].every(isAnnotationCard) &&
  (value["lost"] === undefined || isStringArray(value["lost"])) &&
  (value["diagnostics"] === undefined || isStringArray(value["diagnostics"]));

/** One hit of `GET /api/search` (isomorphic to `@hreader/core`'s `SearchHit`; the app does not depend on core). */
export interface SearchHit {
  readonly path: string;
  readonly title: string;
  readonly kind: "doc" | "annotation";
  readonly annotationId?: string;
  readonly score: number;
  readonly snippet: string;
  readonly highlights: readonly (readonly [number, number])[];
}

/** `GET /api/search` reply (structural mirror of `LibrarySearchResult`). */
export interface SearchReply {
  readonly results: readonly SearchHit[];
  readonly total: number;
  readonly combine: "and" | "or";
  readonly truncated: boolean;
  readonly diagnostics?: readonly string[];
}

/** A highlight pair must be `[start, end)` numbers; out-of-range/reversed pairs are the renderer's problem — the guard only checks shape. */
const isHighlightPair = (value: unknown): value is readonly [number, number] =>
  Array.isArray(value) &&
  value.length === 2 &&
  typeof value[0] === "number" &&
  typeof value[1] === "number";

const isSearchHit = (value: unknown): value is SearchHit =>
  isRecord(value) &&
  typeof value["path"] === "string" &&
  typeof value["title"] === "string" &&
  (value["kind"] === "doc" || value["kind"] === "annotation") &&
  isOptionalString(value["annotationId"]) &&
  typeof value["score"] === "number" &&
  typeof value["snippet"] === "string" &&
  Array.isArray(value["highlights"]) &&
  (value["highlights"] as readonly unknown[]).every(isHighlightPair);

/** `GET /api/search`: every hit present in `results` must check out (path/title/snippet are prerequisites for rendering and navigation). */
export const isSearchReply = (value: unknown): value is SearchReply =>
  isRecord(value) &&
  Array.isArray(value["results"]) &&
  (value["results"] as readonly unknown[]).every(isSearchHit) &&
  typeof value["total"] === "number" &&
  (value["combine"] === "and" || value["combine"] === "or") &&
  typeof value["truncated"] === "boolean" &&
  (value["diagnostics"] === undefined || isStringArray(value["diagnostics"]));

/**
 * `GET`/`POST /api/doc/<id>/meta` read shape (a structural mirror of the server's
 * `metaBody`: optional fields are always `null`, never `undefined`). The POST reply
 * adds `changed`/`revision` — the guard tolerates extra keys, so one shape serves both.
 */
export interface DocMetaReply {
  readonly tags: readonly string[];
  readonly sourceUrl: string | null;
  readonly createdBy: string | null;
  readonly savedAt: string | null;
  readonly diagnostics?: readonly string[];
}

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

export const isDocMetaReply = (value: unknown): value is DocMetaReply =>
  isRecord(value) &&
  isStringArray(value["tags"]) &&
  isNullableString(value["sourceUrl"]) &&
  isNullableString(value["createdBy"]) &&
  isNullableString(value["savedAt"]) &&
  (value["diagnostics"] === undefined || isStringArray(value["diagnostics"]));

/** `GET /api/doc/<id>/notes/<anId>/diff` → chunks computed by the server. */
export const isDiffResponse = (
  value: unknown,
): value is {
  readonly nodeId: string;
  readonly chunks: readonly { readonly kind: "same" | "ins" | "del"; readonly text: string }[];
  readonly degraded: boolean;
  readonly degradedReason?: string;
} =>
  isRecord(value) &&
  Array.isArray(value["chunks"]) &&
  typeof value["degraded"] === "boolean" &&
  typeof value["nodeId"] === "string" &&
  (value["degradedReason"] === undefined || typeof value["degradedReason"] === "string");
