// This layer: trimming the draft tree and annotations by a JSON-byte budget (document-order tail drops first); doesn't change text, doesn't freeze.

import {
  OUTLINE_ANNOTATION_BYTE_LIMIT,
  OUTLINE_BYTE_LIMIT,
  OUTLINE_NODE_SCAN_LIMIT,
  OUTLINE_RESERVE_BYTES,
  type PendingAnnotation,
} from "./constants";
import { drainStack } from "../../html/stack";
import type { DraftNode } from "./walk";

export interface Budgeted {
  readonly nodes: readonly DraftNode[];
  readonly pending: readonly PendingAnnotation[];
  readonly droppedNodes: number;
  readonly droppedAnnotations: number;
}

interface Flat {
  readonly draft: DraftNode;
  readonly depth: number;
}

interface FitInput {
  readonly nodes: readonly DraftNode[];
  readonly pending: readonly PendingAnnotation[];
  readonly wordCount: number;
  /** The number of nodes actually built during traversal (may far exceed the scan cap); drop counts must be computed against it. */
  readonly builtNodes: number;
}

interface MeasureInput {
  readonly flat: readonly Flat[];
  readonly keep: number;
  readonly pending: readonly PendingAnnotation[];
  readonly wordCount: number;
}

const encoder = new TextEncoder();

const bytesOf = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;

/** Document-order pre-order flattening: a parent always precedes its children, so trimming by prefix still yields a legal tree. */
const flatten = (nodes: readonly DraftNode[], limit: number): readonly Flat[] => {
  const flat: Flat[] = [];
  const stack: Flat[] = [];
  for (const node of [...nodes].reverse()) {
    stack.push({ draft: node, depth: 1 });
  }
  for (const entry of drainStack(stack)) {
    if (flat.length >= limit) {
      break;
    }
    flat.push(entry);
    for (const child of [...entry.draft.children].reverse()) {
      stack.push({ draft: child, depth: entry.depth + 1 });
    }
  }
  return flat;
};

const rebuild = (flat: readonly Flat[], keep: number): readonly DraftNode[] => {
  const roots: DraftNode[] = [];
  const byDepth: DraftNode[] = [];
  for (const entry of flat.slice(0, keep)) {
    const { draft } = entry;
    const copy: DraftNode = {
      id: draft.id,
      tag: draft.tag,
      level: draft.level,
      text: draft.text,
      wordCount: draft.wordCount,
      children: [],
    };
    const parent = byDepth[entry.depth - 1];
    (parent === undefined ? roots : parent.children).push(copy);
    byDepth[entry.depth] = copy;
  }
  return roots;
};

const measure = (input: MeasureInput): number =>
  bytesOf({
    nodes: rebuild(input.flat, input.keep),
    pendingAnnotations: input.pending,
    wordCount: input.wordCount,
  });

const maxKeep = (input: MeasureInput, limit: number): number => {
  let low = 0;
  let high = input.flat.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (measure({ ...input, keep: middle }) <= limit) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
};

const maxPending = (input: FitInput, limit: number): number => {
  let low = 0;
  let high = input.pending.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const slice = input.pending.slice(0, middle);
    if (bytesOf({ pendingAnnotations: slice }) <= limit) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
};

export const fitBudget = (input: FitInput): Budgeted => {
  const limit = OUTLINE_BYTE_LIMIT - OUTLINE_RESERVE_BYTES;
  const flat = flatten(input.nodes, OUTLINE_NODE_SCAN_LIMIT);
  // Annotations take a fixed share first; the remaining budget goes to nodes: neither side squeezes the other to zero.
  const pendingCount = maxPending(input, OUTLINE_ANNOTATION_BYTE_LIMIT);
  const pending = input.pending.slice(0, pendingCount);
  const pendingBytes = bytesOf({ pendingAnnotations: pending });
  const keep = maxKeep(
    {
      flat,
      keep: flat.length,
      pending,
      wordCount: input.wordCount,
    },
    limit - pendingBytes,
  );
  return {
    nodes: rebuild(flat, keep),
    pending,
    droppedNodes: input.builtNodes - keep,
    droppedAnnotations: input.pending.length - pendingCount,
  };
};
