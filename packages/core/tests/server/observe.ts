// Observable waits for the unit-level rigs. Instead of polling counters or
// sleeping "long enough" for an async chain, these helpers wait on the thing
// itself: a mount attach resolves the moment the runtime calls the injected
// `watch`, and a ring event resolves inside `push` — both promise edges, no
// wall-clock guesses.

import type { SseEvent } from "../../src/server/contracts";
import type { EventRing } from "../../src/server/event-ring";
import type { WatchFn } from "../../src/server/watcher";

/** One watch mount the runtime asked for, with the `emit` channel the source would call. */
export interface MountedWatch {
  readonly dir: string;
  readonly recursive: boolean;
  readonly emit: (event: string, name: string | undefined) => void;
}

/**
 * Records every mount the runtime requests. `whenMounted(ready)` resolves on
 * the attach that makes `ready` true (checked synchronously at each mount, so
 * the wait is an event edge, never a poll).
 */
export const mountLog = (
  handleOf: (dir: string) => ReturnType<WatchFn>,
): {
  readonly watch: WatchFn;
  readonly mounts: MountedWatch[];
  readonly whenMounted: (ready: (mounts: readonly MountedWatch[]) => boolean) => Promise<void>;
} => {
  const mounts: MountedWatch[] = [];
  const waiters: { ready: (mounts: readonly MountedWatch[]) => boolean; resolve: () => void }[] =
    [];
  const flush = (): void => {
    for (const waiter of waiters.splice(0)) {
      if (waiter.ready(mounts)) waiter.resolve();
      else waiters.push(waiter);
    }
  };
  return {
    mounts,
    watch: (dir, emit, options) => {
      mounts.push({ dir, recursive: options.recursive, emit });
      flush();
      return handleOf(dir);
    },
    whenMounted: (ready) => {
      if (ready(mounts)) return Promise.resolve();
      return new Promise((resolve) => {
        waiters.push({ ready, resolve });
      });
    },
  };
};

export interface RingTap {
  /**
   * The ring to hand to `createHub`: every push first lands in the underlying
   * ring, then resolves matching `next` waiters — so no event is ever missed.
   */
  readonly ring: EventRing;
  /**
   * Resolves with the first event matching `match` at id > `since` (history is
   * scanned synchronously first, then live pushes — registration and the scan
   * share one turn, so nothing can land between them). Rejects at `deadlineMs`
   * with the event listing, so a missed match reports itself instead of riding
   * vitest's bare `Test timed out`.
   */
  readonly next: (
    match: (event: SseEvent) => boolean,
    options?: { readonly since?: number; readonly deadlineMs?: number },
  ) => Promise<SseEvent>;
}

export const tapRing = (ring: EventRing): RingTap => {
  interface Waiter {
    readonly match: (event: SseEvent) => boolean;
    readonly since: number;
    readonly resolve: (event: SseEvent) => void;
  }
  const waiters: Waiter[] = [];
  return {
    next: (match, options = {}) =>
      new Promise<SseEvent>((resolve, reject) => {
        const since = options.since ?? 0;
        const hit = ring.since(since).events.find((event) => match(event));
        if (hit !== undefined) {
          resolve(hit);
          return;
        }
        const deadlineMs = options.deadlineMs ?? 3_000;
        const waiter: Waiter = {
          match,
          since,
          resolve: (event) => {
            clearTimeout(timer);
            resolve(event);
          },
        };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          const listing = ring
            .since(since)
            .events.map((event) => `${String(event.id)}:${event.type}`)
            .join(", ");
          reject(
            new Error(
              `no ring event matched within ${String(deadlineMs)}ms after id ${String(since)}; events: [${listing}]`,
            ),
          );
        }, deadlineMs);
        waiters.push(waiter);
      }),
    ring: {
      push: (type, payload) => {
        const event = ring.push(type, payload);
        for (const waiter of waiters.splice(0)) {
          if (event.id > waiter.since && waiter.match(event)) waiter.resolve(event);
          else waiters.push(waiter);
        }
        return event;
      },
      since: (lastId) => ring.since(lastId),
      newest: () => ring.newest(),
    },
  };
};
