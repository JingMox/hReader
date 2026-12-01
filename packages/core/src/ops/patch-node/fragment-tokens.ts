// This layer: fragment token-level self-verification and root-level content-node judgment (tokenizer counts, wrapper-ancestor escapes, root list); no tree building, no IO.

import { Tokenizer } from "parse5";
import type { TokenHandler } from "parse5";

import type { HtmlElementNode, HtmlNode } from "../../html/constants";
import { drainStack } from "../../html/stack";
import { HrError } from "../../hr-error";

const SHELL_TAGS: ReadonlySet<string> = new Set(["html", "head", "body"]);

export const isContentNode = (node: HtmlNode): boolean => {
  if (node.kind === "element" || node.kind === "comment") return true;
  return node.kind === "text" && node.value.trim().length > 0;
};

/** The shell level (document → html → head/body) may repeat: non-shell nodes are candidate roots, the rest keep descending. */
export const shellChildren = (node: HtmlNode): readonly HtmlNode[] | undefined => {
  if (node.kind === "document") return node.children;
  if (node.kind === "element" && SHELL_TAGS.has(node.tag)) return node.children;
  return undefined;
};

export const contentNodesOf = (root: HtmlNode): readonly HtmlNode[] => {
  const candidates: HtmlNode[] = [];
  const stack: HtmlNode[] = [root];
  for (const node of drainStack(stack)) {
    const children = shellChildren(node);
    if (children !== undefined) {
      for (const child of children) stack.push(child);
      continue;
    }
    if (isContentNode(node)) candidates.push(node);
  }
  return candidates;
};

export const singleElementOf = (candidates: readonly HtmlNode[]): HtmlElementNode => {
  const [only] = candidates;
  if (candidates.length === 1 && only?.kind === "element") return only;
  // Exactly one root but it isn't an element (comment/plain text): the message must differ from "wrong root count", else seeing "actually 1" the user thinks the program miscounted.
  if (candidates.length === 1) {
    throw new HrError("invalid_fragment", "片段的根不是元素（是注释或纯文本），请给一个元素");
  }
  throw new HrError(
    "invalid_fragment",
    `片段必须恰好有一个根元素（实际 ${String(candidates.length)} 个根级内容节点）`,
  );
};

/** Dedupe tag names in the message into `<a>/<b>` form so the user can see which elements were dropped. */
const tagListOf = (tags: readonly string[]): string =>
  [...new Set(tags)].map((tag) => (tag === "文本" ? tag : `<${tag}>`)).join("/");

/**
 * The tokenizer treats raw-text/RCDATA container contents as literal text and produces no child tokens:
 * when counting, skip whole sections by tag name, otherwise `<textarea><b>x</b></textarea>` would be
 * misjudged as "lost `<b>`". The list corresponds one-to-one with parse5's `_switchToTextParsing` /
 * `TokenizerMode` call sites.
 */
const TEXT_ONLY_TAGS: ReadonlySet<string> = new Set([
  "iframe",
  "noembed",
  "noframes",
  "plaintext",
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
]);

/** Elements the parser supplies on its own: `<table><tr>` gets `<tbody>`, `<table><col>` gets `<colgroup>` — the fragment doesn't contain these tokens. */
const IMPLIED_ELEMENTS: ReadonlySet<string> = new Set([
  "body",
  "colgroup",
  "head",
  "html",
  "tbody",
]);

export interface FragmentTokens {
  readonly startTags: readonly string[];
  /** An end tag in the fragment that closed a wrapper ancestor (e.g. `</table>` under a `<tbody>` target); undefined if none. */
  readonly closedAncestor: string | undefined;
}

/** Counting state shared across tokenizer callbacks: extracted as an object so each callback doesn't grow its own pile of branches. */
interface Scanning {
  readonly ancestors: readonly string[];
  readonly startTags: string[];
  readonly openAncestors: Map<string, number>;
  textOnly: string | undefined;
  closedAncestor: string | undefined;
}

