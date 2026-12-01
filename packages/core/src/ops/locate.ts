// This layer: the single implementation of the two `<nodeId|selector>` interpretations (selector first, then node id); doesn't modify the tree, no serialization, no shell judgment.
// Why it sits at `ops/` top level: both `read` and `patch` are its callers — it isn't a `readNode` internal;
// it only borrows `read-node/`'s selector grammar and pre-order resolution (those two are `readNode` implementation details, not public).
// `read` and `patch` share it: the two commands must resolve the same string to the same node (same input → same id);
// each writing its own "retry chain" would drift.

import type { ParsedHtml } from "../html/constants";
import { HR_ID_PATTERN } from "../html/constants";
import { HrError } from "../hr-error";
import { identifierOf } from "./read-node/attrs";
import { resolveSelector } from "./read-node/resolve";
import { parseSelector } from "./read-node/selector";

/** The result of one locate: `selector` is the string fed to `readNode`, `nodeId` is the `data-hr-id` `patch` wants. */
export interface LocatedTarget {
  /** The string that actually took effect on hit: the original string (selector hit) or `[data-hr-id="…"]` (id hit). */
  readonly selector: string;
  /** The matched element's own `data-hr-id`; `undefined` when the element isn't addressable (e.g. `<em>`). */
  readonly nodeId: string | undefined;
  /** Total matched elements (including non-addressable ones). */
  readonly matches: number;
  /** Matched elements that have `data-hr-id`. */
  readonly addressable: number;
  /** The first `CANDIDATE_LIMIT` `data-hr-id`s in document order (for the ambiguity message). */
  readonly candidates: readonly string[];
}

const idSelectorOf = (target: string): string => `[data-hr-id="${target}"]`;
/** Type predicate: `attemptOrFailure` only admits `HrError` into `Attempt.failure`; everything else is rethrown on the spot. */
const isRetriable = (error: unknown): error is HrError =>
  error instanceof HrError &&
  (error.code === "invalid_selector" || error.code === "node_not_found");

const locatedFrom = (
  selector: string,
  resolved: ReturnType<typeof resolveSelector>,
): LocatedTarget => ({
  selector,
  nodeId: identifierOf(resolved.node),
  matches: resolved.matches,
  addressable: resolved.addressable,
  candidates: resolved.ids,
});

/**
 * Both hops missed. The code is decided **here**, by **why this hop failed** (the failure code), not by
 * what the target string looks like: `#`, spaces, `>` aren't id characters — judging by surface shape
 * would stuff "grammar passed, just zero hits" into the syntax branch (`#S2`/`#nope`/
 * `article > div:nth-of-type(9)` once reported `invalid_selector` + `reason:"syntax"` while the message
 * self-contradictorily said "no node matched", and the same string through `readNode` is `node_not_found`).
 * Either hop reporting `node_not_found` ⇒ that hop's grammar passed, so the whole thing is "not found";
 * only both hops being `invalid_selector` is a writing mistake. `HR_ID_PATTERN` only decides whether the
 * second hop gets tried (before `idSelectorOf`); it plays no part in the code judgment. The message says
 * **one sentence** with the user-typed string as subject (not `[data-hr-id="…"]`): the other hop's process
 * is debug info — stitching both for the user only yields a self-contradictory message.
 */
const bothFailed = (target: string, bySelector: HrError, byId: HrError | undefined): never => {
  const quoted = JSON.stringify(target);
  if (bySelector.code === "node_not_found") {
    // The selector hop's grammar passed and merely didn't hit: the message says no-match — it mustn't switch to calling it an id.
    throw new HrError("node_not_found", `文档里没有匹配 ${quoted} 的节点。`);
  }
  if (byId?.code === "node_not_found") {
    throw new HrError("node_not_found", `文档里没有 id 为 ${quoted} 的节点。`);
  }
  throw new HrError("invalid_selector", `选择器 ${quoted} 无法解析：${bySelector.message}`, {
    data: { reason: "syntax" },
  });
};

const attempt = (parsed: ParsedHtml, selector: string): LocatedTarget =>
  locatedFrom(selector, resolveSelector(parsed.root, parseSelector(selector), selector));

/** One hop's result: either a hit, or a retriable failure reason retained (the message needs it). The two members are mutually exclusive for later narrowing. */
type Attempt =
  | { readonly located: LocatedTarget; readonly failure: undefined }
  /** Can only be an `HrError` admitted by `isRetriable`: other exceptions are rethrown inside `attemptOrFailure`. */
  | { readonly located: undefined; readonly failure: HrError };

