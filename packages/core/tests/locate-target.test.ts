// This layer owns one `locateTarget` contract: **internal errors do not masquerade as user errors**.
// Of the two hops only `invalid_selector`/`node_not_found` count as "this hop did not parse" and
// may be retried; any other `HrError` means something outside locating went wrong and must be
// rethrown as-is — it must not be rewritten into `node_not_found`/`invalid_selector`, which would
// make the user think their selector was wrong. One pin per hop (the two hops are two independent
// try/catch blocks).
//
// Why these two still need mocks: no real input can produce a non-retryable internal error. On
// the real chain `parseSelector` only throws `invalid_selector` and `resolveSelector` only throws
// `invalid_selector`/`node_not_found` — all retryable — so the promise above can never be reached
// on a real chain; only a resolveSelector stub that throws an internal error reaches it.
// The real chain (every success and refusal path a user really walks) lives in
// `locate-real-chain.test.ts`; this file does not repeat it.
//
// Assertions pin user-visible things: the thrown `code` and the `message` verbatim (the message
// reaches the user via reportFailure), and how many hops actually ran (rethrowing as-is = stop on
// the spot, no next hop).

import { beforeEach, describe, expect, it, vi } from "vitest";

import { parseHtml } from "../src/html/parse";
import { HrError } from "../src/hr-error";
import { locateTarget } from "../src/ops/locate";

interface MockState {
  /** The string actually fed to `resolveSelector` on each hop, in call order. */
  sources: string[];
  /** What each hop should throw, aligned with `sources` in call order. */
  throws: unknown[];
}

const state = vi.hoisted((): MockState => ({ sources: [], throws: [] }));

// Let the grammar layer pass everything, pushing all failures onto the `resolveSelector` hop:
// only then does each hop hit its own stub, and only then can `state.sources` tell exactly which
// hop threw.
vi.mock("../src/ops/read-node/selector", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, parseSelector: () => ({ kind: "tag", tag: "p" }) };
});

vi.mock("../src/ops/read-node/resolve", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    resolveSelector: (_root: unknown, _selector: unknown, source: string): never => {
      state.sources.push(source);
      throw state.throws[state.sources.length - 1];
    },
  };
});

const parsed = parseHtml(
  '<!doctype html><html><body><article data-hr-id="hr-a"><p data-hr-id="hr-b">正文</p></article></body></html>',
);

const failureOf = (target: string): HrError => {
  try {
    locateTarget(parsed, target);
  } catch (error: unknown) {
    if (error instanceof HrError) return error;
    throw error;
  }
  throw new Error("expected locate to fail, but it succeeded");
};

beforeEach(() => {
  state.sources = [];
  state.throws = [];
});

describe("locateTarget · first hop throws a non-retryable HrError", () => {
  it("should rethrow the first hop's HrError verbatim instead of retrying", () => {
    state.throws = [new HrError("invalid_html", "parser internal state broke")];

    const failed = failureOf("hr-x");

    expect(failed.code).toBe("invalid_html");
    expect(failed.message).toBe("parser internal state broke");
    // Stops on the spot: there is no second hop.
    expect(state.sources).toEqual(["hr-x"]);
  });
});

describe("locateTarget · second hop throws a non-retryable HrError", () => {
  it("should rethrow the second hop's HrError verbatim instead of reporting a user error", () => {
    state.throws = [
      new HrError("invalid_selector", "not a valid selector"),
      new HrError("duplicate_id", "two elements share one id in the document"),
    ];

    const failed = failureOf("hr-x");

    // The first hop is retryable (the selector failed to parse) → the second hop runs; its
    // internal error is rethrown as-is, never rewritten into "no node with id hr-x".
    expect(failed.code).toBe("duplicate_id");
    expect(failed.message).toBe("two elements share one id in the document");
    expect(state.sources).toEqual(["hr-x", '[data-hr-id="hr-x"]']);
  });
});
