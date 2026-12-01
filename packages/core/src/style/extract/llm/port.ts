// This layer: the LLM side's shapes and hard caps sent to the model; no implementation, no network (real calls live in the CLI-side adapter).

/**
 * The full capability surface of "one completion": core depends only on this interface, implemented with
 * `fetch` on the CLI side. Placing it here also keeps `fetch` out of core — this package is pure functions
 * and data; networking is the adapter's job.
 */
export interface LlmPort {
  /** Returns **the whole response body text** (untrimmed body); parsing belongs to `suggestionsOf` — the port doesn't interpret content. */
  readonly complete: (prompt: string) => Promise<string>;
}

/**
 * The corpus cap sent to the model (bytes): the excess is truncated with a `corpus/too_long` recorded in
 * `dropped`. Same order of magnitude as the request's `max_tokens: 2048` — keeps one long document from
 * blowing a single call into a fortune.
 */
export const PROMPT_MAX_CORPUS_BYTES = 64 * 1024;
