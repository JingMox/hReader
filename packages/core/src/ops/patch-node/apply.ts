// This layer: patch's pure transformation (validate → locate → rewrite only the target's source span → re-inject fragment IDs); no IO, no input mutation.

import type { Diagnostic, HtmlElementNode, HtmlNode, SourceSpan } from "../../html/constants";
import { ARTICLE_TAG, HR_ID_ATTRIBUTE } from "../../html/constants";
import { injectNodeIds } from "../../html/inject";
import { injectSeedOf } from "../../html/seed";
import { parseHtml } from "../../html/parse";
import { serializeHtml } from "../../html/serialize";
import { ZERO_SPAN } from "../../html/span";
import { HrError } from "../../hr-error";
import { attributeValue, isPatchableTarget } from "./attrs";
import {
  PATCH_ACTIONS,
  ROOT_TARGET_ID,
  type PatchAction,
  type PatchOutcome,
  type PatchRequest,
  type ReplacedId,
} from "./constants";
import { assertFragmentFits } from "./content";
import { fragmentIdWarnings, parseFragmentWithDiagnostics } from "./fragment";
import { collectHrIds, stripHrIds } from "./ids";
import { findElement, parentElementOf } from "./locate";

/** A contentless `delete` is separated from the four content-required actions: later branches need no second "is html missing" judgment. */
type FragmentRequest =
  | { readonly action: "delete" }
  | { readonly action: Exclude<PatchAction, "delete">; readonly html: string };

interface Located {
  readonly target: HtmlElementNode;
  readonly targetId: string;
  /** The target is the outermost `<article>` itself: only replace / append allowed, and it swaps by "content region", not the whole element. */
  readonly isRoot: boolean;
}

interface Splice {
  readonly from: number;
  readonly to: number;
  readonly text: string;
  readonly newIds: readonly string[];
  readonly replacedIds: readonly ReplacedId[];
  /** The fragment's own parse diagnostics (e.g. a swallowed `duplicate_attribute`): floated up to the caller as warnings. */
  readonly warnings: readonly Diagnostic[];
}

interface Injected {
  readonly text: string;
  readonly newIds: readonly string[];
  /** The id the fragment root element gets after injection: `replace` maps the old id to the new id through it. */
  readonly rootId: string | undefined;
}

const NO_DIAGNOSTICS: readonly Diagnostic[] = [];

/** Under locations mode every element has a span (implicit skeletons are zero-width); here we only read it — "does the element exist" isn't answered. */
const spanOrZero = (target: HtmlElementNode): SourceSpan => ({ ...ZERO_SPAN, ...target.span });

const isKnownAction = (value: string): boolean => PATCH_ACTIONS.some((action) => action === value);

const fragmentRequestOf = (request: PatchRequest): FragmentRequest => {
  if (request.action === "delete") {
    if (request.html !== undefined) throw new HrError("invalid_input", "delete 不接受 html");
    return { action: "delete" };
  }
  if (request.html === undefined) throw new HrError("invalid_input", `${request.action} 需要 html`);
  return { action: request.action, html: request.html };
};

const rootRejection = (action: string): HrError =>
  new HrError(
    "invalid_input",
    `root 目标只支持 replace/append；${action} 会删掉或拆散 <article> 本身`,
  );

const locateById = (root: HtmlNode, targetId: string): HtmlElementNode => {
  const found = findElement(
    root,
    (node) => attributeValue(node.attrs, HR_ID_ATTRIBUTE) === targetId,
  );
  if (found === undefined) {
    // Not a single id in the whole document: not "the id is wrong" but this document was never normalized (B-03).
    if (collectHrIds(root).length === 0) {
      throw new HrError(
        "needs_normalize",
        `文档里没有任何 data-hr-id（目标 ${targetId}）：先 normalize 再 patch`,
      );
    }
    throw new HrError("node_not_found", `找不到 data-hr-id="${targetId}" 的元素`);
  }
  if (!isPatchableTarget(found)) {
    throw new HrError(
      "invalid_input",
      `data-hr-id="${targetId}" 落在 <${found.tag}> 上，patch 目标必须是可寻址且可作目标的块级元素`,
    );
  }
  return found;
};

