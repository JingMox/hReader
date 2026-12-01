// This layer owns: the Annotation type, length limits, id generation and dirty-data normalization; it touches no IO and reads no clock.
// Timestamps are always passed in by the caller (`createdAt` is a string); there is no `new Date()` in this file.

import { z } from "zod";

import { sha256Hex } from "../io/digest";
import { jsonObject, looseString } from "../schema";
import { cutAtCodePoint } from "../text/truncate";

/** A text anchor: `exact` is the original text to highlight; `prefix`/`suffix` disambiguate multiple hits. */
export interface TextAnchor {
  readonly exact: string;
  readonly prefix: string;
  readonly suffix: string;
  /** The character offset at write time (only a hint for disambiguation, not a source of truth). */
  readonly start: number;
}

export type AnnotationStatus = "pending" | "resolved";

export interface Annotation {
  readonly id: string;
  readonly nodeId: string;
  readonly anchor: TextAnchor;
  readonly note: string;
  readonly status: AnnotationStatus;
  readonly createdAt: string;
  readonly resolvedAt?: string;
  readonly resolutionNote?: string;
}

/** Length caps: excess is **truncated** with a diagnostic returned — fields are never silently dropped. */
export const ANCHOR_LIMITS = { exact: 500, prefix: 64, suffix: 64 } as const;
export const NOTE_LIMIT = 2000;

/** Dirty-data reads: everything except `exact` defaults instead of throwing (`""` / `0`); the remaining checks and truncation live in `normalizeAnchor`. */
const anchorSchema = z.object({
  exact: z.string(),
  prefix: z.string().catch(""),
  suffix: z.string().catch(""),
  start: z.number().int().nonnegative().safe().catch(0),
});

/** Legacy `pending_ai` and `pending` merge into one pending state: the state machine has only two states. */
const statusSchema = z
  .enum(["pending", "pending_ai", "resolved"])
  .transform((status): AnnotationStatus => (status === "resolved" ? "resolved" : "pending"));

/** The full key set doubles as the "unknown field" test: adding a field only touches this one place. */
const annotationSchema = z.object({
  id: looseString,
  nodeId: looseString,
  // Legacy meta uses `targetId` / `comment`: the upgrade must keep old annotations readable.
  targetId: looseString,
  anchor: z.unknown(),
  note: z.unknown(),
  comment: z.unknown(),
  status: statusSchema.catch("pending"),
  createdAt: looseString,
  resolvedAt: looseString,
  resolutionNote: looseString,
});

/** `an-<8 hex>`: the input includes `createdAt`, so two annotations at the same position get two ids. */
export const annotationIdOf = (input: {
  readonly nodeId: string;
  readonly anchor: TextAnchor;
  readonly createdAt: string;
  /** Two annotations on the same position and sentence still need two ids — mix `note` and the block's existing annotation count into the seed. */
  readonly salt?: string;
}): string => {
  const material = [
    input.nodeId,
    input.anchor.start,
    input.anchor.exact,
    input.createdAt,
    input.salt ?? "",
  ].join("\n");
  return `an-${sha256Hex(new TextEncoder().encode(material)).slice(0, 8)}`;
};

const truncatedDiagnostic = (field: string, length: number, limit: number): string =>
  `anchor.${field} 长度 ${String(length)} 超过 ${String(limit)}，已截断`;

interface AnchorOutcome {
  readonly anchor: TextAnchor;
  readonly diagnostics: readonly string[];
}

/** Truncate only, never throw: overlong is the author's input problem and the reader should survive it. */
export const normalizeAnchor = (raw: unknown): AnchorOutcome | undefined => {
  const parsed = anchorSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const { exact, prefix, suffix, start } = parsed.data;
  const diagnostics: string[] = [];
  const bound = (field: keyof typeof ANCHOR_LIMITS, value: string): string => {
    if (value.length <= ANCHOR_LIMITS[field]) return value;
    diagnostics.push(truncatedDiagnostic(field, value.length, ANCHOR_LIMITS[field]));
    return cutAtCodePoint(value, ANCHOR_LIMITS[field]);
  };
  // Diagnostic order is fixed at exact → prefix → suffix, matching the order fields appear in the UI.
  return {
    anchor: {
      exact: bound("exact", exact),
      prefix: bound("prefix", prefix),
      suffix: bound("suffix", suffix),
      start,
    },
    diagnostics,
  };
};

/** Only two states: write and read paths must go through the same normalize function, or the value written into meta and the value read back would diverge. */
export const normalizeStatus = (raw: unknown): AnnotationStatus | undefined => {
  const parsed = statusSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
};

const noteOf = (raw: unknown, diagnostics: string[]): string => {
  const value = looseString.parse(raw) ?? "";
  if (value.length <= NOTE_LIMIT) return value;
  diagnostics.push(`note 长度 ${String(value.length)} 超过 ${String(NOTE_LIMIT)}，已截断`);
  return cutAtCodePoint(value, NOTE_LIMIT);
};

interface ParseOutcome {
  readonly annotation: Annotation;
  readonly diagnostics: readonly string[];
}

const lifecycleOf = (record: {
  readonly resolvedAt?: string | undefined;
  readonly resolutionNote?: string | undefined;
}): Pick<Annotation, "resolvedAt" | "resolutionNote"> => ({
  ...(record.resolvedAt === undefined ? {} : { resolvedAt: record.resolvedAt }),
  ...(record.resolutionNote === undefined ? {} : { resolutionNote: record.resolutionNote }),
});

/** One dirty annotation → a diagnostic (not an exception): the caller decides whether to skip or display. */
export const parseAnnotationOf = (raw: unknown, index: number): ParseOutcome | string => {
  const record = annotationSchema.safeParse(raw);
  if (!record.success) return `annotations[${String(index)}] 不是对象，已跳过`;
  const { nodeId = record.data.targetId, createdAt } = record.data;
  if (nodeId === undefined) return `annotations[${String(index)}] 缺少 nodeId，已跳过`;
  if (createdAt === undefined) return `annotations[${String(index)}] 缺少 createdAt，已跳过`;
  const normalized = normalizeAnchor(record.data.anchor);
  if (normalized === undefined) {
    return `annotations[${String(index)}] 的 anchor.exact 不是字符串，已跳过`;
  }
  const diagnostics = [...normalized.diagnostics];
  const id = record.data.id ?? annotationIdOf({ nodeId, anchor: normalized.anchor, createdAt });
  return {
    annotation: {
      id,
      nodeId,
      anchor: normalized.anchor,
      note: noteOf(record.data.note ?? record.data.comment, diagnostics),
      status: record.data.status,
      createdAt,
      ...lifecycleOf(record.data),
    },
    diagnostics,
  };
};

/** New fields produce only **one** diagnostic: per-field spam would drown the real errors. */
export const unknownFieldsOf = (raw: unknown): readonly string[] => {
  const record = jsonObject.safeParse(raw);
  if (!record.success) return [];
  return Object.keys(record.data).filter((key) => !Object.hasOwn(annotationSchema.shape, key));
};
