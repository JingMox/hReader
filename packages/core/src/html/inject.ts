// This layer: assigns stable `data-hr-id` to block-level elements inside `<article>`; no parsing, no serialization, no mutation of inputs.

import {
  ADDRESSABLE_TAGS,
  ARTICLE_TAG,
  type Diagnostic,
  HR_ID_ATTRIBUTE,
  HR_ID_PATTERN,
  type HtmlElementNode,
  type HtmlNode,
  type ParsedHtml,
} from "./constants";
import { HASH_SEED, mixHex, stableHex8 } from "./hash";
import { attributeValue, collectValidIdCounts, uniqueId, withHrId } from "./hr-ids";
import { joinPath, pathSegment } from "./path";
import { type InjectSeed, ROOT_SEED } from "./seed";
import { childSlots } from "./slots";
import { drainStack } from "./stack";
import { textSamplesOf } from "./text";

export interface InjectedNodeIds {
  readonly parsed: ParsedHtml;
  readonly injected: readonly string[];
}

const TEXT_SAMPLE_LENGTH = 64;

/** Injection targets: the outermost `<article>` itself, plus addressable elements inside the article (nested articles aren't injected separately). */
const isInjectionTarget = (node: HtmlElementNode, insideArticle: boolean): boolean =>
  node.tag === ARTICLE_TAG ? !insideArticle : insideArticle && ADDRESSABLE_TAGS.has(node.tag);

/**
 * Take at most 64 characters; the ID is computed from this prefix alone, ignoring anything past the 65th
 * character of the subtree. The prefix is computed for the whole tree in one pass by `textSamplesOf`
 * (calling `textSampleOf` per node is O(n²) under deep nesting); here we only normalize whitespace.
 */
const seedText = (node: HtmlNode, state: WalkState): string => {
  // `textSamplesOf`'s post-order traversal writes a prefix for every node of the tree (html/text.ts), so `get` always hits; `?? ""` is just the signature.
  /* v8 ignore next */
  const sample = state.samples.get(node) ?? "";
  return sample.replace(/\s+/gu, " ").trim();
};

interface AssignContext {
  readonly used: Set<string>;
  readonly injected: string[];
  readonly diagnostics: Diagnostic[];
  /** Occurrence count of each legal id in the whole document: used to decide "keep only the first of duplicate ids". */
  readonly idCounts: ReadonlyMap<string, number>;
  /** Duplicate ids already kept as-is: only the second occurrence gets reassigned (pre-order, first come first served). */
  readonly kept: Set<string>;
  /** The target id that a `replace` fragment root should inherit: ids belong to the product; what the fragment computes itself doesn't count. */
  readonly rootId: string | undefined;
}

interface WalkState {
  readonly stack: Task[];
  readonly path: string[];
  readonly context: AssignContext;
  /** Text prefix of each node: needed by `seedOf`, computed for the whole tree in one pass (see `textSamplesOf`). */
  readonly samples: ReadonlyMap<HtmlNode, string>;
  /** Rolling digest of the ancestor path: carry a single number along, avoiding each element level re-joining the whole path (that's O(n²)). */
  digest: number;
}

/**
 * Seed = tag + same-tag sibling ordinal + normalized text prefix + ancestor-path digest.
 * The path digest uses a continued FNV value rather than the full ancestor-path string: depth no longer
 * enters the per-node cost.
 */
const seedOf = (
  node: HtmlElementNode,
  siblingIndex: number,
  digest: number,
  text: string,
): string => [node.tag, String(siblingIndex), text, digest.toString(16)].join("\u0000");

/**
 * Whether an explicit id can be kept as-is: the format is legal **and** (it occurs only once in the document,
 * or it's the first among duplicate ids). Pre-order traversal guarantees "first" is literally the first in
 * the document — the rest get reassigned.
 */
