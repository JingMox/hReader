// This layer: folding diagnostics under the 1024B cap (fold by same code, rate-limit by count, keep one truncation report); doesn't change message content.

import { type Diagnostic, DIAGNOSTIC_SEVERITY, type DiagnosticCode } from "../../html/constants";
import { OUTLINE_DIAGNOSTIC_BYTE_LIMIT, OUTLINE_DIAGNOSTIC_PER_CODE } from "./constants";

/** Diagnostics with the same `code` + same `message` fold into one; `count` keeps the real number. */
interface Entry {
  readonly code: DiagnosticCode;
  readonly message: string;
  readonly path: string | undefined;
  readonly count: number;
}

interface Selected {
  readonly list: readonly Diagnostic[];
  readonly omitted: number;
  /** Omitted diagnostics are counted per `code`: a bare total wouldn't show "which diagnostic class is broadly non-compliant". */
  readonly omittedByCode: ReadonlyMap<string, number>;
}

const encoder = new TextEncoder();

const bytesOf = (diagnostics: readonly Diagnostic[]): number =>
  encoder.encode(JSON.stringify(diagnostics)).length;

const keyOf = (diagnostic: Diagnostic): string =>
  [diagnostic.code, diagnostic.message].join("\u0000");

const fold = (diagnostics: readonly Diagnostic[]): readonly Entry[] => {
  const entries = new Map<string, Entry>();
  for (const diagnostic of diagnostics) {
    const key = keyOf(diagnostic);
    const existing = entries.get(key);
    entries.set(
      key,
      existing === undefined
        ? {
            code: diagnostic.code,
            message: diagnostic.message,
            path: diagnostic.path,
            count: 1,
          }
        : { ...existing, count: existing.count + 1 },
    );
  }
  return [...entries.values()];
};

const materialize = (entry: Entry): Diagnostic => {
  const message =
    entry.count > 1 ? `${entry.message}（同报文 ${String(entry.count)} 条）` : entry.message;
  return entry.path === undefined
    ? { code: entry.code, severity: DIAGNOSTIC_SEVERITY[entry.code], message }
    : { code: entry.code, severity: DIAGNOSTIC_SEVERITY[entry.code], message, path: entry.path };
};

const select = (entries: readonly Entry[], perCode: number): Selected => {
  const used = new Map<string, number>();
  const omittedByCode = new Map<string, number>();
  const list: Diagnostic[] = [];
  let omitted = 0;
  for (const entry of entries) {
    const taken = used.get(entry.code) ?? 0;
    if (taken < perCode) {
      used.set(entry.code, taken + 1);
      list.push(materialize(entry));
      continue;
    }
    omitted += entry.count;
    omittedByCode.set(entry.code, (omittedByCode.get(entry.code) ?? 0) + entry.count);
  }
  return { list, omitted, omittedByCode };
};

/** A single truncation report: covers the structure/text caps, how much the byte budget dropped, and how many diagnostics were omitted. */
const truncationOf = (selected: Selected, parts: readonly string[]): Diagnostic => {
  const detail = [...selected.omittedByCode]
    .map(([code, count]) => `${code} ${String(count)} 条`)
    .join("、");
  const pieces =
    selected.omitted > 0
      ? [...parts, `另有 ${String(selected.omitted)} 条诊断省略（${detail}）`]
      : [...parts];
  return {
    code: "outline_truncated",
    severity: DIAGNOSTIC_SEVERITY.outline_truncated,
    message: pieces.join("，"),
  };
};

const withTruncation = (selected: Selected, parts: readonly string[]): readonly Diagnostic[] =>
  parts.length === 0 && selected.omitted === 0
    ? selected.list
    : [...selected.list, truncationOf(selected, parts)];

const build = (
  entries: readonly Entry[],
  perCode: number,
  parts: readonly string[],
): readonly Diagnostic[] => withTruncation(select(entries, perCode), parts);

/**
 * Three-level convergence: first emit everything at `3 per code`; over cap, drop to `1 per code`; still over
 * cap, keep only the truncation report. Each level recounts "omitted diagnostics", so the reported size is
 * real.
 */
export const fitDiagnostics = (
  base: readonly Diagnostic[],
  parts: readonly string[],
): readonly Diagnostic[] => {
  const entries = fold(base);
  const full = build(entries, OUTLINE_DIAGNOSTIC_PER_CODE, parts);
  if (bytesOf(full) <= OUTLINE_DIAGNOSTIC_BYTE_LIMIT) {
    return full;
  }
  const onePerCode = build(entries, 1, parts);
  if (bytesOf(onePerCode) <= OUTLINE_DIAGNOSTIC_BYTE_LIMIT) {
    return onePerCode;
  }
  return build(entries, 0, parts);
};
