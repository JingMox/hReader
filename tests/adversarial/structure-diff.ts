// Shared adversarial checker: a structural diff between two HTML documents,
// built directly on parse5 — deliberately not on any hReader serializer or model,
// so it can judge feature output independently.
//
// Use it to prove a surgical edit (patch, annotation, inject) touched ONLY the
// intended subtree: every element, comment and doctype OUTSIDE the edited
// subtree is compared node by node — tag, attributes, own direct text, the
// sibling order of all child node kinds, and the ancestor tag chain — while the
// edited subtree is excluded wherever it lands.

import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";

import {
  CallerError,
  CheckerInternalError,
  errorText,
  resolveWalkLimits,
  safeShow,
  toCheckerError,
  ViolationError,
  type WalkLimits,
} from "./no-elements-from-data.ts";

type AnyNode = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/**
 * Decides whether an element is the root of the legitimately-edited subtree.
 * The element and everything under it is excluded from the comparison — in BOTH
 * documents. It must identify AT MOST one element per document: matching two or
 * more elements throws (an ambiguous locator would silently excuse whole
 * subtrees); matching zero is allowed and is how inserts and deletes are
 * expressed — for an insert the element lands in the aligned list as
 * `extra-after` and the caller asserts its position separately.
 *
 * A locator that THROWS propagates its error untouched — it is the caller's
 * own function, so its failure is a caller bug, not a checker defect, and it
 * is deliberately not wrapped in CheckerInternalError.
 */
export type EditedElementLocator = (element: Element) => boolean;

/** Locates the edited element by one attribute, e.g. `byAttribute("data-hr-id", "hr-c4")`. */
export const byAttribute = (name: string, value: string): EditedElementLocator => {
  return (element) => element.attrs.some((attr) => attr.name === name && attr.value === value);
};

/** Locates the edited element by tag, e.g. `byTag("article")` — useful when ids are not present. */
export const byTag = (tag: string): EditedElementLocator => {
  return (element) => element.tagName === tag;
};

export type StructureDiffKind =
  /** Present only in `before` (index fell off the end of `after`). */
  | "missing-after"
  /** Present only in `after` (index fell off the end of `before`). */
  | "extra-after"
  /** Same position, different node kind (element vs comment vs doctype). */
  | "node-kind"
  | "tag"
  | "attributes"
  | "own-text"
  /** Same position, different order of child node kinds (text vs comment vs element). */
  | "child-order"
  | "ancestors"
  /** The located edited element sits at a different ancestor chain or sibling index. */
  | "moved";

/** One structural difference outside the edited subtree. */
export interface StructureDiff {
  /**
   * Position in each document's aligned node list (document order, edited
   * subtrees excluded). `-1` for `moved`, which is about the edited element
   * itself — it never appears in the aligned list.
   */
  readonly index: number;
  readonly kind: StructureDiffKind;
  /** `ancestors/tag` context — from `before` when present, else from `after`. */
  readonly path: string;
  readonly before: string | undefined;
  readonly after: string | undefined;
}

/**
 * Optional out-param a caller can pass to observe the walk's cost. Filled in
 * place, never read back by the checker. The counters exist so self-tests can
 * assert structural bounds (linear visits, shared ancestor chains, strings
 * materialized only for reported diffs) instead of wall-clock budgets.
 */
export interface DiffStructureStats {
  /** Frames popped during collection — one per visited node, both documents. */
  nodesVisited: number;
  /** Interned ancestor-chain objects created — shared across both documents. */
  chainsCreated: number;
  /**
   * Ancestor-chain strings materialized. Zero when the documents are identical:
   * a chain is stringified only to fill a reported diff or the `moved` message.
   */
  chainStringsBuilt: number;
}

export interface DiffStructureOptions {
  /**
   * Permit the edited element to sit at a different ancestor chain or sibling
   * index in `after` — for patches whose contract includes re-ordering. Default
   * false: an unmatched position change is reported as `moved`. Must be a
   * boolean when given — anything else throws CheckerInternalError at entry.
   */
  readonly allowMove?: boolean;
  /**
   * Optional counters object the run fills — see {@link DiffStructureStats}.
   * Must be an object when given; its fields are written once, at the end of
   * the run (a hostile object — frozen, throwing setter — is wrapped as
   * CheckerInternalError rather than escaping raw mid-walk).
   */
  readonly stats?: DiffStructureStats;
  /**
   * Optional walk bounds — see {@link WalkLimits}. Omitted fields keep the
   * shared production defaults (5,000,000), so passing nothing is identical;
   * provided fields are validated at entry and may only shrink.
   */
  readonly limits?: WalkLimits;
}

