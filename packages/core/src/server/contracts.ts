// This layer: the server's bare types (options, daemon record, SSE events, HTTP reply plans); no logic, no IO.
// The diff response body drops `originNodeId` and `reason` — the app side reads neither,
// and `degraded` + `degradedReason` already say "degraded or not, and why".

import type { DiffResult } from "../annotations/diff";

/** All three timeouts are overridable via `timeouts` (tests pass 50 ms instead of really waiting 10 seconds). */
export interface Timeouts {
  readonly headersMs: number;
  readonly bodyMs: number;
  readonly idleMs: number;
}

/**
 * One thumbnail generation request: the route resolves the target and hashes
 * the bytes; the renderer owns source building, the queue and the cache.
 */
export interface ThumbRequest {
  /** The document's resolved absolute path (inside the workspace). */
  readonly path: string;
  /** `sha256` of the document's current bytes — the cache key and the etag. */
  readonly hash: string;
}

/** Produces the PNG bytes for one request; throws the pipeline's `HrError`s (`chrome_missing`, `render_timeout`, …). */
export type ThumbRender = (request: ThumbRequest) => Promise<Uint8Array>;

export interface ServerOptions {
  /** The workspace's real path: all docIds resolve relative to it; out-of-bounds is uniformly 403. */
  readonly workspace: string;
  /** `0` means let the system assign; `startServer` returns the real port. */
  readonly port: number;
  /** Parent directory of `~/.hreader/daemon.json`. */
  readonly home: string;
  /** The document being opened (workspace-relative path): `/api/events`' default target. */
  readonly docId: string;
  /** Build-artifact directory (`index.html` + `assets/`): `GET /`, `GET /assets/*` read from here; default is CLI-supplied `packages/app/dist`. */
  readonly appDir?: string;
  /** `--allow-host`'s wholesale replacement value; defaults to the two loopback spellings (`127.0.0.1:<port>`/`localhost:<port>`). */
  readonly allowHosts?: readonly string[];
  /** Diagnostic outlet (replaced frame heads, internal error details); dropped by default, wired to stderr by the CLI under `--debug`. */
  readonly diagnose?: (message: string) => void;
  /** Header/body/idle timeout tiers; defaults 10 s / 10 s / 30 s. */
  readonly timeouts?: Partial<Timeouts>;
  /**
   * Injected thumbnail generator (`GET /api/doc/<docId>/thumb`): the CLI wires
   * the Chrome export pipeline — core never imports cli. `undefined` = no
   * renderer on this server; the route answers the export pipeline's
   * no-Chrome code instead of producing pixels.
   */
  readonly thumb?: ThumbRender;
}

export interface SseEvent {
  readonly id: number;
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

/**
 * `GET /api/doc/<docId>/notes/<anId>/diff`'s response body.
 * `nodeId` is that block's real id in the **current document** (differs from the annotation record's old id
 * when re-identification succeeded).
 */
export interface AnnotationDiffBody {
  /** Lets the client discard a stale diff (the response may arrive before `doc.changed`); **not yet used by the current app**. */
  readonly revision: string;
  readonly nodeId: string;
  /** `chunks`' rebuildable self-verification input (start): core-side tests cross-verify `rebuild(chunks)` against `after`, so `chunks` isn't sole evidence. */
  readonly before: string;
  /** `chunks`' rebuildable self-verification input (end): `before` + `chunks` must reproduce it verbatim. */
  readonly after: string;
  readonly chunks: DiffResult["chunks"];
  readonly degraded: boolean;
  readonly degradedReason?: string;
}

/** Handlers only produce data; socket writing and security headers are done uniformly by `server.ts` (which keeps handlers unit-testable). */
export interface Reply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | string;
}
