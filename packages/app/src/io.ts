// This layer owns: the browser-side IO contract (types only, no implementation); `main.ts`
// provides the real `fetch` implementation, and tests may substitute it.
// A separate file exists to break the `main.ts ↔ wiring.ts` circular dependency
// (depcruise `no-circular`).

export interface AppIo {
  readonly text: (path: string) => Promise<string>;
  readonly json: <T>(path: string, guard: (value: unknown) => value is T) => Promise<T>;
  /** Write requests (annotation submit / undo); when absent, write operations fail loudly rather than silently succeeding. */
  readonly post?: <T>(
    path: string,
    body: Readonly<Record<string, unknown>>,
    guard: (value: unknown) => value is T,
  ) => Promise<T>;
}

/** Success response shape of `POST /api/doc/<id>/undo` and `POST .../annotations`. */
export interface RevisionResponse {
  readonly revision: string;
}
