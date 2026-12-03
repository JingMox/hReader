import { describe, expect, it } from "vitest";

import { HrError } from "../src/index";
import type { HrErrorCode } from "../src/index";

// Single source of truth for the case table: a missing key in Record<HrErrorCode, true> is
// TS2741, caught by `pnpm typecheck` (single-root tsconfig.json, include covers
// packages/*/tests/**). Measured: deleting the locked key → exit 2.
const CODE_MATRIX: Record<HrErrorCode, true> = {
  invalid_html: true,
  no_article: true,
  node_not_found: true,
  invalid_selector: true,
  invalid_document: true,
  node_not_allowed: true,
  invalid_max_bytes: true,
  invalid_input: true,
  locked: true,
  invalid_fragment: true,
  forbidden_content: true,
  path_outside_workspace: true,
  not_a_file: true,
  io_failure: true,
  undo_unavailable: true,
  invalid_style: true,
  unknown_style: true,
  invalid_theme: true,
  style_io_failure: true,
  invalid_utf8: true,
  not_found: true,
  invalid_request: true,
  busy: true,
  too_many_clients: true,
  unauthorized: true,
  forbidden_origin: true,
  daemon_already_running: true,
  invalid_payload: true,
  nothing_to_undo: true,
  anchor_lost: true,
  llm_failure: true,
  file_exists: true,
  empty_document: true,
  chrome_missing: true,
  chrome_failed: true,
  render_timeout: true,
  render_empty: true,
  needs_normalize: true,
  port_in_use: true,
  // Fragment content model incompatible with the target container (list tail: same order as the
  // `HrErrorCode` declaration)
  content_model_conflict: true,
  // Two elements in the same document share one `data-hr-id`; the read/write entries exit 2 outright.
  duplicate_id: true,
  unknown_template: true,
  invalid_template: true,
  // A stale block address (no unique target by path or fingerprint) recovers by re-listing — exit 1.
  target_moved: true,
  // Native-host capture refusals: caps exceeded, host config absent/corrupt, origin outside the
  // allowlist, message type the protocol doesn't define — all exit 1.
  too_large: true,
  not_configured: true,
  unknown_origin: true,
  unknown_type: true,
};

function isHrErrorCode(value: string): value is HrErrorCode {
  return Object.hasOwn(CODE_MATRIX, value);
}

const ALL_CODES: HrErrorCode[] = Object.keys(CODE_MATRIX).filter(isHrErrorCode);

describe("HrError identity", () => {
  it("should be an Error subclass that is recognisable by instanceof", () => {
    const error = new HrError("no_article", "missing <article>");

    expect(error).toBeInstanceOf(HrError);
    expect(error).toBeInstanceOf(Error);
    expect(Object.getPrototypeOf(error)).toBe(HrError.prototype);
  });

  it("should expose the stable name HrError", () => {
    const error = new HrError("locked", "file is locked");

    expect(error.name).toBe("HrError");
    expect(error.toString()).toBe("HrError: file is locked");
  });

  it("should survive throw/catch with code discriminable via instanceof", () => {
    const thrown: unknown = (() => {
      try {
        throw new HrError("node_not_allowed", "refusing <script>");
      } catch (error: unknown) {
        return error;
      }
    })();

    expect(thrown).toBeInstanceOf(HrError);

    if (!(thrown instanceof HrError)) {
      throw new Error("unreachable: instanceof HrError already asserted");
    }

    expect(thrown.code).toBe("node_not_allowed");
    expect(thrown.message).toBe("refusing <script>");
  });
});

describe("HrError payload", () => {
  it("should keep the message verbatim, including empty and non-ASCII messages", () => {
    const messages = ["", "段落不存在", "emoji 🧱 & <script>", "line1\nline2"];

    for (const message of messages) {
      expect(new HrError("invalid_html", message).message).toBe(message);
    }
  });

  it.each(ALL_CODES)('should pass the code "%s" through unchanged', (code) => {
    expect(new HrError(code, "irrelevant").code).toBe(code);
  });

  it("should keep each instance's code independent", () => {
    const first = new HrError("node_not_found", "a");
    const second = new HrError("invalid_selector", "b");

    expect(first.code).toBe("node_not_found");
    expect(second.code).toBe("invalid_selector");
  });
});

describe("HrError cause passthrough", () => {
  it("should attach cause by identity when one is provided", () => {
    const cause = new RangeError("root cause");

    const error = new HrError("invalid_html", "parse failed", { cause });

    expect(error.cause).toBe(cause);
    expect("cause" in error).toBe(true);
  });

  it("should not define cause when options are omitted", () => {
    const error = new HrError("locked", "no options");

    expect("cause" in error).toBe(false);
    expect(error.cause).toBeUndefined();
  });

  it("should not define cause when options carry no cause key", () => {
    const error = new HrError("locked", "empty options", {});

    expect("cause" in error).toBe(false);
  });
});

describe("HrError observable surface", () => {
  it("should keep the enumerable surface to name/code/data (serialisable, no cause/stack)", () => {
    const error = new HrError("invalid_html", "serialisable", { cause: "deep" });

    // The enumerable surface is the JSON.stringify surface: `data` is the machine-readable side
    // (letting callers use `reason` to tell the two `invalid_selector` causes apart); nothing else
    // — message/cause/stack — may leak out.
    expect(Object.keys(error).sort()).toEqual(["code", "data", "name"]);
    expect(Object.prototype.propertyIsEnumerable.call(error, "message")).toBe(false);
    expect(Object.prototype.propertyIsEnumerable.call(error, "cause")).toBe(false);
  });

  it("should carry `data` through JSON and omit it when the caller gave none", () => {
    // The ambiguous message must be parseable by an agent: `reason/count/candidates` must appear
    // in the serialized result; codes without `data` (like plain node_not_found) must not grow
    // this key out of thin air.
    const withData = new HrError("invalid_selector", "ambiguous", {
      data: { reason: "ambiguous", count: 7, candidates: ["hr-a"] },
    });
    expect(JSON.parse(JSON.stringify(withData))).toEqual({
      code: "invalid_selector",
      data: { reason: "ambiguous", count: 7, candidates: ["hr-a"] },
      name: "HrError",
    });
    expect(JSON.parse(JSON.stringify(new HrError("node_not_found", "none")))).toEqual({
      code: "node_not_found",
      name: "HrError",
    });
  });
});