type SummaryKind = "element" | "comment" | "doctype";

/**
 * An interned ancestor chain: one object per unique (parent chain, tag) pair,
 * shared by BOTH documents through a single table. A sibling's children reuse
 * the parent's chain — flat documents stay flat — and identical chains in the
 * two documents are the same object, so ancestor comparison is a reference
 * check. The `/`-joined string is built lazily (see `chainString`) and only
 * when a diff needs it, so a clean run never pays O(depth) string copies.
 */
interface Chain {
  readonly tag: string;
  readonly parent: Chain | null;
  kids?: Map<string, Chain> | undefined;
  str?: string | undefined;
}

interface NodeSummary {
  readonly node: SummaryKind;
  /** tagName for elements, "#comment" for comments, "!doctype" for the doctype. */
  readonly tag: string;
  /** Canonical `prefix:name="v"` pairs joined by space, sorted — order-insensitive. */
  readonly attrs: string;
  /**
   * Elements: the ordered list of the element's direct text-node values — a
   * shift of text mass across a comment boundary is a real change, which a
   * single concatenated string cannot see. Comments: `[data]`. Doctype: `[]`.
   */
  readonly texts: readonly string[];
  /**
   * Kind letters of the node's children in document order — `E` element, `T`
   * text-ish, `C` comment, `X` other — with the located edited element skipped.
   * Catches reorders that aligned-list comparison cannot (e.g. text vs comment
   * inside one element).
   */
  readonly order: string;
  /** The node's ancestor chain — interned, compared by reference. */
  readonly chain: Chain;
}

/** Where the located edited element sits — used by the move check. */
interface MatchPosition {
  readonly tag: string;
  /**
   * The element's own frame — its `index` among ALL of its parent's child nodes
   * and the parent-linked chain of frames above it. The `/`-joined index path
   * IS the position: two parents sharing a tag chain (and even the same
   * element-sibling index) still produce different index paths.
   */
  readonly frame: Frame;
}

interface Collected {
  readonly list: readonly NodeSummary[];
  readonly match: MatchPosition | undefined;
}

const attrsOf = (element: Element): string =>
  element.attrs
    .map(
      (attr) =>
        `${attr.prefix === undefined ? "" : `${attr.prefix}:`}${attr.name}=${JSON.stringify(attr.value)}`,
    )
    .sort()
    .join(" ");

const directTextsOf = (element: Element): readonly string[] =>
  element.childNodes
    .filter((child): child is DefaultTreeAdapterTypes.TextNode => "value" in child)
    .map((child) => child.value);

/** Children as parse5 exposes them: <template> contents live in `.content`, not `childNodes`. */
const childrenOf = (node: AnyNode): readonly AnyNode[] => {
  if (!("childNodes" in node)) return [];
  return "content" in node ? node.content.childNodes : node.childNodes;
};

/** The interned child chain for (parent, tag) — created once per unique pair. */
const childChain = (parent: Chain, tag: string, stats?: DiffStructureStats): Chain => {
  const kids = (parent.kids ??= new Map<string, Chain>());
  let chain = kids.get(tag);
  if (chain === undefined) {
    chain = { tag, parent };
    kids.set(tag, chain);
    if (stats !== undefined) stats.chainsCreated += 1;
  }
  return chain;
};

/**
 * The `/`-joined ancestor string of a chain, materialized at most once per
 * unique chain — called only when a diff is actually reported, so identical
 * documents never build a single string.
 */
const chainString = (chain: Chain, stats?: DiffStructureStats): string => {
  if (chain.str === undefined) {
    if (stats !== undefined) stats.chainStringsBuilt += 1;
    const parts: string[] = [];
    for (let at = chain; at.parent !== null; at = at.parent) parts.push(at.tag);
    chain.str = parts.reverse().join("/");
  }
  return chain.str;
};

interface Frame {
  readonly node: AnyNode;
  readonly chain: Chain;
  /** Index among ALL of the parent's child nodes — text and comment count too. */
  readonly index: number;
  /** The parent's frame, or null at document level — the position's spine. */
  readonly parent: Frame | null;
}

