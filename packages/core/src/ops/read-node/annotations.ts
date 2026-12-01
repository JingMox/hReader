// This layer: projecting the target id's annotations in `hr-meta` into `PendingAnnotation`; no status filtering, no sorting.

import {
  type Diagnostic,
  type DiagnosticCode,
  DIAGNOSTIC_SEVERITY,
  type HtmlElementNode,
  type HtmlNode,
  META_SCRIPT_ID,
  type ParsedHtml,
} from "../../html/constants";
import { readMeta } from "../../meta";
import { jsonObject, parseJson } from "../../schema";
import { drainStack } from "../../html/stack";
import { textContentOf } from "../../html/text";
import type { PendingAnnotation } from "../outline";
import { attributeOf } from "./attrs";

/** `hr-meta`'s canonical shape: `{version, style, annotations}`; only top-level key names are checked, not value shapes. */
const KNOWN_FIELDS: ReadonlySet<string> = new Set(["version", "style", "annotations"]);

const diagnosticOf = (code: DiagnosticCode, message: string): Diagnostic => ({
  code,
  severity: DIAGNOSTIC_SEVERITY[code],
  message,
});

/** Same accounting as `src/meta/parse.ts`: the meta script is recognized by HTML-native `id` (not `data-hr-id`). */
const findMetaScript = (root: HtmlNode): HtmlElementNode | undefined => {
  const stack: HtmlNode[] = [root];
  for (const current of drainStack(stack)) {
    if (
      current.kind === "element" &&
      current.tag === "script" &&
      attributeOf(current, "id") === META_SCRIPT_ID
    ) {
      return current;
    }
    if (current.kind === "element" || current.kind === "document") {
      for (const child of current.children) {
        stack.push(child);
      }
    }
  }
  return undefined;
};

/** Fetch `hr-meta`'s raw text: the field-name check needs the whole object, while `readMeta` only projects `annotations`. */
const metaText = (parsed: ParsedHtml): string => {
  const script = findMetaScript(parsed.root);
  return script === undefined ? "" : textContentOf(script);
};

/** Illegal JSON or a non-object top level is reported by `readMeta`; not re-reported here. */
const unknownFields = (parsed: ParsedHtml): readonly string[] => {
  const payload = jsonObject.safeParse(parseJson(metaText(parsed)));
  return payload.success ? Object.keys(payload.data).filter((key) => !KNOWN_FIELDS.has(key)) : [];
};

/** A misspelled field name (e.g. `annotations` written as `pending_annotations`) would silently vanish the whole annotation batch — must make noise. */
export const metaFieldDiagnostics = (parsed: ParsedHtml): readonly Diagnostic[] =>
  unknownFields(parsed).map((field) =>
    diagnosticOf(
      "invalid_meta",
      `hr-meta 含未知字段 "${field}"（只接受 "version" / "style" / "annotations"）`,
    ),
  );

/**
 * Deliberate difference from `buildOutline`: here we do **not** look at `status`; finished annotations like
 * `resolved` are returned too — node reading restores context, not a to-do list.
 */
export const annotationsFor = (
  parsed: ParsedHtml,
  targetId: string | undefined,
): readonly PendingAnnotation[] => {
  if (targetId === undefined) {
    return [];
  }
  const result: PendingAnnotation[] = [];
  for (const annotation of readMeta(parsed).annotations) {
    if (annotation.targetId === targetId) {
      result.push({
        id: annotation.id,
        targetId: annotation.targetId,
        comment: annotation.comment,
      });
    }
  }
  return result;
};
