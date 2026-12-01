// This layer owns: the minimal subscribable state container. Only three methods —
// `get`/`dispatch`/`subscribe`; `subscribe` returns the unsubscribe function immediately, and
// **identical references are never notified** (the reducer already guarantees "unchanged → same
// state returned").

import type { ReaderIntent, ReaderState } from "./state.ts";
import { reduce } from "./state.ts";

export interface Store {
  readonly get: () => ReaderState;
  readonly dispatch: (intent: ReaderIntent) => void;
  readonly subscribe: (listener: (state: ReaderState) => void) => () => void;
}

export const createStore = (initial: ReaderState): Store => {
  let state = initial;
  const listeners = new Set<(state: ReaderState) => void>();

  const dispatch = (intent: ReaderIntent): void => {
    const next = reduce(state, intent);
    if (next === state) return;
    state = next;
    for (const listener of [...listeners]) listener(state);
  };

  const subscribe = (listener: (state: ReaderState) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  return { get: () => state, dispatch, subscribe };
};