const noteStartTag = (scan: Scanning, tagName: string): void => {
  if (scan.textOnly !== undefined) return;
  scan.startTags.push(tagName);
  if (TEXT_ONLY_TAGS.has(tagName)) {
    scan.textOnly = tagName;
    return;
  }
  if (!scan.ancestors.includes(tagName)) return;
  scan.openAncestors.set(tagName, (scan.openAncestors.get(tagName) ?? 0) + 1);
};

const noteEndTag = (scan: Scanning, tagName: string): void => {
  if (scan.textOnly !== undefined) {
    if (tagName === scan.textOnly) scan.textOnly = undefined;
    return;
  }
  if (!scan.ancestors.includes(tagName)) return;
  const depth = scan.openAncestors.get(tagName) ?? 0;
  if (depth === 0) {
    scan.closedAncestor ??= tagName;
    return;
  }
  scan.openAncestors.set(tagName, depth - 1);
};

const noop = (): void => undefined;

const handlerOf = (scan: Scanning): TokenHandler => ({
  onStartTag: (token) => {
    noteStartTag(scan, token.tagName);
  },
  onEndTag: (token) => {
    noteEndTag(scan, token.tagName);
  },
  onComment: noop,
  onDoctype: noop,
  onEof: noop,
  onCharacter: noop,
  onNullCharacter: noop,
  onWhitespaceCharacter: noop,
});

/**
 * Walk the raw fragment with parse5's `Tokenizer` (shared implementation with tree building): count only
 * `startTag`s and the close depth of wrapper ancestors. No hand-written scanner: a hand-written scanner and
 * the scanned parser would be wrong together.
 */
export const scanTokens = (html: string, ancestors: readonly string[]): FragmentTokens => {
  const scan: Scanning = {
    ancestors,
    startTags: [],
    openAncestors: new Map(),
    textOnly: undefined,
    closedAncestor: undefined,
  };
  new Tokenizer({}, handlerOf(scan)).write(html, true);
  return { startTags: scan.startTags, closedAncestor: scan.closedAncestor };
};

/** An end tag like `</table>` that closes a wrapper ancestor: content written after it gets squeezed outside the wrapper and is invisible in projection. */
export const assertNoAncestorClosed = (
  tokens: FragmentTokens,
  ancestors: readonly string[],
): void => {
  if (tokens.closedAncestor === undefined) return;
  const closed = tokens.closedAncestor;
  const wrapper = ancestors.map((tag) => `<${tag}>`).join("");
  // Closing the outer `<table>` also closes deeper wrapper ancestors (`tbody`) — the message must name both sides.
  const inner = ancestors
    .filter((tag) => tag !== closed)
    .map((tag) => `<${tag}>`)
    .join("");
  const note = inner.length === 0 ? "" : `，连带包装祖先 ${wrapper} 里的 ${inner}`;
  throw new HrError(
    "invalid_input",
    `片段闭合了外层的 <${closed}>${note}：` +
      "片段里出现它的结束标签，后面写的内容会被挤到包装器之外、静默丢失；" +
      `请去掉 </${closed}>，把要插入的内容放进片段根元素`,
  );
};

/** Count parsed elements by tag name (`walkElements` carries probes, but only tags are counted here). */
const tagCountsOf = (root: HtmlNode): Map<string, number> => {
  const counts = new Map<string, number>();
  const stack: HtmlNode[] = [root];
  for (const node of drainStack(stack)) {
    if (node.kind !== "element" && node.kind !== "document") continue;
    if (node.kind === "element") counts.set(node.tag, (counts.get(node.tag) ?? 0) + 1);
    for (const child of node.children) stack.push(child);
  }
  return counts;
};

/**
 * Token-level self-verification: the parsed elements must account for every start tag the tokenizer counted.
 * In `select`/`template`/table contexts the parser **ignores whole classes** of start tags (`<select><div>`,
 * `<td><tr>`); that content is simply gone when written out, while "exactly one root after parsing" can't
 * see it. Wrapper ancestors (not in fragment tokens) and parser-supplied implicit elements
 * (`html/head/body/tbody/colgroup`) aren't counted.
 */