/**
 * Resolved defensive bounds for one run — parse5 trees cannot cycle, but a
 * hostile or corrupt tree shape must fail loud instead of hanging or eating
 * memory. Defaults and validation are shared with the DOM-walking checker
 * (`resolveWalkLimits` in `no-elements-from-data.ts`) so the two stay
 * consistent; `options.limits` can shrink them for tests.
 */
interface ResolvedLimits {
  readonly maxVisited: number;
  readonly maxChildren: number;
}

/**
 * Pushes one frame per child in reverse so pops follow document order. Each
 * frame carries its index among ALL siblings and a link to the parent frame —
 * together those are the node's full child-index position path, built O(1) per
 * node. Never spreads children into a call — a parent with hundreds of
 * thousands of children would hit the engine's argument-count limit
 * (RangeError).
 */
const pushChildren = (
  stack: Frame[],
  kids: readonly AnyNode[],
  chain: Chain,
  parent: Frame | null,
  maxChildren: number,
): void => {
  if (kids.length > maxChildren) {
    throw new CheckerInternalError(
      `a node lists ${String(kids.length)} children — above the ${String(maxChildren)} bound`,
    );
  }
  for (let i = kids.length - 1; i >= 0; i -= 1) {
    const child = kids[i];
    if (child === undefined) continue;
    stack.push({ node: child, chain, index: i, parent });
  }
};

/**
 * Calls the caller's locator, boxing any error it throws in {@link CallerError}
 * so the outermost wrapper can rethrow the ORIGINAL value untouched — a caller
 * bug is never relabeled a checker defect.
 */
const callLocator = (locator: EditedElementLocator, element: Element): boolean => {
  try {
    const matched: unknown = locator(element);
    return matched === true;
  } catch (error) {
    throw new CallerError(error);
  }
};

/**
 * Kind letters of `kids` in order — `E` element, `C` comment (including bogus
 * comments like `<?x>`), `T` text/cdata-ish, `X` anything else. The located
 * edited element is skipped: the edit's own position is judged by the `moved`
 * check, not by its parent's order signature.
 */
const orderSignature = (
  kids: readonly AnyNode[],
  edited: EditedElementLocator | undefined,
): string => {
  let sig = "";
  for (const child of kids) {
    if ("tagName" in child) {
      if (edited === undefined || !callLocator(edited, child)) sig += "E";
    } else if (child.nodeName === "#comment") {
      sig += "C";
    } else if ("value" in child || "data" in child) {
      sig += "T";
    } else {
      sig += "X";
    }
  }
  return sig;
};

const collect = (
  document: DefaultTreeAdapterTypes.Document,
  edited: EditedElementLocator | undefined,
  label: string,
  rootChain: Chain,
  limits: ResolvedLimits,
  stats?: DiffStructureStats,
): Collected => {
  const list: NodeSummary[] = [];
  const matches: MatchPosition[] = [];
  const visited = new Set<AnyNode>();
  // An explicit stack, not recursion — corpus documents nest thousands deep.
  const stack: Frame[] = [];
  pushChildren(stack, childrenOf(document), rootChain, null, limits.maxChildren);
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    if (stats !== undefined) stats.nodesVisited += 1;
    const { node, chain } = frame;
    if (visited.has(node)) {
      throw new CheckerInternalError(
        "diffStructure revisited a node — the parse5 tree is cyclic or aliased",
      );
    }
    visited.add(node);
    if (visited.size > limits.maxVisited) {
      throw new CheckerInternalError(
        `diffStructure visited more than ${String(limits.maxVisited)} nodes — refusing to continue`,
      );
    }
    if ("tagName" in node) {
      if (edited !== undefined && callLocator(edited, node)) {
        matches.push({ tag: node.tagName, frame });
        if (matches.length > 1) {
          throw new ViolationError(
            `edited locator matched ${String(matches.length)} elements in the ${label} document — it must identify at most one element`,
          );
        }
        continue;
      }
      const kids = childrenOf(node);
      list.push({
        node: "element",
        tag: node.tagName,
        attrs: attrsOf(node),
        texts: directTextsOf(node),
        order: orderSignature(kids, edited),
        chain,
      });
      if (kids.length > 0) {
        pushChildren(
          stack,
          kids,
          childChain(chain, node.tagName, stats),
          frame,
          limits.maxChildren,
        );
      }
      continue;
    }
    if (node.nodeName === "#comment" && "data" in node) {
      // Also catches bogus comments — `<?x>` and `<!x>` parse to comment nodes.
      list.push({
        node: "comment",
        tag: "#comment",
        attrs: "",
        texts: [node.data],
        order: "",
        chain,
      });
      continue;
    }
    if (node.nodeName === "#documentType") {
      const attrs =
        `name=${JSON.stringify(node.name)} ` +
        `publicId=${JSON.stringify(node.publicId)} ` +
        `systemId=${JSON.stringify(node.systemId)}`;
      list.push({ node: "doctype", tag: "!doctype", attrs, texts: [], order: "", chain });
      continue;
    }
    pushChildren(stack, childrenOf(node), chain, frame, limits.maxChildren);
  }
  return { list, match: matches[0] };
};

