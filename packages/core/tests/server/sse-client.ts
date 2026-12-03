// SSE test connection — frames split on blank lines, event-driven waiting,
// deadline diagnostics.
//
// The entries divide the work as follows:
// - `waitFor(n)`: use when the **frame count is known** (e.g. only the first
//   `ready` frame); it waits for "at least n frames" and does not care about
//   event names.
// - `waitForEvent(name)`: use when **waiting for a specific event** (e.g. a
//   5xx `error`) — never count frames for an event that may span several,
//   because `doc.error` / `library.changed` can interleave and frame counting
//   would bind a nondeterministic quantity into the case.
// - `waitForFrames(match, n)`: use when **waiting by event and content** (e.g.
//   "the second doc.annotations for doc.html"): unrelated events like a late
//   `library.changed` never move the counter, and ring ids never enter it.
// Both are driven by the socket's `data` event; the wait ceiling is
// `SSE_DEADLINE_MS`, and a timeout throws an error with a frame listing from
// this module — never left to vitest's `Test timed out`.
//
// Two clocks — do not mix them up:
// - `SSE_DEADLINE_MS` (3000) = **frame-wait ceiling**: must be strictly below
//   vitest's 5000ms default, or vitest reports `Test timed out` first and the
//   frame listing never prints.
// - `SOCKET_LIFE_MS` (60_000) = **socket-lifetime backstop**: last resort, not
//   a wait ceiling; it only guarantees a connection cannot hang forever. It
//   must be strictly greater than any per-test budget (currently 30_000), or a
//   dragged-out case races vitest to answer; `close()` clears it, so a
//   connection that outlives 3s is not killed by the frame-wait deadline.
//   Whether that clear really runs is asserted by `vi.getTimerCount()`'s delta
//   in `sse-v4.test.ts` (this module does not self-report counts).
//
// `Date.now()` is used only for diagnostic timestamps (subscription moment,
// frame-arrival offsets) and never asserted on (a sanctioned exception).

import { connect, type Socket } from "node:net";

/** SSE wait ceiling: strictly below vitest's 5000ms default, or vitest reports `Test timed out` first and harness's frame listing never prints. */
export const SSE_DEADLINE_MS = 3000;

/** Socket-lifetime backstop: last resort, decoupled from the frame-wait
 *  ceiling (a 3s `timeoutMs` will not destroy a live connection at 3s). Must
 *  be strictly greater than any per-test budget (currently `30_000` max), or a
 *  dragged-out case makes the two clocks race to answer. */
const SOCKET_LIFE_MS = 60_000;

export interface SseFrame {
  readonly id: number | undefined;
  readonly event: string;
  readonly data: string;
}

/** `connectSse` returns the socket and a disarm switch: the backstop timer uses `SOCKET_LIFE_MS`, and `close()` clears it so nothing else is hurt. */
const connectSse = (
  port: number,
  path: string,
  headers: Readonly<Record<string, string>>,
): { readonly socket: Socket; readonly disarm: () => void } => {
  const socket = connect({ host: "127.0.0.1", port });
  const destroyTimer = setTimeout(() => socket.destroy(), SOCKET_LIFE_MS);
  socket.setEncoding("utf8");
  const extra = Object.entries(headers)
    .map(([key, value]) => `${key}: ${value}\r\n`)
    .join("");
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${String(port)}\r\nAccept: text/event-stream\r\n${extra}Connection: keep-alive\r\n\r\n`,
  );
  return {
    socket,
    disarm: () => {
      clearTimeout(destroyTimer);
    },
  };
};

/** Consume all complete frames in the buffer, returning the partial remainder (comment frames are not events and do not count); arrival times go to `arrivals`. */
const pumpSse = (input: string, frames: SseFrame[], arrivals: number[]): string => {
  let buffer = input;
  let end = buffer.indexOf("\n\n");
  while (end >= 0) {
    const block = buffer.slice(0, end);
    if (block.includes("data:")) {
      frames.push(frameOfRaw(block));
      arrivals.push(Date.now());
    }
    buffer = buffer.slice(end + 2);
    end = buffer.indexOf("\n\n");
  }
  return buffer;
};

/** When a frame has no `event:` header, the type is the `type` field of the `data:` JSON (see event-ring.frameOf). */
const eventOf = (lines: readonly string[]): string => {
  const explicit = lines.find((line) => line.startsWith("event: "))?.slice(7);
  if (explicit !== undefined) return explicit;
  const data = lines.find((line) => line.startsWith("data: "))?.slice(6) ?? "";
  return /"type":"([^"]+)"/u.exec(data)?.[1] ?? "message";
};

const frameOfRaw = (raw: string): SseFrame => {
  const lines = raw.split("\n");
  const idLine = lines.find((line) => line.startsWith("id: "));
  return {
    id: idLine === undefined ? undefined : Number(idLine.slice(4)),
    event: eventOf(lines),
    data: lines.find((line) => line.startsWith("data: "))?.slice(6) ?? "",
  };
};

/** Timeout text: frame count, each frame's event and arrival offset, the subscription moment, the awaited subject, and a "did you pick the wrong event name" hint. */
const describeTimeout = (input: {
  readonly frames: readonly SseFrame[];
  readonly arrivals: readonly number[];
  readonly subscriptionAt: number;
  readonly subject: string;
  readonly deadlineMs: number;
}): string => {
  const { frames, arrivals, subscriptionAt, subject, deadlineMs } = input;
  const head = `SSE wait timed out: ${subject} never arrived (deadline ${String(deadlineMs)}ms, subscribed at ${new Date(subscriptionAt).toISOString()}, received ${String(frames.length)} frames)`;
  const detail = frames.map((frame, index) => {
    const at = arrivals[index] ?? subscriptionAt;
    return `  #${String(index + 1)} +${String(at - subscriptionAt)}ms event=${frame.event} id=${frame.id === undefined ? "none" : String(frame.id)} data=${frame.data}`;
  });
  const seen = [...new Set(frames.map((frame) => frame.event))].map(
    (event) => `but event=${event} was received`,
  );
  return [head, ...detail, ...seen].join("\n");
};

