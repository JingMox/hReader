// This layer owns: non-throwing document loading (classify first; only the managed tier derives a model); decode/parse-layer errors still propagate.

import type { ParsedHtml } from "../html/constants";
import { classifyDocument, type Classification } from "./classify";
import type { DocumentModel } from "./constants";
import { toDocumentModel } from "./derive";

export type DocumentLoad =
  | { readonly ok: true; readonly cls: "managed"; readonly model: DocumentModel }
  | { readonly ok: false; readonly classification: Classification };

/**
 * `toDocumentModel`'s strictness is untouched: classification routes the "derive always throws"
 * cases away up front, instead of letting derive fail and swallowing the exception — foreign
 * documents repeatedly triggering large-object exceptions would spam CPU and logs.
 */
export const loadDocument = (parsed: ParsedHtml): DocumentLoad => {
  const classification = classifyDocument(parsed);
  if (classification.cls !== "managed") return { ok: false, classification };
  return { ok: true, cls: "managed", model: toDocumentModel(parsed) };
};
