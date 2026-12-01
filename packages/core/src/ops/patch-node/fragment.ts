// This layer: fragment validation (parse error-tolerantly into a tree per HTML5, then validate exactly-one-root-element + table context + executable-content reject list) and stripping fragment-brought IDs; no ID assignment, no IO.

import type { Diagnostic, HtmlElementNode, HtmlNode } from "../../html/constants";
import { HR_ID_ATTRIBUTE } from "../../html/constants";
import { parseHtml } from "../../html/parse";
import { isEventAttribute, normalizedUrl } from "../../html/sanitize";
import { drainStack } from "../../html/stack";
import { HrError } from "../../hr-error";
import { checkLayout } from "../../layout/check";
import { attributeValueLoose, hasAttributeLoose } from "./attrs";
import {
  FORBIDDEN_TAGS,
  FORBIDDEN_VALUE_PREFIXES,
  SVG_CONTAINER,
  SVG_EVENT_TAGS,
} from "./constants";
import { stripHrIds } from "./ids";
import {
  assertNoAncestorClosed,
  assertNothingEscaped,
  assertTokensSurvived,
  contentNodesOf,
  isContentNode,
  scanTokens,
  shellChildren,
  singleElementOf,
} from "./fragment-tokens";
import { walkElements } from "./walk";

/**
 * When the fragment root is a table/select-structure element, parsing must wrap it in its ancestor chain:
 * parsed alone out of table context, the parser drops those tags (leaving literal text) or foster-parents
 * them out of the table. Wrapped in the ancestor chain, a "`<tr>` fragment" parses back as that `<tr>`.
 * Value = the open-tag sequence needed to make the fragment root a **direct child** of the deepest
 * container.
 */
const CONTEXT_ANCESTORS: Readonly<Record<string, readonly string[]>> = {
  colgroup: ["table"],
  col: ["table", "colgroup"],
  caption: ["table"],
  thead: ["table"],
  tbody: ["table"],
  tfoot: ["table"],
  tr: ["table", "tbody"],
  td: ["table", "tbody", "tr"],
  th: ["table", "tbody", "tr"],
  option: ["select"],
  optgroup: ["select"],
};

/** The fragment's first root-level tag name (lowercase); a pure-text fragment has no tag — returns undefined. */
const FIRST_TAG = /^\s*<\s*([a-zA-Z][a-zA-Z0-9-]*)/u;

const firstTagOf = (html: string): string | undefined => FIRST_TAG.exec(html)?.[1]?.toLowerCase();

/** Wrap the fragment in the ancestor chain and parse together; only fixed tag names are joined, no user input. */
const inContext = (html: string, ancestors: readonly string[]): string =>
  ancestors.map((tag) => `<${tag}>`).join("") +
  html +
  [...ancestors]
    .reverse()
    .map((tag) => `</${tag}>`)
    .join("");

const directChildTag = (node: HtmlNode, tag: string): HtmlElementNode | undefined => {
  // The caller only passes document or element (see `ancestorChainOf`'s root and `throughShells`'s stack — both hold only shells),
  // so the `[]` branch is a type-narrowing-only branch — unreachable.
  /* v8 ignore next */
  const children = node.kind === "element" || node.kind === "document" ? node.children : [];
  return children.find(
    (child): child is HtmlElementNode => child.kind === "element" && child.tag === tag,
  );
};

/**
 * Descend the ancestor chain to the deepest container element: prefer direct children at each level
 * (that's where the parser puts structure elements); only the first level needs to go through shells
 * (`document`/`html`/`head`/`body`). The whole chain is returned (every wrapper inside it); `contextOf`
 * takes the tail.
 */
const ancestorChainOf = (
  root: HtmlNode,
  ancestors: readonly string[],
): readonly HtmlElementNode[] => {
  const [first, ...rest] = ancestors;
  if (first === undefined) return [];
  const chain: HtmlElementNode[] = [];
  let node = directChildTag(root, first) ?? throughShells(root, first);
  if (node !== undefined) chain.push(node);
  for (const tag of rest) {
    // The parser either builds the whole wrapping chain or can't build it: anomalies are already covered by `throughShells` + `contextOf` below.
    /* v8 ignore next */
    if (node === undefined) break;
    node = directChildTag(node, tag);
    if (node !== undefined) chain.push(node);
  }
  return chain;
};

const contextOf = (root: HtmlNode, ancestors: readonly string[]): HtmlElementNode => {
  const chain = ancestorChainOf(root, ancestors);
  const context = chain.at(-1);
  // The context wrapping chain is written into the fragment by `inContext` before parsing; the parser can at most truncate it (becoming the previous error), never invent a chain.
  // So "incomplete chain / missing container" is only reachable via mutation proof (e.g. writing `CONTEXT_ANCESTORS` wrong) — unreachable on the normal path.
  /* v8 ignore start */
  if (chain.length !== ancestors.length || context === undefined) {
    throw new HrError(
      "invalid_fragment",
      `片段解析后找不到上下文容器 <${ancestors.join("><")}>；请检查片段结构`,
    );
  }
  /* v8 ignore stop */
  return context;
};

