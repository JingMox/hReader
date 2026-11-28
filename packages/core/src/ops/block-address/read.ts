// This layer: read one leaf block by address — the block's outerHTML byte slice plus
// the same annotation/diagnostic surface `readNode` exposes for node-id reads.
// Reads work on ANY html (managed, normalizable or foreign): the address is the
// whole contract, so there is no document-class preflight here. Pure: no IO.

import { type Diagnostic, DIAGNOSTIC_SEVERITY } from "../../html/constants";
import { parseHtml } from "../../html/parse";
import { HrError } from "../../hr-error";
import { annotationsFor, metaFieldDiagnostics } from "../read-node/annotations";
import { identifierOf } from "../read-node/attrs";
import { DEFAULT_MAX_BYTES, MAX_BYTES_LIMIT } from "../read-node/constants";
import type { PendingAnnotation } from "../outline";
import { formatAddress } from "./blocks";
import { ADDRESS_LIMIT } from "./constants";
import { locateBlock } from "./resolve";

export interface ReadBlockResult {
  /** The block's outerHTML bytes — verbatim source, byte-budget-cut when `truncated`. */
  readonly html: string;
  readonly annotations: readonly PendingAnnotation[];
  readonly truncated: boolean;
  readonly diagnostics: readonly Diagnostic[];
  /**
   * The canonical address — the same spelling `listBlocks`/`hr_outline` minted.
   * A fingerprint-relocated input resolves to its new canonical form here.
   */
  readonly address: string;
}

// Same example as `apply.ts`'s address errors: one spelling across the two failure sites.
const ADDRESS_HINT = "css:body > p:nth-of-type(1)@ab12cd34";

/**
 * Failure copy mirrors `apply.ts`'s `locateError` — same wording, but the echo is
 * bounded: an over-limit address names the bound instead of being echoed verbatim.
 * (Under-limit malformed input still echoes — ≤ ~1KiB, which is the address format's
 * own bound, so the message can never grow unboundedly.)
 */
const addressError = (address: string, code: "target_moved" | "invalid_selector"): HrError =>
  code === "invalid_selector"
    ? new HrError(
        "invalid_selector",
        // Stryker disable next-line StringLiteral: the contract pins the code + data.reason, not the wording.
        address.length > ADDRESS_LIMIT
          ? `块地址过长（上限 ${String(ADDRESS_LIMIT)} 字符），期望形如 ${ADDRESS_HINT}`
          : `块地址无法解析：${JSON.stringify(address)}（期望形如 ${ADDRESS_HINT}）`,
        { data: { reason: "syntax" } },
      )
    : new HrError(
        "target_moved",
        // Stryker disable next-line StringLiteral: same — the contract pins the code, not the wording.
        `块地址已失效：${JSON.stringify(address)} —— 路径命中的块指纹已变（原块被原地编辑），或路径未命中块且全文找不到唯一的同指纹候选（被移动、删除或重复）；重新 list 取新地址`,
      );

const encoder = new TextEncoder();

/** Longest code-point prefix whose UTF-8 encoding fits `maxBytes` — surrogate pairs never split. */
const cutAtUtf8Bytes = (text: string, maxBytes: number): string => {
  const units = Array.from(text);
  let low = 0;
  let high = units.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    // equivalent — the binary search only walks ~17 prefixes; slice+encode per probe is cheap.
    // Stryker disable next-line ArithmeticOperator
    if (encoder.encode(units.slice(0, mid).join("")).length <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return units.slice(0, low).join("");
};

const truncatedBlock = (originalBytes: number, limit: number): Diagnostic => ({
  code: "truncated_output",
  severity: DIAGNOSTIC_SEVERITY.truncated_output,
  message: `（已截断：块原 ${String(originalBytes)} 字节 / 上限 ${String(limit)} 字节）`,
});

const assertMaxBytes = (maxBytes: number): void => {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_BYTES_LIMIT) {
    throw new HrError(
      "invalid_max_bytes",
      `maxBytes 必须是 (0, ${String(MAX_BYTES_LIMIT)}] 内的整数，收到 ${String(maxBytes)}`,
    );
  }
};

/**
 * Read a block by `css:<path>@<fingerprint>` address on any document:
 * resolve → slice the block's outerHTML bytes → fit the byte budget → attach the
 * same annotation/meta diagnostics a node-id read produces for the same element.
 * The returned `address` is canonical — pass it back to `hr patch --address`.
 */
export const readBlock = (
  html: string,
  address: string,
  maxBytes: number = DEFAULT_MAX_BYTES,
): ReadBlockResult => {
  assertMaxBytes(maxBytes);
  const parsed = parseHtml(html, { locations: true });
  const located = locateBlock(parsed, address, html);
  if (!located.ok) throw addressError(address, located.code);
  const { start, end } = located.entry.range;
  const outer = html.slice(start, end);
  const outerBytes = encoder.encode(outer).length;
  const fitted = outerBytes <= maxBytes ? outer : cutAtUtf8Bytes(outer, maxBytes);
  return {
    html: fitted,
    annotations: annotationsFor(parsed, identifierOf(located.entry.node)),
    truncated: fitted !== outer,
    diagnostics: [
      ...metaFieldDiagnostics(parsed),
      ...(outerBytes <= maxBytes ? [] : [truncatedBlock(outerBytes, maxBytes)]),
    ],
    address: formatAddress(located.entry),
  };
};
