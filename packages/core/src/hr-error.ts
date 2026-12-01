// This layer owns: the external error contract (stable code + instanceof checks); copy, localization and IO are out of scope.
// The code union grows with each feature card; already-assigned values must never be renamed or reused.

export type HrErrorCode =
  | "invalid_html"
  | "no_article"
  | "node_not_found"
  | "invalid_selector"
  | "invalid_document"
  | "node_not_allowed"
  | "invalid_max_bytes"
  | "invalid_input"
  | "locked"
  | "invalid_fragment"
  | "forbidden_content"
  | "path_outside_workspace"
  | "not_a_file"
  | "io_failure"
  | "invalid_utf8"
  | "undo_unavailable"
  | "invalid_style"
  | "unknown_style"
  | "invalid_theme"
  | "style_io_failure"
  | "not_found"
  | "invalid_request"
  | "busy"
  | "too_many_clients"
  | "unauthorized"
  | "forbidden_origin"
  | "daemon_already_running"
  // Annotations / undo (only three new codes; `not_found` reuses an existing value)
  | "invalid_payload"
  | "nothing_to_undo"
  | "anchor_lost"
  // Style extraction (the `llm_failure` message must never contain the key, prompt or response body verbatim)
  | "llm_failure"
  | "file_exists"
  // Print export — `no_article` means the source document has no `<article>`; this code means `<article>` exists but nothing is left after clipping; the two must not be merged
  | "empty_document"
  // Real Chrome rendering — four codes share exit 3 (process/environment problems, not user-input problems)
  | "chrome_missing"
  | "chrome_failed"
  | "render_timeout"
  | "render_empty"
  // A document missing `data-hr-id` is fixable in one step (`hr normalize --write`), so it is an error other than a usage error
  | "needs_normalize"
  // The port is taken by another process — a different situation from `daemon_already_running` (a daemon really is running)
  | "port_in_use"
  // The fragment's content model is incompatible with the target container (the user can fix it by changing container or HTML, so it stays separate from `invalid_input`)
  | "content_model_conflict"
  // Two elements share the same data-hr-id (`normalize` renames the duplicate, but read/write entry points must reject ambiguity first)
  | "duplicate_id"
  // Templates: `unknown_template` means no tier has this id, while `invalid_template` means it was found but is broken or out of bounds
  | "unknown_template"
  | "invalid_template"
  // Stale block address: the path landed on a block whose fingerprint now differs (edited
  // in place — no search, a same-fingerprint twin elsewhere is a different block), or the
  // path landed on no block and no unique same-fingerprint match exists (moved, deleted or
  // duplicated). Re-listing mints a fresh address, so it stays in the business-refusal tier
  | "target_moved"
  // Capture surface: `too_large` is the byte/asset/frame cap; the last three are the native
  // host's protocol refusals — a missing/corrupt host config, a caller origin outside the
  // allowed list, and a message `type` the protocol doesn't define
  | "too_large"
  | "not_configured"
  | "unknown_origin"
  | "unknown_type";

/**
 * `invalid_selector` has two causes (grammatically invalid / the selector matched several
 * addressable elements), and beyond the message programs need a stable way to tell them
 * apart: making callers regex the `message` is fragile, while adding another error code
 * would break the "code table is frozen" convention. `reason` is that discriminator.
 */
export interface HrErrorData {
  readonly reason: "syntax" | "ambiguous";
  /** The **total number of options** in this ambiguity (the candidate cap truncation does not affect it).
   * It is not "how many elements the selector matched" — that number lives in `matches`; the count that is
   * self-consistent under both causes is "number of options": on ambiguous match it equals `addressable`,
   * under truncation it still equals `addressable` rather than `candidates.length`
   * (invariant `candidates.length === Math.min(count, 5)`); under dual interpretation it is always 2
   * (one id + one selector). */
  readonly count?: number;
  /** Number of elements the selector matched (including non-addressable ones); differs from `count` under truncation. */
  readonly matches?: number;
  /** Candidate `data-hr-id`s on ambiguous match, in document order. */
  readonly candidates?: readonly string[];
}

/**
 * A path the message embeds verbatim, declared by the throw site so the presentation layer can
 * substitute it without guessing which substring is a path. `resolved` is the absolute path the
 * boundary judges (inside the workspace it renders workspace-relative; outside it renders the
 * argument as typed or the hidden-path token); `embedded` is the exact substring to replace —
 * defaults to `resolved` when the message embeds the path itself.
 */
export interface ErrorPath {
  readonly resolved: string;
  readonly embedded?: string;
}

/**
 * The only public error type. Across packages, decide with `instanceof HrError` and branch on `code`;
 * `message` is for humans only — programmatic decisions must rely on `code`
 * (use `data.reason` when a finer distinction is needed).
 * `paths` is metadata for the presentation boundary only: it is not part of `data`, so the `--json`
 * envelope and the frozen `data` shape stay untouched.
 */
export class HrError extends Error {
  readonly code: HrErrorCode;
  readonly data: HrErrorData | undefined;
  declare readonly paths: readonly ErrorPath[];

  constructor(
    code: HrErrorCode,
    message: string,
    options?: { cause?: unknown; data?: HrErrorData; paths?: readonly (string | ErrorPath)[] },
  ) {
    super(message, options);
    this.name = "HrError";
    this.code = code;
    this.data = options?.data;
    // Non-enumerable on purpose: the enumerable surface is the JSON.stringify/`{...error}` surface, and
    // `paths` is boundary metadata — it must never ride into a `--json` envelope or an MCP payload.
    Object.defineProperty(this, "paths", {
      value: (options?.paths ?? []).map((one) =>
        typeof one === "string" ? { resolved: one } : one,
      ),
      enumerable: false,
    });
  }
}
