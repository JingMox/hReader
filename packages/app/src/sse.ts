// This layer owns: the SSE connection lifecycle — exponential backoff (1s base ×2, 30s cap, ±20%
// jitter), reset on reconnect, "stale revision dropped", and named events
// (`doc.changed`/`library.changed`).
// `EventSource` is injectable; all pure logic lives in the callbacks.

import { isRecord, stringOf } from "./guard.ts";
import type { ConnState } from "./state.ts";

export interface MessageEventLike {
  readonly data: string;
  /** The frame's `id:` header: browsers always provide it (empty string when the frame has no `id:`); test-built events may omit it. */
  readonly lastEventId?: string;
}

export interface SourceLike {
  readonly addEventListener: (type: string, listener: (event: MessageEventLike) => void) => void;
  readonly close: () => void;
  readonly setOpen: (listener: () => void) => void;
  readonly setError: (listener: () => void) => void;
}

export interface SseEvent {
  readonly id: number;
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** Named events the server may send; `message` is the fallback (for implementations without an
 *  `event:` line). `permissions.changed` only counts as "heard" once registered here: EventSource
 *  only dispatches named events that are being listened to. */
const NAMED = [
  "doc.changed",
  "doc.reloaded",
  "library.changed",
  "permissions.changed",
  "doc.annotations",
  "doc.meta",
] as const;

interface SseDeps {
  readonly open: (url: string) => SourceLike;
  readonly schedule: (ms: number, run: () => void) => () => void;
  readonly random: () => number;
}

export interface SseHandlers {
  readonly onEvent: (event: SseEvent) => void;
  readonly onState: (state: ConnState) => void;
}

export interface Sse {
  readonly start: () => void;
  readonly close: () => void;
}

const BASE_MS = 1_000;
const CAP_MS = 30_000;
const JITTER = 0.2;

const backoffOf = (attempt: number, random: () => number): number => {
  const raw = Math.min(CAP_MS, BASE_MS * 2 ** Math.max(0, attempt - 1));
  return Math.round(raw * (1 - JITTER + random() * JITTER * 2));
};

/** The frame id is a decimal string; `>=` drops replayed/out-of-order old frames (`""` counts as 0 — "no frame seen yet"). */
const isStale = (lastEventId: string, id: number): boolean => Number(lastEventId) >= id;

/** The payload keeps only a shallow copy of the `payload` level; `id`/`type` come from the frame. */
const payloadOf = (raw: string): Readonly<Record<string, unknown>> | undefined => {
  try {
    const value: unknown = JSON.parse(raw);
    return isRecord(value) ? { ...value } : undefined;
  } catch {
    return undefined;
  }
};

interface Ctl {
  source: SourceLike | undefined;
  cancel: (() => void) | undefined;
  attempt: number;
  closed: boolean;
  /** The previous frame's `id:` header (raw string): `0` and `""` are different states — must not be collapsed into a number. */
  lastEventId: string;
}

const deliverOf =
  (ctl: Ctl, handlers: SseHandlers, named: string) =>
  (event: MessageEventLike): void => {
    const frameId = event.lastEventId ?? "";
    const id = Number(frameId);
    const body = payloadOf(event.data);
    if (body === undefined) return;
    if (Number.isNaN(id)) return;
    if (isStale(ctl.lastEventId, id)) return;
    ctl.lastEventId = frameId;
    handlers.onEvent({
      id,
      type: named === "message" ? (stringOf(body["type"]) ?? named) : named,
      payload: body,
    });
  };

const connectOf = (ctl: Ctl, url: string, deps: SseDeps, handlers: SseHandlers): (() => void) => {
  return () => {
    const opened = deps.open(url);
    ctl.source = opened;
    opened.setOpen(() => {
      ctl.attempt = 0;
      ctl.cancel?.(); // Reconnect succeeded: clear the pending backoff timer
      ctl.cancel = undefined;
      handlers.onState("live");
    });
    opened.setError(() => {
      opened.close();
      if (ctl.closed) return;
      ctl.attempt += 1;
      handlers.onState("reconnecting");
      ctl.cancel?.(); // No stacked timers: cancel the old one before scheduling the new
      ctl.cancel = deps.schedule(backoffOf(ctl.attempt, deps.random), () => {
        if (!ctl.closed) connectOf(ctl, url, deps, handlers)();
      });
    });
    opened.addEventListener("message", deliverOf(ctl, handlers, "message"));
    for (const named of NAMED) {
      opened.addEventListener(named, deliverOf(ctl, handlers, named));
    }
  };
};

export const createSse = (url: string, deps: SseDeps, handlers: SseHandlers): Sse => {
  const ctl: Ctl = {
    source: undefined,
    cancel: undefined,
    attempt: 0,
    closed: false,
    lastEventId: "",
  };

  return {
    start: () => {
      ctl.closed = false;
      handlers.onState("connecting");
      connectOf(ctl, url, deps, handlers)();
    },
    close: () => {
      ctl.closed = true;
      ctl.cancel?.();
      ctl.cancel = undefined;
      ctl.source?.close();
      handlers.onState("offline");
    },
  };
};