const attemptOrFailure = (parsed: ParsedHtml, selector: string): Attempt => {
  try {
    return { located: attempt(parsed, selector), failure: undefined };
  } catch (error: unknown) {
    if (!isRetriable(error)) throw error;
    return { located: undefined, failure: error };
  }
};

/**
 * Both interpretations hold: the selector hit an element, and the document really does have a `data-hr-id`
 * equal to this string. Don't pick a "priority": if `patch` guesses wrong it edits the wrong node without
 * error — silent priority can't buy that back. The message must offer both escape routes — with only the
 * id route, "the user actually meant that tag" becomes unwritable.
 */
const ambiguousTarget = (target: string, bySelector: LocatedTarget): never => {
  const ids = [...new Set([bySelector.nodeId, target])].filter(
    (id): id is string => id !== undefined,
  );
  const quoted = JSON.stringify(target);
  throw new HrError(
    "invalid_selector",
    `目标 ${quoted} 有两种解释，不替你选：按选择器命中 ${String(bySelector.matches)} 个元素，而文档里也另有一个 ` +
      `data-hr-id=${quoted} 的元素。按 id 取：'#${target}' 或 '[data-hr-id=${quoted}]'；` +
      `按标签取：用 '父标签 > ${target}:nth-of-type(n)' 这类带父级的形态。`,
    {
      data: {
        reason: "ambiguous",
        // With dual interpretation this means the number of options (2: one id + one selector), not the hit count.
        count: ids.length,
        matches: bySelector.matches,
        candidates: ids,
      },
    },
  );
};

/** Ambiguity: reuses `invalid_selector`, with cause and candidates in `data` (the message is for humans). */
const ambiguousPatchTarget = (target: string, located: LocatedTarget): never => {
  const more =
    located.addressable > located.candidates.length ? `…等 ${String(located.addressable)} 个` : "";
  throw new HrError(
    "invalid_selector",
    `选择器「${target}」命中 ${String(located.addressable)} 个可寻址元素，请给 id：${located.candidates.join("、")}${more}`,
    {
      data: {
        reason: "ambiguous",
        count: located.addressable,
        matches: located.matches,
        candidates: located.candidates,
      },
    },
  );
};

/**
 * `patch` wants **one** id: guessing one among multiple hits means editing the wrong node without error,
 * and when zero addressable elements match, the problem can't be pushed onto core's "can't find this id"
 * (an off-target error).
 */
export const patchTargetIdOf = (parsed: ParsedHtml, target: string): string => {
  const located = locateTarget(parsed, target);
  if (located.addressable > 1) return ambiguousPatchTarget(target, located);
  const id = located.addressable === 0 ? undefined : located.nodeId;
  if (id === undefined) {
    throw new HrError(
      "node_not_found",
      `目标 ${JSON.stringify(target)} 命中的元素没有 data-hr-id（不可寻址），patch 需要 id：改用可寻址的容器或祖先`,
    );
  }
  return id;
};

/**
 * The two interpretations' order is **no longer** a priority (which hop runs first only depends on which
 * can explain the string): when the selector hits, the id hop cross-checks — both holding means refusal;
 * when the selector misses, the id hop is the fallback (a bare id `hr-a1` lives by this).
 */
export const locateTarget = (parsed: ParsedHtml, target: string): LocatedTarget => {
  const bySelector = attemptOrFailure(parsed, target);
  // The id hop is only tried when the target **reaches** an id (`HR_ID_PATTERN` is used only here): `#`, spaces, `>` can't enter the id charset,
  // and force-fitting it into `[data-hr-id="article > div:nth-of-type(9)"]` only adds a "legal zero hit" unrelated to user input,
  // and that zero hit would misjudge a real grammar error like `p[` as `node_not_found`.
  const byId = HR_ID_PATTERN.test(target)
    ? attemptOrFailure(parsed, idSelectorOf(target))
    : undefined;
  if (bySelector.located !== undefined) {
    // The matched element is the same-named id itself (e.g. `[data-hr-id="h2"]`): both interpretations point at the same node — no ambiguity.
    const collides = byId?.located !== undefined && bySelector.located.nodeId !== target;
    return collides ? ambiguousTarget(target, bySelector.located) : bySelector.located;
  }
  if (byId?.located !== undefined) {
    return byId.located;
  }
  return bothFailed(target, bySelector.failure, byId?.failure);
};