const isKeepableId = (id: string, state: WalkState): boolean =>
  HR_ID_PATTERN.test(id) && (state.context.idCounts.get(id) === 1 || !state.context.kept.has(id));

const assignId = (
  node: HtmlElementNode,
  entry: { readonly siblingIndex: number; readonly childIndex: number },
  digest: number,
  state: WalkState,
): string => {
  const { context } = state;
  const existing = attributeValue(node.attrs, HR_ID_ATTRIBUTE);
  if (existing !== undefined && isKeepableId(existing, state)) {
    context.used.add(existing);
    context.kept.add(existing);
    return existing;
  }
  const seed = seedOf(node, entry.siblingIndex, digest, seedText(node, state));
  const id = uniqueId(`hr-${stableHex8(seed)}`, context.used);
  context.used.add(id);
  context.injected.push(id);
  if (existing !== undefined) {
    const duplicated = HR_ID_PATTERN.test(existing);
    context.diagnostics.push({
      code: duplicated ? "id_reassigned" : "invalid_hr_id",
      severity: "warning",
      message: duplicated
        ? `重复的 data-hr-id="${existing}"（只保留第一个），已改名为 ${id}`
        : `data-hr-id="${existing}" 不合法（应为 ${HR_ID_PATTERN.source}），已改写为 ${id}`,
      // The path string is only joined when actually emitting a diagnostic: a normal document has no diagnostics and shouldn't pay traversal cost for it.
      path: joinPath(state.path.join(">"), pathSegment(node.tag, entry.childIndex)),
    });
  }
  return id;
};

type Task =
  | {
      readonly kind: "enter";
      readonly node: HtmlNode;
      readonly sink: Sink;
      readonly insideArticle: boolean;
      readonly siblingIndex: number;
      /** Original index in the parent's `children`, for diagnostic paths. */
      readonly childIndex: number;
      /** The parent node's path digest; the node's own is continued on entry. */
      readonly parentDigest: number;
    }
  | { readonly kind: "exit"; readonly parentDigest: number };

/** Child collection point: an array in the normal case; the root uses a write-back variable, eliminating the dead "does the root exist" branch. */
interface Sink {
  readonly push: (node: HtmlNode) => void;
}

const openChildren = (
  children: readonly HtmlNode[],
  state: WalkState,
  sink: HtmlNode[],
  insideArticle: boolean,
): void => {
  const slots = childSlots(children);
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    const slot = slots[index];
    if (child !== undefined && slot !== undefined) {
      state.stack.push({
        kind: "enter",
        node: child,
        sink,
        insideArticle,
        siblingIndex: slot.siblingIndex,
        childIndex: slot.childIndex,
        parentDigest: state.digest,
      });
    }
  }
};

/**
 * Whether this node gets an id written: a root task (`childIndex === -1`) can only be the traversal start,
 * and the target id `replace` gives it takes priority over "recompute one from fragment content" — ids
 * belong to the product; changing content must not change the anchor.
 */
const idOf = (
  task: Extract<Task, { kind: "enter" }>,
  node: HtmlElementNode,
  digest: number,
  state: WalkState,
): string | undefined => {
  if (task.childIndex === -1 && state.context.rootId !== undefined) return state.context.rootId;
  return isInjectionTarget(node, task.insideArticle)
    ? assignId(node, task, digest, state)
    : undefined;
};

const enterElement = (
  task: Extract<Task, { kind: "enter" }>,
  node: HtmlElementNode,
  state: WalkState,
): void => {
  const digest = mixHex(`${node.tag}#${String(task.siblingIndex)}`, task.parentDigest);
  const id = idOf(task, node, digest, state);
  const children: HtmlNode[] = [];
  task.sink.push({ kind: "element", tag: node.tag, attrs: withHrId(node.attrs, id), children });
  state.stack.push({ kind: "exit", parentDigest: task.parentDigest });
  state.path.push(pathSegment(node.tag, task.childIndex));
  state.digest = digest;
  openChildren(node.children, state, children, task.insideArticle || node.tag === "article");
};

