// This layer: writing one annotation back into `<script id="hr-meta">` by source span (only that script's inner text changes); doesn't land on disk, no locking.

import { elementsOf, insertMeta } from "../annotations/meta-insert";
import { normalizeStatus, type Annotation } from "../annotations/model";
import { HrError } from "../hr-error";
import { type HtmlElementNode, HR_ID_ATTRIBUTE, META_SCRIPT_ID } from "../html/constants";
import { parseHtml } from "../html/parse";
import { spanOf } from "../html/span";
import { attributeOf } from "../model/attrs";
import { jsonArray, jsonObject, parseJson } from "../schema";

export interface AnnotationInput {
  /** In-block character offset (inclusive start, exclusive end), same accounting as `Lint`'s offsets. */
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly note: string | undefined;
  readonly status: string;
}

export interface AnnotationOutcome {
  readonly html: string;
  readonly newId: string;
  readonly changed: boolean;
}

const META_OPEN = `<script id="${META_SCRIPT_ID}">`;
const META_CLOSE = "</script>";

/** `</script>` must be escaped, otherwise the annotation text can close the meta script early (same class of problem as content injection). */
const scriptSafeJson = (value: unknown): string => JSON.stringify(value).replaceAll("</", "<\\/");

const isInteger = (value: number): boolean => Number.isInteger(value);

const checkRange = (html: string, input: AnnotationInput): void => {
  if (!isInteger(input.start) || !isInteger(input.end)) {
    throw new HrError("invalid_input", "start/end 必须是整数偏移");
  }
  if (input.start < 0 || input.end <= input.start || input.end > html.length) {
    throw new HrError("invalid_input", `偏移越界：${String(input.start)}..${String(input.end)}`);
  }
  if (input.text.length === 0) throw new HrError("invalid_input", "text 不能为空");
};

/** The innermost element covering `[start, end)`: the one with the smaller span is "where the annotation really lands". */
const deepestContaining = (
  elements: readonly HtmlElementNode[],
  start: number,
  end: number,
): HtmlElementNode | undefined => {
  let best: HtmlElementNode | undefined;
  let bestWidth = Number.MAX_SAFE_INTEGER;
  for (const element of elements) {
    const span = spanOf(element);
    // Only really-present elements can "cover": synthesized nodes (a fragment's `html/head/body`) have zero-width spans — skipped outright.
    if (span.end <= span.start) continue;
    if (span.start > start || end > span.end) continue;
    const width = span.end - span.start;
    if (width < bestWidth) {
      best = element;
      bestWidth = width;
    }
  }
  return best;
};

const targetIdOf = (elements: readonly HtmlElementNode[], start: number, end: number): string => {
  const element = deepestContaining(elements, start, end);
  return element === undefined ? "root" : (attributeOf(element, HR_ID_ATTRIBUTE) ?? "root");
};

/**
 * The record shape must match `readAnnotations`'s required-field judgments verbatim: missing any of
 * `nodeId` / `anchor.exact` / `createdAt` gets the card skipped as dirty data — a write that can't be
 * read back is an annotation lost on the spot (error tolerance can't paper over a write defect).
 */
const recordOf = (
  elements: readonly HtmlElementNode[],
  input: AnnotationInput,
  newId: string,
  createdAt: string,
): Annotation => ({
  id: newId,
  nodeId: targetIdOf(elements, input.start, input.end),
  // The fragment path can't get document-side context, so prefix/suffix stay empty; `start` is only a disambiguation hint — still a fragment-internal offset.
  anchor: { exact: input.text, prefix: "", suffix: "", start: input.start },
  note: input.note ?? input.text,
  status: normalizeStatus(input.status) ?? "pending",
  createdAt,
});

const annotationsOfMeta = (inner: string, file: string): readonly unknown[] => {
  if (inner.trim().length === 0) return [];
  const value = parseJson(inner);
  if (value === undefined) throw new HrError("invalid_document", `hr-meta 不是合法 JSON：${file}`);
  const root = jsonObject.safeParse(value);
  if (!root.success) throw new HrError("invalid_document", `hr-meta 顶层不是对象：${file}`);
  const annotations = jsonArray.optional().safeParse(root.data["annotations"]);
  if (!annotations.success) {
    throw new HrError("invalid_document", `hr-meta.annotations 不是数组：${file}`);
  }
  return annotations.data ?? [];
};

/**
 * Returns the new id and the whole new text; the caller handles locking and atomic write.
 * `createdAt` comes from the caller's injected clock (this layer doesn't read clocks), same time source
 * as `annotation-ops`. `changed` is invariably true (appending an annotation necessarily changes the
 * text); the field is kept for shape parity with `patch/style`.
 */
export const appendAnnotation = (
  html: string,
  input: AnnotationInput,
  newId: string,
  createdAt: string,
): AnnotationOutcome => {
  checkRange(html, input);
  const parsed = parseHtml(html, { locations: true });
  const elements = elementsOf(parsed.root);
  const record = recordOf(elements, input, newId, createdAt);
  const meta = elements.find(
    (element) => element.tag === "script" && attributeOf(element, "id") === META_SCRIPT_ID,
  );
  const metaSpan = spanOf(meta);
  if (metaSpan === null || metaSpan.end <= metaSpan.start) {
    const script = `${META_OPEN}${scriptSafeJson({ annotations: [record] })}${META_CLOSE}`;
    const next = insertMeta(html, script);
    return { html: next, newId, changed: next !== html };
  }
  const inner = html.slice(metaSpan.innerStart, metaSpan.innerEnd);
  const annotations = annotationsOfMeta(inner, "hr-meta");
  const next = `${html.slice(0, metaSpan.innerStart)}${scriptSafeJson({ annotations: [...annotations, record] })}${html.slice(metaSpan.innerEnd)}`;
  return { html: next, newId, changed: next !== html };
};
