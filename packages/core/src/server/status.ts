// This layer: the single frozen-error-code → HTTP-status mapping; doesn't generate messages, doesn't judge auth.

import type { HrErrorCode } from "../hr-error";

/** Codes the server **throws**; `anchor_lost` is the client's "anchor invalidated" reason — the server never throws it.
 *  `llm_failure` / `file_exists` are only thrown by CLI-side style extraction (extraction doesn't go over HTTP), so they don't enter this table either;
 *  `empty_document` likewise is only thrown by `hr export print` at the local rendering layer;
 *  the four Chrome codes all belong to CLI-side local rendering (launch/timeout/empty output) — the HTTP layer never throws them;
 *  the two template codes are only thrown by CLI/MCP-side template operations — the HTTP layer has no template route.
 */
export type ServerCode = Exclude<
  HrErrorCode,
  | "anchor_lost"
  | "llm_failure"
  | "file_exists"
  | "empty_document"
  | "chrome_missing"
  | "chrome_failed"
  | "render_timeout"
  | "render_empty"
  | "unknown_template"
  | "invalid_template"
  // Native-host capture codes: `hr native-host`/`install-browser-host` and the capture writer
  // only — the HTTP layer has no native-messaging route.
  | "too_large"
  | "not_configured"
  | "unknown_origin"
  | "unknown_type"
>;

/** Client-only codes: the HTTP layer never throws them and never assigns them a status. */
const CLIENT_ONLY_CODES: ReadonlySet<HrErrorCode> = new Set<HrErrorCode>([
  "anchor_lost",
  "llm_failure",
  "file_exists",
  "empty_document",
  "chrome_missing",
  "chrome_failed",
  "render_timeout",
  "render_empty",
  "unknown_template",
  "invalid_template",
  // Native-host capture codes: raised only by `hr native-host`/`install-browser-host` and the
  // capture writer — the HTTP daemon never throws them, so they get no status.
  "too_large",
  "not_configured",
  "unknown_origin",
  "unknown_type",
]);

/** Type guard: `Set.has` doesn't narrow the union, while `statusOf` / response bodies need the narrowed code. */
export const isServerCode = (code: HrErrorCode): code is ServerCode => !CLIENT_ONLY_CODES.has(code);

/** 4xx only for errors "the client can fix"; server-side failures are all 500 — don't dress infrastructure problems as input problems. */
const STATUS: Readonly<Record<ServerCode, number>> = {
  invalid_html: 400,
  no_article: 422,
  node_not_found: 404,
  invalid_selector: 400,
  invalid_document: 422,
  node_not_allowed: 400,
  invalid_max_bytes: 400,
  invalid_input: 400,
  content_model_conflict: 400,
  duplicate_id: 400,
  locked: 409,
  invalid_fragment: 400,
  forbidden_content: 400,
  path_outside_workspace: 403,
  not_a_file: 404,
  io_failure: 500,
  invalid_utf8: 500,
  undo_unavailable: 409,
  invalid_style: 400,
  unknown_style: 404,
  invalid_theme: 400,
  style_io_failure: 500,
  not_found: 404,
  invalid_request: 400,
  busy: 503,
  too_many_clients: 429,
  unauthorized: 401,
  forbidden_origin: 403,
  daemon_already_running: 409,
  invalid_payload: 400,
  nothing_to_undo: 409,
  // A document missing `data-hr-id` and the server port being taken are both "states fixable in one step", not wrongly-written requests.
  needs_normalize: 409,
  port_in_use: 409,
  // A stale block address is likewise a "fixable in one step" state: re-list for a fresh address, then retry.
  target_moved: 409,
};

export const statusOf = (code: ServerCode): number => STATUS[code];
