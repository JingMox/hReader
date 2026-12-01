// This layer: finding the first matching element in document order and counting total matches; doesn't modify the tree, no shell judgment, no serialization.

import type { HtmlElementNode, HtmlNode } from "../../html/constants";
import { HrError } from "../../hr-error";
import { joinPath, pathSegment } from "../../html/path";
import { drainStack } from "../../html/stack";
import { identifierOf } from "./attrs";
import { CANDIDATE_LIMIT } from "./constants";
import type { Selector } from "./constants";

interface Resolved {
  readonly node: HtmlElementNode;
  /** A node's locator string, written the same way as the parse layer's diagnostic `path` (`article[0]>section[1]`). */
  readonly path: string;
  readonly matches: number;
  /** Each matching element's own `data-hr-id` (ones without an id aren't collected), document order, at most `CANDIDATE_LIMIT`. */
  readonly ids: readonly string[];
  /** Total count of matching elements that have `data-hr-id` (only these can be patched). */
  readonly addressable: number;
}

interface Entry {
  readonly node: HtmlElementNode;
  /** Ordinal among same-tag siblings in the parent (0-based): `:nth-of-type(n)` uses only this. */
  readonly tagIndex: number;
  /** Raw index in the parent's `children`: `path` uses only this (same accounting as the parse layer). */
  readonly childIndex: number;
  readonly parentTag: string | undefined;
}

type Step = { readonly kind: "enter"; readonly entry: Entry } | { readonly kind: "exit" };

const matches = (entry: Entry, selector: Selector): boolean => {
  if (selector.kind === "id") {
    return identifierOf(entry.node) === selector.id;
  }
  if (entry.node.tag !== selector.tag) {
    return false;
  }
  return selector.kind === "tag"
    ? true
    : entry.parentTag === selector.parent && entry.tagIndex === selector.index - 1;
};

const seedChildren = (
  children: readonly HtmlNode[],
  parentTag: string | undefined,
  steps: Step[],
): void => {
  const counts = new Map<string, number>();
  const entries: Entry[] = [];
  for (let childIndex = 0; childIndex < children.length; childIndex += 1) {
    const child = children[childIndex];
    if (child?.kind !== "element") {
      continue;
    }
    const tagIndex = counts.get(child.tag) ?? 0;
    counts.set(child.tag, tagIndex + 1);
    entries.push({ node: child, tagIndex, childIndex, parentTag });
  }
  for (let position = entries.length - 1; position >= 0; position -= 1) {
    const entry = entries[position];
    if (entry !== undefined) {
      steps.push({ kind: "enter", entry });
    }
  }
};

/** The root may be a `document` (full page) or an element (fragment); both pass only `children` through. */
const childNodesOf = (node: HtmlNode): readonly HtmlNode[] =>
  "children" in node ? node.children : [];

const pathOf = (segments: readonly string[], segment: string): string =>
  joinPath(segments.join(">"), segment);

/** Matching elements' own `data-hr-id` (ones without an id aren't collected); only the first `CANDIDATE_LIMIT` are kept, but `addressable` is the full count. */
interface Tally {
  readonly ids: string[];
  addressable: number;
}

const noteMatch = (node: HtmlElementNode, tally: Tally): void => {
  const id = identifierOf(node);
  if (id === undefined) return;
  tally.addressable += 1;
  if (tally.ids.length < CANDIDATE_LIMIT) {
    tally.ids.push(id);
  }
};

/** One pre-order pass: `matches` counts everything; node/path are kept only for the first match; candidate ids keep only the first `CANDIDATE_LIMIT`. */
export const resolveSelector = (root: HtmlNode, selector: Selector, source: string): Resolved => {
  const steps: Step[] = [];
  const segments: string[] = [];
  let first: { readonly node: HtmlElementNode; readonly path: string } | undefined;
  const tally: Tally = { ids: [], addressable: 0 };
  let total = 0;
  seedChildren(childNodesOf(root), undefined, steps);
  for (const step of drainStack(steps)) {
    if (step.kind === "exit") {
      segments.pop();
      continue;
    }
    const segment = pathSegment(step.entry.node.tag, step.entry.childIndex);
    if (matches(step.entry, selector)) {
      total += 1;
      noteMatch(step.entry.node, tally);
      first ??= { node: step.entry.node, path: pathOf(segments, segment) };
    }
    segments.push(segment);
    steps.push({ kind: "exit" });
    seedChildren(step.entry.node.children, step.entry.node.tag, steps);
  }
  if (first === undefined) {
    throw new HrError("node_not_found", `选择器 ${JSON.stringify(source)} 没有匹配到任何节点`);
  }
  return {
    node: first.node,
    path: first.path,
    matches: total,
    ids: tally.ids,
    addressable: tally.addressable,
  };
};
