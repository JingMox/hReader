// This layer: the SSE client table + heartbeat + `Last-Event-ID` catch-up orchestration; the event ring and frame format live in `event-ring.ts`.

import type { ServerResponse } from "node:http";

import { HrError } from "../hr-error";
import type { SseEvent } from "./contracts";
import {
  createEventRing,
  frameOf,
  KEEP_ALIVE_FRAME,
  READY_FRAME,
  resetFrameOf,
  type EventRing,
} from "./event-ring";

const HEARTBEAT_MS = 30_000;
/** First frame is a comment: a proxy/browser can confirm "stream established" on the first byte — no waiting for the first event. */
export const CONNECT_COMMENT = ": ready\n\n";
/** Tell the client how long to retry when the table is full: closing the connection without a retry interval makes clients reconnect instantly and fill the table worse. */
export const RETRY_AFTER_MS = 2_000;
export const MAX_CLIENTS = 64;

export interface Hub {
  readonly addClient: (res: ServerResponse, lastEventId: string | undefined) => number;
  readonly removeClient: (id: number) => void;
  readonly publish: (type: string, payload: Readonly<Record<string, unknown>>) => SseEvent;
  readonly clientCount: number;
  readonly ring: EventRing;
  readonly close: () => void;
}

interface HubInput {
  readonly ring: EventRing;
  readonly heartbeatMs?: number;
  /** Diagnostic outlet for replaced/truncated frame heads; dropped by default. */
  readonly diagnose?: (message: string) => void;
}

const lastIdOf = (raw: string): number => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 0;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 0) return 0;
  return value;
};

/** Write the header then flush: without flush a proxy buffers until the first event and the client never sees `ready`. */
const openStream = (res: ServerResponse): void => {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "x-accel-buffering": "no",
    "x-content-type-options": "nosniff",
  });
  res.flushHeaders();
  res.write(CONNECT_COMMENT);
  res.write(READY_FRAME);
};

/** When events were trimmed during a disconnect, send `reset` first, then replay everything in the ring (missing means "client must full-page refresh"). */
/** Catch-up only with an explicit `Last-Event-ID`: replaying the whole ring to a new connection would present startup-time old events as "just happened". */
const backfill = (
  res: ServerResponse,
  ring: EventRing,
  lastEventId: string | undefined,
  note: ((message: string) => void) | undefined,
): void => {
  if (lastEventId === undefined) return;
  const lookup = ring.since(lastIdOf(lastEventId));
  if (!lookup.hit) res.write(resetFrameOf(note));
  for (const event of lookup.events) res.write(frameOf(event, note));
};

interface ClientTable {
  readonly map: Map<number, ServerResponse>;
  readonly take: () => number;
}

const addClientOf =
  (input: HubInput, table: ClientTable): Hub["addClient"] =>
  (res, lastEventId) => {
    if (table.map.size >= MAX_CLIENTS) {
      // A 429 must close the connection itself: handing it to the upper layer's `res.end()` may leave the body unflushed (client sees an empty 429).
      res.writeHead(429, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
        "retry-after": String(RETRY_AFTER_MS / 1_000),
      });
      res.end(
        JSON.stringify({
          code: "too_many_clients",
          message: `SSE 客户端已满（上限 ${String(MAX_CLIENTS)}）`,
          retryAfterMs: RETRY_AFTER_MS,
        }),
      );
      throw new HrError("too_many_clients", `SSE 客户端已满（上限 ${String(MAX_CLIENTS)}）`);
    }
    openStream(res);
    backfill(res, input.ring, lastEventId, input.diagnose);
    const id = table.take();
    table.map.set(id, res);
    res.on("close", () => {
      table.map.delete(id);
    });
    return id;
  };

export const createHub = (input: HubInput): Hub => {
  const map = new Map<number, ServerResponse>();
  let next = 1;
  const table: ClientTable = {
    map,
    take: () => {
      const id = next;
      next += 1;
      return id;
    },
  };
  const heartbeat = setInterval(() => {
    for (const res of map.values()) res.write(KEEP_ALIVE_FRAME);
  }, input.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref();
  return {
    addClient: addClientOf(input, table),
    removeClient: (id) => {
      map.delete(id);
    },
    publish: (type, payload) => {
      const event = input.ring.push(type, payload);
      for (const res of map.values()) res.write(frameOf(event, input.diagnose));
      return event;
    },
    get clientCount() {
      return map.size;
    },
    ring: input.ring,
    close: () => {
      clearInterval(heartbeat);
      for (const res of map.values()) res.end();
      map.clear();
    },
  };
};

export const createServerHub = (diagnose?: (message: string) => void): Hub =>
  createHub({ ring: createEventRing(256), ...(diagnose === undefined ? {} : { diagnose }) });