/** Look for the target tag only inside shell levels (`document`/`html`/`body`), never across content levels — content-level hierarchy is walked level by level by `contextOf`. */
const throughShells = (root: HtmlNode, tag: string): HtmlElementNode | undefined => {
  const stack: HtmlNode[] = [root];
  for (const node of drainStack(stack)) {
    const found = directChildTag(node, tag);
    if (found !== undefined) return found;
    // Defensive fallback (only mutation proof reaches it): the stack holds only the root (document) and shell elements, so `shellChildren` always has values for them;
    // and "the container didn't make it into the tree" can't reach here — `inContext` already wrote the wrapping tags into the fragment; a missing chain is `contextOf`'s `invalid_fragment`.
    /* v8 ignore start */
    for (const child of shellChildren(node) ?? []) stack.push(child);
  }
  return undefined;
};
/* v8 ignore stop */

const forbidden = (message: string): HrError => new HrError("forbidden_content", message);

/** `values`' separator only recognizes semicolons (SMIL spec): commas/whitespace belong to the same item and can't split. */
const LIST_SEPARATOR = ";";

const assertTagAllowed = (node: HtmlElementNode): void => {
  if (FORBIDDEN_TAGS.has(node.tag)) {
    throw forbidden(`片段含可执行/外部资源容器 <${node.tag}>，已拒绝`);
  }
  if (
    node.tag === "meta" &&
    (hasAttributeLoose(node.attrs, "http-equiv") || hasAttributeLoose(node.attrs, "charset"))
  ) {
    throw forbidden("片段含可改写文档行为的 <meta http-equiv|charset>，已拒绝");
  }
};

/** The one and only dangerous-scheme judgment site: shared by attribute values and SVG-animation values so two accountings can't drift. */
const forbiddenUrlOf = (raw: string): string | undefined =>
  FORBIDDEN_VALUE_PREFIXES.find((candidate) => normalizedUrl(raw).startsWith(candidate));

/**
 * List values (SMIL's `values`, and any attribute that can be written as `a;b`) must be judged **item by
 * item**: a `startsWith` on the whole string lets `values="safe;javascript:…"` slip straight through.
 */
const forbiddenInList = (raw: string): string | undefined => {
  for (const candidate of raw.split(LIST_SEPARATOR)) {
    const prefix = forbiddenUrlOf(candidate);
    if (prefix !== undefined) return prefix;
  }
  return undefined;
};

const assertAttributesAllowed = (node: HtmlElementNode): void => {
  for (const [name, value] of node.attrs) {
    if (isEventAttribute(name)) {
      throw forbidden(`片段含事件属性 ${name}（<${node.tag}>），已拒绝`);
    }
    const prefix = forbiddenInList(value);
    if (prefix !== undefined) {
      throw forbidden(`片段含 ${prefix} 取值（<${node.tag} ${name}>），已拒绝`);
    }
  }
};

/** When animation rewrites an "element-level URL attribute" it must be judged with the **same accounting** as a direct `href` (both item-by-item on `;`), otherwise it's a bypass surface. */
const ANIMATION_URL_TARGETS: ReadonlySet<string> = new Set(["href", "src", "xlink:href"]);

/** `values` is SMIL's semicolon list; `to/from/by` are single values (a semicolon inside a single value belongs to a relative URL itself). */
const ANIMATION_LIST_ATTRIBUTE = "values";
const ANIMATION_SINGLE_ATTRIBUTES: readonly string[] = ["to", "from", "by"];

const forbidValue = (node: HtmlElementNode, name: string, prefix: string): never => {
  throw forbidden(`片段含 SVG <${node.tag} ${name}="${prefix}…">（可写危险 URL），已拒绝`);
};

/** SVG animation elements can rewrite parent-node event attributes (`attributeName="onload"`) — must be judged in svg context separately. */
const assertAnimationAllowed = (node: HtmlElementNode): void => {
  if (!SVG_EVENT_TAGS.has(node.tag)) return;
  const target = normalizedUrl(attributeValueLoose(node.attrs, "attributename") ?? "");
  if (target.startsWith("on")) {
    throw forbidden(`片段含 SVG <${node.tag} attributeName="${target}">（可写事件处理器），已拒绝`);
  }
  if (!ANIMATION_URL_TARGETS.has(target)) return;
  for (const name of ANIMATION_SINGLE_ATTRIBUTES) {
    const prefix = forbiddenUrlOf(attributeValueLoose(node.attrs, name) ?? "");
    if (prefix !== undefined) forbidValue(node, name, prefix);
  }
  const values = attributeValueLoose(node.attrs, ANIMATION_LIST_ATTRIBUTE);
  const listPrefix = values === undefined ? undefined : forbiddenInList(values);
  if (listPrefix !== undefined) forbidValue(node, ANIMATION_LIST_ATTRIBUTE, listPrefix);
};

