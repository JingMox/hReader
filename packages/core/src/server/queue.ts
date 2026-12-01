// This layer: in-process per-document serial queue; cross-process mutual exclusion still belongs to the file lock — this neither replaces it nor changes its semantics.

import { resolve } from "node:path";

/** The `Map` stores "a signal that the last task on this key finished", not the task itself. */
const tails = new Map<string, Promise<void>>();

/**
 * `\0` can't appear in a path or docId, so the two segments can't form an ambiguous key; `repo` is given
 * by the caller as a startup-time realpath'd root (the CLI does it) — here it's only pure-string
 * normalization, no disk on the hot path.
 */
export const docQueueKey = (repo: string, docId: string): string => `${resolve(repo)}\0${docId}`;

/** Success and failure both release the next order: the chain tail only watches "finished", so both arms use the same callback. */
const settled = (): undefined => undefined;

/**
 * Queue first, then take the file lock: same-document concurrency parks in memory instead of open/reading
 * the lock file every `LOCK_RETRY_MS`. A failed task must still release the next one (the `then`'s two arms
 * share a callback), otherwise one failure would weld the queue shut.
 */
export const withDocQueue = <T>(key: string, work: () => Promise<T>): Promise<T> => {
  const previous = tails.get(key);
  const result = (previous ?? Promise.resolve()).then(() => work());
  const tail = result.then(settled, settled);
  tails.set(key, tail);
  return result.finally(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
};