export const assertTokensSurvived = (
  tokens: FragmentTokens,
  root: HtmlNode,
  ancestors: readonly string[],
): void => {
  const present = tagCountsOf(root);
  for (const ancestor of ancestors) {
    present.set(ancestor, (present.get(ancestor) ?? 0) - 1);
  }
  const dropped: string[] = [];
  for (const tag of tokens.startTags) {
    const count = present.get(tag) ?? 0;
    if (count > 0) {
      present.set(tag, count - 1);
      continue;
    }
    if (!IMPLIED_ELEMENTS.has(tag)) dropped.push(tag);
  }
  if (dropped.length === 0) return;
  throw new HrError(
    "invalid_input",
    `片段里有 ${String(dropped.length)} 个元素在解析时被丢弃（${tagListOf(dropped)}）：` +
      "常见于 <select>/<template>/表格上下文，解析器按内容模型直接忽略这些起始标签；" +
      "写出去的字节里不会包含它们，请改写片段或换一个能容纳这些元素的容器",
  );
};

/** The root-to-target path (incl. the target): judging "which nodes are wrappers" requires the global view, not just the fragment projection. */
const pathToNode = (root: HtmlNode, target: HtmlNode): readonly HtmlNode[] | undefined => {
  if (root === target) return [root];
  if (root.kind !== "element" && root.kind !== "document") return undefined;
  for (const child of root.children) {
    const path = pathToNode(child, target);
    if (path !== undefined) return [root, ...path];
  }
  return undefined;
};

/** Nodes not inside the wrapping container, not the parser shell (`html`/`body`), yet belonging to the fragment content: the squeezed-out batch. */
const isStray = (node: HtmlNode, inside: boolean, wrappers: ReadonlySet<HtmlNode>): boolean => {
  if (inside || wrappers.has(node)) return false;
  const shell = node.kind === "element" && SHELL_TAGS.has(node.tag);
  return !shell && isContentNode(node);
};

/** Nodes outside the wrapping container yet belonging to "fragment content": the products of foster parenting / silent rearrangement. */
const straysOf = (
  root: HtmlNode,
  context: HtmlNode,
  wrappers: ReadonlySet<HtmlNode>,
): readonly HtmlNode[] => {
  const strays: HtmlNode[] = [];
  const stack: { readonly node: HtmlNode; readonly inside: boolean }[] = [
    { node: root, inside: false },
  ];
  for (const item of drainStack(stack)) {
    const inside = item.inside || item.node === context;
    if (isStray(item.node, inside, wrappers)) strays.push(item.node);
    if (item.node.kind !== "element" && item.node.kind !== "document") continue;
    for (const child of item.node.children) stack.push({ node: child, inside });
  }
  return strays;
};

/**
 * Content outside the wrapper: foster parenting moves `<p>`/text inside `<td>` to before `<table>`,
 * and the root list only takes children of the deepest container ⇒ that part would be silently dropped.
 * Only "the container itself + its ancestors" (the `html`/`body` shell, the wrapping chain) count as
 * wrappers; every other content node is an escapee.
 */
export const assertNothingEscaped = (root: HtmlNode, chain: readonly HtmlElementNode[]): void => {
  const context = chain.at(-1);
  if (context === undefined) return;
  const wrappers = new Set<HtmlNode>([...(pathToNode(root, context) ?? []), ...chain]);
  const strays = straysOf(root, context, wrappers);
  if (strays.length === 0) return;
  const labels = tagListOf(strays.map((node) => (node.kind === "element" ? node.tag : "文本")));
  throw new HrError(
    "invalid_input",
    `片段里有 ${String(strays.length)} 个节点被解析器移到了包装容器之外（${labels}）：` +
      "写出去解析回来不在包装器的同一位置，投影时会被静默丢掉；" +
      "片段请只包含要插入的那一个根元素，不要把内容放到表格/下拉结构之外",
  );
};
