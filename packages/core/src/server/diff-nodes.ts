// This layer: differences between two document models (added/removed/text-or-element changes) → the list of changed node ids; doesn't parse HTML, no IO.

import type { DocumentModel } from "../model";

const flatten = (node: DocumentModel, into: Map<string, DocumentModel>): void => {
  into.set(node.id, node);
  for (const child of node.children) flatten(child, into);
};

/** The model has no attributes: an attribute change (e.g. theme color) won't appear in `changedNodes` — see "known limitations" in the report. */
const differs = (before: DocumentModel, after: DocumentModel): boolean =>
  before.text !== after.text || before.tag !== after.tag || before.component !== after.component;

/** Order = the new document's pre-order (adds/changes), then removed ids appended in old-document order. */
export const diffNodes = (prev: DocumentModel, next: DocumentModel): readonly string[] => {
  const before = new Map<string, DocumentModel>();
  flatten(prev, before);
  const after = new Map<string, DocumentModel>();
  flatten(next, after);
  const changed: string[] = [];
  for (const [id, node] of after) {
    const previous = before.get(id);
    if (previous === undefined || differs(previous, node)) changed.push(id);
  }
  for (const id of before.keys()) {
    if (!after.has(id)) changed.push(id);
  }
  return Object.freeze(changed);
};