const enterNode = (task: Extract<Task, { kind: "enter" }>, state: WalkState): void => {
  if (task.node.kind === "element") {
    enterElement(task, task.node, state);
    return;
  }
  if (task.node.kind === "document") {
    const children: HtmlNode[] = [];
    task.sink.push({ kind: "document", children });
    openChildren(task.node.children, state, children, task.insideArticle);
    return;
  }
  task.sink.push(task.node);
};

/**
 * `reserved` holds IDs the caller already knows are taken (e.g. a patch fragment must avoid IDs already in
 * the whole document); `insideArticle` treats the fragment itself as the injection root. Both only appear
 * on the patch path; the defaults are verbatim-identical to the normal injection path.
 * `rootSeed` also belongs to the patch path: given it, the fragment root recomputes its ID by its original
 * position in the document (`replace`'s anchor is preserved).
 */
/** Start state of one injection traversal: `result()` takes the root written back after traversal (the shell level may be replaced). */
interface Walk {
  readonly state: WalkState;
  readonly result: () => HtmlNode;
}

/** Injection options: `reserved`/`insideArticle`/`rootSeed`/`rootId` only appear on the patch path; defaults are verbatim-identical to normal injection. */
interface InjectOptions {
  /** IDs the caller already knows are taken (e.g. a patch fragment must avoid IDs already in the whole document). */
  readonly reserved?: readonly string[];
  /** Treat the fragment itself as the injection root. */
  readonly insideArticle?: boolean;
  /** The fragment root's original position in the document: given it, the ID is recomputed by that position. */
  readonly rootSeed?: InjectSeed | undefined;
  /** `replace`'s new root directly inherits the target id (ids belong to the product, not recomputed from content). */
  readonly rootId?: string | undefined;
}

/** Traversal start: `used` is preset with all ids already in the document (including duplicates, which reassignment must not collide with); `kept` records already-kept duplicate ids. */
const assignContextOf = (parsed: ParsedHtml, options: InjectOptions): AssignContext => {
  const idCounts = collectValidIdCounts(parsed.root);
  return {
    used: new Set([
      ...idCounts.keys(),
      ...(options.reserved ?? []),
      ...(options.rootId === undefined ? [] : [options.rootId]),
    ]),
    injected: [],
    diagnostics: [],
    idCounts,
    kept: new Set<string>(),
    rootId: options.rootId,
  };
};

const beginWalk = (parsed: ParsedHtml, options: InjectOptions): Walk => {
  const rootSeed = options.rootSeed ?? ROOT_SEED;
  const state: WalkState = {
    stack: [],
    path: [],
    context: assignContextOf(parsed, options),
    samples: textSamplesOf(parsed.root, TEXT_SAMPLE_LENGTH),
    digest: HASH_SEED,
  };
  let root: HtmlNode = parsed.root;
  const sink: Sink = {
    push: (node) => {
      root = node;
    },
  };
  state.stack.push({
    kind: "enter",
    node: parsed.root,
    sink,
    insideArticle: options.insideArticle === true,
    siblingIndex: rootSeed.siblingIndex,
    childIndex: -1,
    parentDigest: rootSeed.parentDigest,
  });
  return { state, result: () => root };
};

export const injectNodeIds = (parsed: ParsedHtml, options: InjectOptions = {}): InjectedNodeIds => {
  const walk = beginWalk(parsed, options);
  for (const task of drainStack(walk.state.stack)) {
    if (task.kind === "exit") {
      walk.state.path.pop();
      walk.state.digest = task.parentDigest;
      continue;
    }
    enterNode(task, walk.state);
  }
  const { context } = walk.state;
  return {
    parsed: { root: walk.result(), diagnostics: [...parsed.diagnostics, ...context.diagnostics] },
    injected: context.injected,
  };
};