/** Whether two frames sit at the same full child-index position. */
const sameIndexPath = (a: Frame | null, b: Frame | null): boolean => {
  let x = a;
  let y = b;
  while (x !== null && y !== null) {
    if (x.index !== y.index) return false;
    x = x.parent;
    y = y.parent;
  }
  return x === null && y === null;
};

/** The frame's `/`-joined child-index path from the document down. */
const indexPathOf = (frame: Frame | null): string => {
  const parts: number[] = [];
  for (let at = frame; at !== null; at = at.parent) parts.push(at.index);
  return parts.reverse().join("/");
};

const pathOf = (summary: NodeSummary, stats?: DiffStructureStats): string => {
  const ancestors = chainString(summary.chain, stats);
  return ancestors === "" ? summary.tag : `${ancestors}/${summary.tag}`;
};

/** Own-text display: the single text node as itself, several as a JSON list. */
const textOf = (texts: readonly string[]): string =>
  texts.length === 1 ? (texts[0] ?? "") : JSON.stringify(texts);

/** Element-wise compare of the ordered direct-text lists. */
const sameTexts = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * Parses both documents with parse5 (scripting OFF — `<noscript>` stays markup, matching
 * the server-side reading) and compares every node outside `edited`, index-aligned in
 * document order. An empty result means the edit stayed inside its subtree.
 *
 * The edited subtree is excluded wherever it lands — but when the locator matches
 * exactly once in each document, its full child-index path (every ancestor's index
 * among ALL its parent's child nodes, text and comments included) is still
 * compared, and a change is reported as `moved` unless `options.allowMove`.
 *
 * Behind the single outermost wrapper every checker shares (see
 * `toCheckerError`): a judgment or internal diagnostic is rethrown unchanged,
 * a throwing `edited` locator propagates its ORIGINAL error (it is the
 * caller's own function — never relabeled a checker defect), and any other
 * thrown value becomes `CheckerInternalError` — no raw error can escape.
 */
export const diffStructure = (
  beforeHtml: string,
  afterHtml: string,
  edited?: EditedElementLocator,
  options?: DiffStructureOptions,
): StructureDiff[] => {
  try {
    return diffStructureImpl(beforeHtml, afterHtml, edited, options);
  } catch (error) {
    return toCheckerError("diffStructure", error);
  }
};

const diffStructureImpl = (
  beforeHtml: string,
  afterHtml: string,
  edited?: EditedElementLocator,
  options?: DiffStructureOptions,
): StructureDiff[] => {
  // Every option field is read exactly once, inside this one guard, at entry —
  // a hostile getter or a Proxy `get` trap on `options` must surface as
  // CheckerInternalError, never a raw escape. After this point nothing touches
  // `options` again.
  let limitsOption: WalkLimits | undefined;
  let statsOption: unknown;
  let allowMoveOption: unknown;
  try {
    limitsOption = options?.limits;
    statsOption = options?.stats;
    allowMoveOption = options?.allowMove;
  } catch (error) {
    throw new CheckerInternalError(`options could not be read: ${errorText(error)}`, {
      cause: error,
    });
  }
  if (allowMoveOption !== undefined && typeof allowMoveOption !== "boolean") {
    throw new CheckerInternalError(
      `options.allowMove must be a boolean — got ${safeShow(allowMoveOption)}`,
    );
  }
  if (
    statsOption !== undefined &&
    (typeof statsOption !== "object" || statsOption === null || Array.isArray(statsOption))
  ) {
    throw new CheckerInternalError(
      `options.stats must be an object — got ${Array.isArray(statsOption) ? "an array" : safeShow(statsOption)}`,
    );
  }
  const allowMove = allowMoveOption;
  const statsGiven = statsOption as DiffStructureStats | undefined;
  const limits: ResolvedLimits = resolveWalkLimits(limitsOption);
  // Counter writes go to a LOCAL object and are copied back once, at the end —
  // a hostile `stats` (frozen, Proxy `set` trap) cannot throw mid-walk.
  const localStats: DiffStructureStats = {
    nodesVisited: 0,
    chainsCreated: 0,
    chainStringsBuilt: 0,
  };
  const stats = statsGiven === undefined ? undefined : localStats;
  // One root chain shared by both collects — identical ancestor chains across
  // the documents intern to the same object, so `b.chain === a.chain` is
  // equality and `!==` is a real difference.
  const rootChain: Chain = { tag: "", parent: null, str: "" };
  const before = collect(
    parse(beforeHtml, { scriptingEnabled: false }),
    edited,
    "before",
    rootChain,
    limits,
    stats,
  );
  const after = collect(
    parse(afterHtml, { scriptingEnabled: false }),
    edited,
    "after",
    rootChain,
    limits,
    stats,
  );
  const diffs: StructureDiff[] = [];
  const count = Math.max(before.list.length, after.list.length);
  for (let i = 0; i < count; i += 1) {
    const b = before.list[i];
    const a = after.list[i];
    if (b === undefined) {
      if (a !== undefined) {
        diffs.push({
          index: i,
          kind: "extra-after",
          path: pathOf(a, stats),
          before: undefined,
          after: pathOf(a, stats),
        });
      }
      continue;
    }
    if (a === undefined) {
      diffs.push({
        index: i,
        kind: "missing-after",
        path: pathOf(b, stats),
        before: pathOf(b, stats),
        after: undefined,
      });
      continue;
    }
    if (b.node !== a.node) {
      diffs.push({
        index: i,
        kind: "node-kind",
        path: pathOf(b, stats),
        before: b.node,
        after: a.node,
      });
      continue;
    }
    if (b.tag !== a.tag)
      diffs.push({ index: i, kind: "tag", path: pathOf(b, stats), before: b.tag, after: a.tag });
    if (b.attrs !== a.attrs)
      diffs.push({
        index: i,
        kind: "attributes",
        path: pathOf(b, stats),
        before: b.attrs,
        after: a.attrs,
      });
    if (!sameTexts(b.texts, a.texts))
      diffs.push({
        index: i,
        kind: "own-text",
        path: pathOf(b, stats),
        before: textOf(b.texts),
        after: textOf(a.texts),
      });
    if (b.order !== a.order)
      diffs.push({
        index: i,
        kind: "child-order",
        path: pathOf(b, stats),
        before: b.order,
        after: a.order,
      });
    if (b.chain !== a.chain)
      diffs.push({
        index: i,
        kind: "ancestors",
        path: pathOf(b, stats),
        before: chainString(b.chain, stats),
        after: chainString(a.chain, stats),
      });
  }
  const { match: beforeMatch } = before;
  const { match: afterMatch } = after;
  if (
    allowMove !== true &&
    beforeMatch !== undefined &&
    afterMatch !== undefined &&
    !sameIndexPath(beforeMatch.frame, afterMatch.frame)
  ) {
    const beforeAncestors = chainString(beforeMatch.frame.chain, stats);
    diffs.push({
      index: -1,
      kind: "moved",
      path: `${beforeAncestors}/${beforeMatch.tag}`,
      before: indexPathOf(beforeMatch.frame),
      after: indexPathOf(afterMatch.frame),
    });
  }
  // Copy the counters onto the caller's object once, at the end — the object
  // itself may be hostile (frozen, Proxy `set` trap), so the write-back is
  // guarded like the read at entry.
  if (statsGiven !== undefined) {
    try {
      statsGiven.nodesVisited = localStats.nodesVisited;
      statsGiven.chainsCreated = localStats.chainsCreated;
      statsGiven.chainStringsBuilt = localStats.chainStringsBuilt;
    } catch (error) {
      throw new CheckerInternalError(`options.stats could not be written: ${errorText(error)}`, {
        cause: error,
      });
    }
  }
  return diffs;
};