/** Judge only inside `<svg>` subtrees: same-named tags outside the tree can't rewrite parent attributes and mustn't be killed by mistake. */
const assertSvgAnimations = (svg: HtmlElementNode): void => {
  walkElements(svg, assertAnimationAllowed);
};

const assertNoForbiddenContent = (root: HtmlNode): void => {
  walkElements(root, (node) => {
    assertTagAllowed(node);
    assertAttributesAllowed(node);
    if (node.tag === SVG_CONTAINER) assertSvgAnimations(node);
  });
};

/**
 * Outward contract: illegal input must be `invalid_html`, not leak out as a TypeError.
 * `parseFragment` also has a token scan before `parseHtml`, so out-of-type input must be stopped here
 * first.
 */
function assertHtmlString(html: unknown): asserts html is string {
  if (typeof html !== "string") {
    throw new HrError("invalid_html", "parseFragment 只接受字符串；类型系统外的输入不可恢复");
  }
}

/** The fragment result's return face: `warnings` is the fragment's own parse diagnostics; `rootId` is the id the fragment root **explicitly brought** (taken before stripping). */
interface FragmentResult {
  readonly root: HtmlNode;
  readonly warnings: readonly Diagnostic[];
  /** The fragment's own `data-hr-id`, already discarded; `undefined` if it didn't bring one. */
  readonly rootId: string | undefined;
}

/**
 * A `data-hr-id` brought by the fragment root is always stripped: IDs can only be re-assigned by the
 * injector against the whole document. This version also returns parse diagnostics to the caller
 * (`applyPatch` floats them up as warnings); callers wanting just the tree use `parseFragment`.
 */
/**
 * An id brought by the fragment is always stripped (ids are generated by hreader): if a different id was
 * really thrown away it must be reported. `finalRootId` is the injected new root's id — matching the
 * fragment's own doesn't count as "ignored".
 */
export const fragmentIdWarnings = (
  fragmentRootId: string | undefined,
  finalRootId: string | undefined,
): readonly Diagnostic[] =>
  fragmentRootId === undefined || fragmentRootId === finalRootId
    ? []
    : [
        {
          code: "fragment_ids_ignored",
          severity: "warning",
          message: `片段里的 data-hr-id="${fragmentRootId}" 已忽略：id 由 hreader 生成`,
        },
      ];

export const parseFragmentWithDiagnostics = (html: string): FragmentResult => {
  // An empty fragment is "content doesn't hold"; non-strings take the same accounting as parseHtml (invalid_html).
  assertHtmlString(html);
  if (html.trim().length === 0) {
    throw new HrError("invalid_fragment", "片段为空或只有空白：必须恰好有一个根元素");
  }
  // Parse first, validate after: optional end tags (`<li>a<li>b` etc.) are auto-closed by HTML5 error-tolerant parsing,
  // so raw source can't be rejected as a balance error before parsing. Table/select-structure fragments get the ancestor chain wrapped first,
  // otherwise the parser drops them wholesale; root-count validation still happens on the parsed tree.
  const rootTag = firstTagOf(html);
  const ancestors = (rootTag === undefined ? undefined : CONTEXT_ANCESTORS[rootTag]) ?? [];
  // Token-level self-verification runs before parsing: `</table>` escapes and "the parser will drop tags" can both be rejected pre-parse.
  const tokens = scanTokens(html, ancestors);
  assertNoAncestorClosed(tokens, ancestors);
  const parsed = parseHtml(ancestors.length === 0 ? html : inContext(html, ancestors));
  assertNoForbiddenContent(parsed.root);
  assertTokensSurvived(tokens, parsed.root, ancestors);
  // With the ancestor chain wrapped, the fragment root is a **child of the deepest container** — the container itself must not enter the root list;
  // nodes outside the wrapping chain must be zeroed first: those are the parts squeezed out by foster parenting and silently lost in projection.
  const chain = ancestorChainOf(parsed.root, ancestors);
  assertNothingEscaped(parsed.root, chain);
  const context = ancestors.length === 0 ? undefined : contextOf(parsed.root, ancestors);
  const candidates =
    context === undefined ? contentNodesOf(parsed.root) : context.children.filter(isContentNode);
  const root = singleElementOf(candidates);
  // ids belong to the product: a fragment-brought id is always stripped, but record it first — the caller needs it to emit `fragment_ids_ignored`.
  const rootId = attributeValueLoose(root.attrs, HR_ID_ATTRIBUTE);
  const stripped = stripHrIds(root);
  // Layout constraints are checked at write time: the fragment still lands, but a wrong component structure / inline styles float up with the receipt.
  const warnings = [...parsed.diagnostics, ...checkLayout(stripped)];
  return { root: stripped, warnings, rootId };
};

/** Callers wanting only the fragment tree (the public face): whether diagnostics are dropped is the caller's own decision. */
export const parseFragment = (html: string): HtmlNode => parseFragmentWithDiagnostics(html).root;