const locateTarget = (root: HtmlNode, targetId: string): Located => {
  if (targetId.length === 0) throw new HrError("invalid_input", "targetId 不能为空");
  const article = findElement(root, (node) => node.tag === ARTICLE_TAG);
  if (targetId === ROOT_TARGET_ID) {
    if (article === undefined) throw new HrError("node_not_found", "文档里没有最外层 <article>");
    return { target: article, targetId, isRoot: true };
  }
  const target = locateById(root, targetId);
  // Judge by identity, not by tag: input like `<article id="root">` (an id colliding with the skeleton) must also take the root rule.
  return { target, targetId, isRoot: target === article };
};

/** #12's "canonical content": serialize after stripping `data-hr-id`; re-running doesn't "look changed" because of swapped IDs. */
const contentKey = (nodes: readonly HtmlNode[]): string =>
  serializeHtml({
    root: { kind: "document", children: nodes.map((node) => stripHrIds(node)) },
    diagnostics: NO_DIAGNOSTICS,
  });

/** A root target compares `<article>`'s children: identical canonical form after ID stripping means "content unchanged" (#12). */
const sameContent = (located: Located, fragment: HtmlNode): boolean =>
  contentKey(located.isRoot ? located.target.children : [located.target]) ===
  contentKey([fragment]);

const rangeFor = (
  span: SourceSpan,
  action: PatchAction,
  isRoot: boolean,
): { from: number; to: number } => {
  if (action === "insert_before") return { from: span.start, to: span.start };
  if (action === "insert_after") return { from: span.end, to: span.end };
  if (action === "append") return { from: span.innerEnd, to: span.innerEnd };
  return isRoot ? { from: span.innerStart, to: span.innerEnd } : { from: span.start, to: span.end };
};

/** A replaced node's ID disappears with it: remove it from the reserved set so a repeated patch can re-derive the same ID and stay idempotent. */
const withoutSelfId = (reserved: readonly string[], target: HtmlElementNode): readonly string[] => {
  const self = attributeValue(target.attrs, HR_ID_ATTRIBUTE);
  // When self is missing `id !== undefined` is always true — same effect as "return as-is", no extra branch needed.
  return reserved.filter((id) => id !== self);
};

/** Strip the IDs of the entire replaced span, so recomputing original IDs isn't forced onto `-2` suffixes that lose unchanged-subtree anchors (④). */
const withoutReplacedIds = (
  reserved: readonly string[],
  target: HtmlElementNode,
): readonly string[] => {
  const gone = new Set(collectHrIds(target));
  gone.add(String(attributeValue(target.attrs, HR_ID_ATTRIBUTE)));
  return reserved.filter((id) => !gone.has(id));
};

interface ReplaceScope {
  readonly reserved: readonly string[];
  /** The fragment root's original position in the document: doesn't apply to a `root` target. */
  readonly seed: ReturnType<typeof injectSeedOf>;
  /** The target id the fragment's new root should inherit: under `replace` the id belongs to the product — can't be recomputed with the new content. */
  readonly rootId: string | undefined;
}

/** `replace`'s reserved set, seed and root id: a `root` target strips only its own ID and doesn't inherit a root id. */
const replaceScopeOf = (
  root: HtmlNode,
  located: Located,
  reserved: readonly string[],
): ReplaceScope =>
  located.isRoot
    ? { reserved: withoutSelfId(reserved, located.target), seed: undefined, rootId: undefined }
    : {
        reserved: withoutReplacedIds(reserved, located.target),
        seed: injectSeedOf(root, located.target),
        rootId: attributeValue(located.target.attrs, HR_ID_ATTRIBUTE),
      };

const rootIdOf = (node: HtmlNode): string | undefined =>
  node.kind === "element" ? attributeValue(node.attrs, HR_ID_ATTRIBUTE) : undefined;

const injectFragment = (
  fragment: HtmlNode,
  scope: Pick<ReplaceScope, "reserved" | "seed" | "rootId">,
): Injected => {
  const injected = injectNodeIds(
    { root: fragment, diagnostics: NO_DIAGNOSTICS },
    {
      reserved: scope.reserved,
      insideArticle: true,
      rootSeed: scope.seed,
      rootId: scope.rootId,
    },
  );
  return {
    text: serializeHtml(injected.parsed),
    newIds: injected.injected,
    rootId: rootIdOf(injected.parsed.root),
  };
};

