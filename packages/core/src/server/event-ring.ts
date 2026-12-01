// This layer: the SSE event ring (monotonic ids + capacity trimming + `Last-Event-ID` lookup) and frame text; no sockets.

import type { SseEvent } from "./contracts";

export interface RingLookup {
  /** `false` = events during the disconnect were trimmed away — the client can only do a full-page refresh. */
  readonly hit: boolean;
  readonly events: readonly SseEvent[];
}

export interface EventRing {
  readonly push: (type: string, payload: Readonly<Record<string, unknown>>) => SseEvent;
  readonly since: (lastId: number) => RingLookup;
  readonly newest: () => number;
}

/**
 * The `ready` frame always uses `id: 0` (not in the ring): a client sending no `Last-Event-ID` starts
 * from scratch; a client sending 0 can still catch up on every event in the ring.
 */
export const createEventRing = (capacity: number): EventRing => {
  const events: SseEvent[] = [];
  let newest = 0;
  return {
    push: (type, payload) => {
      newest += 1;
      const event: SseEvent = Object.freeze({
        id: newest,
        type,
        payload: Object.freeze({ ...payload }),
      });
      if (events.length === capacity) events.shift();
      events.push(event);
      return event;
    },
    since: (lastId) => {
      if (lastId >= newest) return { hit: true, events: Object.freeze([]) };
      const oldest = events[0];
      if (oldest === undefined) return { hit: true, events: Object.freeze([]) };
      if (lastId + 1 < oldest.id) return { hit: false, events: Object.freeze([]) };
      return { hit: true, events: Object.freeze(events.filter((event) => event.id > lastId)) };
    },
    newest: () => newest,
  };
};

/**
 * Escaping for frame-head tokens (`id:`/`event:`): write `\` as `\\` first, then fold CR/LF into `-`.
 * Folding newlines without escaping backslashes lets a literal `\n` replay as a real newline (frame head
 * truncated, `Last-Event-ID` mismatched).
 */
export const frameTokenOf = (value: string, note?: (message: string) => void): string => {
  const escaped = value.replace(/\\/gu, "\\\\").replace(/[\r\n]/gu, "-");
  if (escaped !== value) note?.(`SSE 帧头含反斜杠/换行，已转义：${JSON.stringify(value)}`);
  return escaped;
};

/**
 * The `data:` line's type isn't worth escaping backslashes for: that layer is `JSON.stringify`'s job (it
 * preserves `\` as `\\`, decoding back to the original); here only real CR/LF fold into `-` with a
 * diagnostic — pre-escaping backslashes would deform the type on the client.
 */
const foldTypeToken = (value: string, note?: (message: string) => void): string => {
  if (!/[\r\n]/u.test(value)) return value;
  note?.(`SSE 载荷 type 含换行，已折叠：${JSON.stringify(value)}`);
  return value.replace(/[\r\n]/gu, "-");
};

const typeOf = (payload: Readonly<Record<string, unknown>>): string => String(payload["type"]);

const payloadLine = (
  payload: Readonly<Record<string, unknown>>,
  note?: (m: string) => void,
): string => JSON.stringify({ ...payload, type: foldTypeToken(typeOf(payload), note) });

export const READY_FRAME = 'retry: 2000\nid: 0\ndata: {"type":"ready"}\n\n';

export const KEEP_ALIVE_FRAME = ": keep-alive\n\n";

/** Letting a `type` already in the payload take precedence would give "event type" two sources; here only the event's own `type` counts. */
export const frameOf = (event: SseEvent, note?: (message: string) => void): string =>
  `id: ${frameTokenOf(String(event.id), note)}\ndata: ${payloadLine({ ...event.payload, type: event.type }, note)}\n\n`;

/** `reset` has no in-ring id (it isn't an event): only a data line is sent, still through the same escaping. */
export const resetFrameOf = (note?: (message: string) => void): string =>
  `data: ${payloadLine({ type: "reset", reason: "events_expired" }, note)}\n\n`;