interface SseWaitContext {
  readonly frames: SseFrame[];
  readonly arrivals: number[];
  readonly subscriptionAt: number;
  readonly waiters: Set<() => void>;
  readonly isClosed: () => boolean;
  /** The close reason (`""` = explicit `close()`): lets the reject text say "why" on disconnect. */
  readonly closeReason: () => string;
}

interface SseConnection {
  readonly frames: SseFrame[];
  readonly waitFor: (count: number) => Promise<SseFrame[]>;
  readonly waitForEvent: (event: string, deadlineMs?: number) => Promise<SseFrame>;
  readonly waitForFrames: (
    match: (frame: SseFrame) => boolean,
    count: number,
    deadlineMs?: number,
  ) => Promise<SseFrame[]>;
  readonly close: () => void;
}

/** Reject at deadline (with the frame listing); socket data/close wakes `waiters` to retry. */
const waitUntil = <T extends SseFrame | SseFrame[]>(
  context: SseWaitContext,
  accept: () => T | undefined,
  subject: string,
  deadlineMs: number,
): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const done = (): void => {
      clearTimeout(timer);
      context.waiters.delete(settle);
    };
    const settle = (): void => {
      const hit = accept();
      if (hit !== undefined) {
        done();
        resolve(hit);
        return;
      }
      if (context.isClosed()) {
        done();
        const reason = context.closeReason();
        const why = reason === "" ? "" : ` (${reason})`;
        reject(
          new Error(
            `connection closed${why}: ${subject} never arrived (received ${String(context.frames.length)} frames)`,
          ),
        );
      }
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error(describeTimeout({ ...context, subject, deadlineMs })));
    }, deadlineMs);
    context.waiters.add(settle);
    settle();
  });

/** Build the wait entries: `waitFor` counts frames, `waitForEvent` matches event names, `waitForFrames` matches a predicate — the last two are how tests wait on event type and content without binding to frame order or ring ids. */
const waitersOf = (
  context: SseWaitContext,
  timeoutMs: number,
): {
  readonly waitFor: (count: number) => Promise<SseFrame[]>;
  readonly waitForEvent: (event: string, deadlineMs?: number) => Promise<SseFrame>;
  readonly waitForFrames: (
    match: (frame: SseFrame) => boolean,
    count: number,
    deadlineMs?: number,
  ) => Promise<SseFrame[]>;
} => ({
  waitFor: (count) =>
    waitUntil(
      context,
      () => (context.frames.length >= count ? context.frames : undefined),
      `frame #${String(count)}`,
      timeoutMs,
    ),
  waitForEvent: (event, deadlineMs = timeoutMs) =>
    waitUntil(
      context,
      () => context.frames.find((frame) => frame.event === event),
      `event=${event}`,
      deadlineMs,
    ),
  waitForFrames: (match, count, deadlineMs = timeoutMs) =>
    waitUntil(
      context,
      () => {
        const hits = context.frames.filter(match);
        return hits.length >= count ? hits : undefined;
      },
      `${String(count)} matching frames`,
      deadlineMs,
    ),
});

interface SseHandlers {
  readonly onChunk: (chunk: string) => void;
  readonly shutdown: (reason: string) => void;
}

/** The socket's three events: data feeds frames; error/close must speak for themselves, or a waiter would sit out the whole deadline before reporting "timeout", and a bare error would blow up the worker. */
const wireSse = (socket: Socket, handlers: SseHandlers): void => {
  socket.on("data", handlers.onChunk);
  socket.on("error", (error: Error) => {
    handlers.shutdown(`socket error: ${error.message}`);
  });
  socket.on("close", () => {
    handlers.shutdown("socket closed");
  });
};

interface SseLink extends SseHandlers {
  readonly frames: SseFrame[];
  readonly context: SseWaitContext;
}

/** Connection state + shutdown: the frame buffer, waiter table, and close reason are only mutated here (`shutdown` is idempotent: a `close` event after disconnect returns early). */
const createSseLink = (disarm: () => void): SseLink => {
  const frames: SseFrame[] = [];
  const arrivals: number[] = [];
  const subscriptionAt = Date.now();
  const waiters = new Set<() => void>();
  let buffer = "";
  let closed = false;
  let reason = "";
  const wake = (): void => {
    for (const waiter of [...waiters]) waiter();
  };
  const isClosed = (): boolean => closed;
  return {
    frames,
    context: {
      frames,
      arrivals,
      subscriptionAt,
      waiters,
      isClosed,
      closeReason: () => reason,
    },
    onChunk: (chunk: string) => {
      buffer = pumpSse(buffer + chunk, frames, arrivals);
      wake();
    },
    shutdown: (why: string) => {
      if (closed) return;
      closed = true;
      reason = why;
      disarm();
      wake();
    },
  };
};

/** One SSE connection: frames split on blank lines; nothing is received after `close()`, and any waiting waiter rejects immediately. */
export const openSse = (
  port: number,
  path: string,
  headers: Readonly<Record<string, string>> = {},
  timeoutMs = SSE_DEADLINE_MS,
): SseConnection => {
  const { socket, disarm } = connectSse(port, path, headers);
  const link = createSseLink(disarm);
  wireSse(socket, link);
  return {
    frames: link.frames,
    ...waitersOf(link.context, timeoutMs),
    close: () => {
      link.shutdown("");
      socket.destroy();
    },
  };
};
