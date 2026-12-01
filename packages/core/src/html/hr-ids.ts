// This layer owns: reading/writing and deduplicating `data-hr-id` (reading values, counting, generating conflict-free ids); it knows no node semantics and doesn't judge id rules.

import { HR_ID_ATTRIBUTE, HR_ID_PATTERN, type HtmlAttribute, type HtmlNode } from "./constants";
import { drainStack } from "./stack";

export const attributeValue = (
  attrs: readonly HtmlAttribute[],
  name: string,
): string | undefined => {
  for (const [attributeName, value] of attrs) {
    if (attributeName === name) {
      return value;
    }
  }
  return undefined;
};

/**
 * Counts of each legal id in the whole document: only answers "this id is legal and occurs N times";
 * whether it may stay as-is depends on it occurring **exactly once** (among duplicates the first
 * is kept, the rest get reassigned).
 */
export const collectValidIdCounts = (root: HtmlNode): Map<string, number> => {
  const counts = new Map<string, number>();
  const stack: HtmlNode[] = [root];
  for (const current of drainStack(stack)) {
    if (current.kind === "element") {
      const id = attributeValue(current.attrs, HR_ID_ATTRIBUTE);
      if (id !== undefined && HR_ID_PATTERN.test(id)) {
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
    if (current.kind === "element" || current.kind === "document") {
      for (const child of current.children) {
        stack.push(child);
      }
    }
  }
  return counts;
};

/** Suffixes grow in document order: two calls on the same document are byte-identical and independent of the traversal start. */
export const uniqueId = (base: string, used: Set<string>): string => {
  if (!used.has(base)) {
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}-${String(suffix)}`)) {
    suffix += 1;
  }
  return `${base}-${String(suffix)}`;
};

export const withHrId = (
  attrs: readonly HtmlAttribute[],
  id: string | undefined,
): readonly HtmlAttribute[] => {
  if (id === undefined) {
    return attrs;
  }
  return attrs.some(([name]) => name === HR_ID_ATTRIBUTE)
    ? attrs.map(([name, value]) =>
        name === HR_ID_ATTRIBUTE ? ([name, id] as const) : ([name, value] as const),
      )
    : [...attrs, [HR_ID_ATTRIBUTE, id] as const];
};
