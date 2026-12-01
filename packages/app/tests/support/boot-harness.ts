// This layer owns: shared fixture for `boot` tests (fake Host / fake Sse / fake clock pump + counting store).
// Test files keep only the cases themselves, so the size gate (≤300 lines) and the function gate (≤40 lines) pass.

import type { BootDeps, OutlineResponse } from "../../src/boot.ts";
import type { KeyLike } from "../../src/keys.ts";
import type { SseEvent, SseHandlers } from "../../src/sse.ts";
import { initialState, type ReaderIntent, type ReaderState } from "../../src/state.ts";
import { createStore, type Store } from "../../src/store.ts";
import { captureUnhandled, createFakeHost, recordingStore, type FakeHost } from "./fake-host.ts";

export { captureUnhandled, recordingStore };
export type { ReaderState };
export type { BootDeps, ReaderIntent, SseEvent };

interface Counters {
  document: number;
  model: number;
  outline: number;
}

export interface Harness {
  readonly deps: BootDeps;
  readonly store: Store;
  readonly fake: FakeHost;
  readonly keyHandlers: ((event: KeyLike) => void)[];
  readonly selectCalls: { theme: string; current: string }[];
  readonly fetched: Counters;
  /** Queries and navigations seen by the search fake (`deps.search` is injected — sequence assertions go through it). */
  readonly searchAsked: string[];
  readonly navigated: { path: string; annotationId?: string }[];
  readonly closed: () => boolean;
  readonly keysBound: () => number;
  readonly emit: (event: SseEvent) => void;
  readonly type: (key: string) => void;
}

export const outlineOf = (): OutlineResponse => ({
  outline: { nodes: [{ id: "hr-a", level: 1, text: "一" }] },
});

interface Sink {
  readonly counters: Counters;
  readonly flags: { sseClosed: boolean; keys: number };
  readonly keys: ((event: KeyLike) => void)[];
  readonly selectCalls: { theme: string; current: string }[];
  readonly searchAsked: string[];
  readonly navigated: { path: string; annotationId?: string }[];
}

/** The three read interfaces each record a call; kept in one place rather than piling three blocks inside `transportOf`. */
const fetchTripleOf = (
  counters: Counters,
): Pick<BootDeps, "fetchDocument" | "fetchModel" | "fetchOutline"> => ({
  fetchDocument: () => {
    counters.document += 1;
    return Promise.resolve("<p>二</p>");
  },
  fetchModel: () => {
    counters.model += 1;
    return Promise.resolve({ revision: "r1", model: { children: [{ id: "hr-a" }, {}] } });
  },
  fetchOutline: () => {
    counters.outline += 1;
    return Promise.resolve(outlineOf());
  },
});

/** The three dependency groups — SSE/theme/IO — are independent; `harnessOf` only assembles them. */
const transportOf = (
  sink: Sink,
  styleOk: boolean,
): Pick<
  BootDeps,
  "openSse" | "style" | "keySource" | "fetchDocument" | "fetchModel" | "fetchOutline"
> => ({
  openSse: () => ({
    start: () => undefined,
    close: () => {
      sink.flags.sseClosed = true;
    },
  }),
  style: {
    select: (theme, current) => {
      sink.selectCalls.push({ theme, current });
      return Promise.resolve(
        styleOk
          ? { status: "applied", id: theme }
          : { status: "failed", id: theme, message: "load failed" },
      );
    },
  },
  keySource: (handler) => {
    sink.flags.keys += 1;
    sink.keys.push(handler);
    return () => {
      sink.flags.keys -= 1;
    };
  },
  ...fetchTripleOf(sink.counters),
});

const composeDeps = (
  fake: FakeHost,
  store: Store,
  transport: Pick<
    BootDeps,
    "openSse" | "style" | "keySource" | "fetchDocument" | "fetchModel" | "fetchOutline"
  >,
  handlersRef: { current?: SseHandlers },
  sink: Sink,
): BootDeps => ({
  host: fake.host,
  store,
  search: {
    fetch: (query) => {
      sink.searchAsked.push(query);
      return Promise.resolve({
        results: [],
        total: 0,
        combine: "and" as const,
        truncated: false,
        diagnostics: [],
      });
    },
    navigate: (path, annotationId) => {
      sink.navigated.push(annotationId === undefined ? { path } : { path, annotationId });
    },
  },
  openSse: (next) => {
    handlersRef.current = next;
    return transport.openSse(next);
  },
  style: transport.style,
  documentHtml: "<p>一</p>",
  themes: ["atelier-editorial"],
  fetchDocument: transport.fetchDocument,
  fetchModel: transport.fetchModel,
  fetchOutline: transport.fetchOutline,
  keySource: transport.keySource,
});

export const harnessOf = (styleOk: boolean): Harness => {
  const fake = createFakeHost();
  const store = createStore({ ...initialState("doc.html", "atelier-editorial"), blocks: ["hr-a"] });
  const sink: Sink = {
    counters: { document: 0, model: 0, outline: 0 },
    flags: { sseClosed: false, keys: 0 },
    keys: [],
    selectCalls: [],
    searchAsked: [],
    navigated: [],
  };
  const handlersRef: { current?: SseHandlers } = {};
  const deps = composeDeps(fake, store, transportOf(sink, styleOk), handlersRef, sink);
  return {
    deps,
    store,
    fake,
    keyHandlers: sink.keys,
    selectCalls: sink.selectCalls,
    fetched: sink.counters,
    searchAsked: sink.searchAsked,
    navigated: sink.navigated,
    closed: () => sink.flags.sseClosed,
    keysBound: () => sink.flags.keys,
    emit: (event) => {
      handlersRef.current?.onEvent(event);
    },
    type: (key) => {
      for (const handler of sink.keys) handler({ key });
    },
  };
};

/** Wraps `createStore` in one layer: records `subscribe` calls and whether the returned unbinder was invoked. */
export const countingStore = (
  inner: Store,
): { store: Store; counts: { subscribe: number; off: number } } => {
  const counts = { subscribe: 0, off: 0 };
  return {
    counts,
    store: {
      get: () => inner.get(),
      dispatch: (intent) => {
        inner.dispatch(intent);
      },
      subscribe: (listener) => {
        counts.subscribe += 1;
        const off = inner.subscribe(listener);
        return () => {
          counts.off += 1;
          off();
        };
      },
    },
  };
};

export const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
};

export const blocksOf = (state: ReaderState): readonly string[] => state.blocks;