/** `from` = the id the fragment root brought, `to` = the target id the new root inherits; empty when there's no brought id or the target is root. */
const replacedIdsOf = (
  located: Located,
  action: PatchAction,
  fragmentRootId: string | undefined,
  injected: Injected,
): readonly ReplacedId[] => {
  if (action !== "replace" || located.isRoot) return [];
  const to = injected.rootId;
  if (fragmentRootId === undefined || to === undefined || to === fragmentRootId) return [];
  return [{ from: fragmentRootId, to }];
};

/** Whose children the fragment finally lands in: `append` lands inside the target itself; the other three land at the target's original position (parent container). */
const containerOf = (
  root: HtmlNode,
  located: Located,
  action: PatchAction,
): HtmlElementNode | undefined =>
  action === "append" ? located.target : parentElementOf(root, located.target);

/** `delete` is "replace the target's span with an empty string": no injection, no new ids, and naturally no warnings. */
const deleteSplice = (span: SourceSpan): Splice => ({
  from: span.start,
  to: span.end,
  text: "",
  newIds: [],
  replacedIds: [],
  warnings: [],
});

/** A zero-width span means the file has no source span for this element yet (an un-split implicit `<p>`): block `delete`/`replace`, allow insert-type actions. */
const assertByteSpan = (span: SourceSpan, targetId: string, action: PatchAction): void => {
  if (action !== "delete" && action !== "replace") return;
  if (span.start !== span.end) return;
  throw new HrError(
    "needs_normalize",
    `目标 ${targetId} 在文件里没有字节跨度（文档尚未 normalize 拆分内联段），先跑 \`hr normalize --write\``,
  );
};

const spliceFor = (
  root: HtmlNode,
  located: Located,
  request: FragmentRequest,
  reserved: readonly string[],
): Splice | undefined => {
  const span = spanOrZero(located.target);
  if (located.isRoot && request.action !== "replace" && request.action !== "append") {
    throw rootRejection(request.action);
  }
  assertByteSpan(span, located.targetId, request.action);
  if (request.action === "delete") return deleteSplice(span);
  // Fragment parse diagnostics are no longer silently dropped: `duplicate_attribute` and friends mean "the written bytes lost something" — the user must see it.
  const {
    root: fragment,
    warnings,
    rootId: fragmentRootId,
  } = parseFragmentWithDiagnostics(request.html);
  const container = containerOf(root, located, request.action);
  if (container !== undefined) assertFragmentFits(container, fragment);
  // Identical content returns as-is without re-injection (otherwise repeating the same patch keeps swapping IDs).
  if (request.action === "replace" && sameContent(located, fragment)) return undefined;
  const scope =
    request.action === "replace"
      ? replaceScopeOf(root, located, reserved)
      : { reserved, seed: undefined, rootId: undefined };
  const injected = injectFragment(fragment, scope);
  return {
    ...rangeFor(span, request.action, located.isRoot),
    ...injected,
    replacedIds: replacedIdsOf(located, request.action, fragmentRootId, injected),
    warnings: [...warnings, ...fragmentIdWarnings(fragmentRootId, injected.rootId)],
  };
};

/** Pure string in/out: only splices the target element's source span; re-patching equivalent content produces no new IDs and doesn't change the file. */
export const applyPatch = (html: string, request: PatchRequest): PatchOutcome => {
  if (!isKnownAction(request.action)) {
    throw new HrError("invalid_input", `未知 action：${request.action}`);
  }
  const fragmentRequest = fragmentRequestOf(request);
  const parsed = parseHtml(html, { locations: true });
  const located = locateTarget(parsed.root, request.targetId);
  const splice = spliceFor(parsed.root, located, fragmentRequest, collectHrIds(parsed.root));
  if (splice === undefined) {
    return { html, newIds: [], replacedIds: [], changed: false, warnings: [] };
  }
  // Reaching here means bytes definitely changed: the equivalence branch already returned above.
  return {
    html: `${html.slice(0, splice.from)}${splice.text}${html.slice(splice.to)}`,
    newIds: splice.newIds,
    replacedIds: splice.replacedIds,
    changed: true,
    warnings: splice.warnings,
  };
};
