// This layer: framing caps and the three timeout values; timing itself is left to Node (`headersTimeout`/`requestTimeout`/`keepAliveTimeout`).

import type { ServerOptions, Timeouts } from "./contracts";

/** Header-block cap 16 KiB; the body cap is in `body.ts` (1 MiB); the whole is backstopped by `requestTimeout`. */
export const MAX_HEADER_BYTES = 16 * 1024;

const DEFAULT_TIMEOUTS: Timeouts = { headersMs: 10_000, bodyMs: 10_000, idleMs: 30_000 };

export const timeoutsOf = (options: ServerOptions): Timeouts => ({
  headersMs: options.timeouts?.headersMs ?? DEFAULT_TIMEOUTS.headersMs,
  bodyMs: options.timeouts?.bodyMs ?? DEFAULT_TIMEOUTS.bodyMs,
  idleMs: options.timeouts?.idleMs ?? DEFAULT_TIMEOUTS.idleMs,
});
