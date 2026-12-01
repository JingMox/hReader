// This layer: error-tolerant HTML parsing into a plain data tree + diagnostic collection; no semantic validation, no IO.

import { ErrorCodes, parse as parse5, parseFragment as parse5Fragment } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";

import { HrError } from "../hr-error";
import { tagBalanceDiagnostics } from "./balance";
import { closeImplicitParagraphs } from "./implicit-close";
import {
  COMPONENT_ATTRIBUTE,
  COMPONENT_WHITELIST,
  type Diagnostic,
  type DiagnosticCode,
  DIAGNOSTIC_SEVERITY,
  type HtmlAttribute,
  type HtmlNode,
  type HtmlElementNode,
  type LeafSpan,
  META_SCRIPT_ID,
  type ParsedHtml,
  type SourceSpan,
} from "./constants";
import { ZERO_SPAN } from "./span";
import { drainStack } from "./stack";
import { textContentOf } from "./text";

type P5Node = DefaultTreeAdapterTypes.Node;
type P5Element = DefaultTreeAdapterTypes.Element;
type P5Document = DefaultTreeAdapterTypes.Document;
type P5Template = DefaultTreeAdapterTypes.Template;
type P5Leaf =
  | DefaultTreeAdapterTypes.TextNode
  | DefaultTreeAdapterTypes.CommentNode
  | DefaultTreeAdapterTypes.DocumentType;

interface ParseContext {
  readonly diagnostics: Diagnostic[];
  readonly metaScripts: HtmlNode[];
  readonly locations: boolean;
  readonly scriptingEnabled: boolean;
}

/** An element always has a startTag; without positions the whole thing degrades to a zero-width span. */
type P5Location = NonNullable<P5Element["sourceCodeLocation"]>;
type P5StartTag = NonNullable<P5Location["startTag"]>;

const spanOfLocation = (location: P5Location, startTag: P5StartTag): SourceSpan => ({
  start: location.startOffset,
  end: location.endOffset,
  innerStart: startTag.endOffset,
  innerEnd: location.endTag === undefined ? location.endOffset : location.endTag.startOffset,
});

const sourceSpanOf = (element: P5Element): SourceSpan => {
  const location = element.sourceCodeLocation;
  if (!location?.startTag) {
    return ZERO_SPAN;
  }
  return spanOfLocation(location, location.startTag);
};

interface OpenTask {
  readonly source: P5Node;
  readonly sink: HtmlNode[];
  /** The parent node's locator string; an empty string means the document root. */
  readonly parentPath: string;
  /** Index within the parent's childNodes. */
  readonly index: number;
}

/**
 * Keep only parse5 error codes that can actually be triggered in tests: parse5's `onParseError` only
 * reports tokenizer-level problems — it never reports tree-construction errors like unclosed/misnested
 * tags (those are self-checked from the source by balance.ts).
 */
const PARSE5_TO_DIAGNOSTIC: Readonly<Partial<Record<ErrorCodes, DiagnosticCode>>> = {
  [ErrorCodes.eofBeforeTagName]: "unclosed_tag",
  [ErrorCodes.eofInTag]: "unclosed_tag",
  [ErrorCodes.eofInComment]: "unclosed_tag",
  [ErrorCodes.eofInCdata]: "unclosed_tag",
  [ErrorCodes.eofInDoctype]: "unclosed_tag",
  [ErrorCodes.eofInElementThatCanContainOnlyText]: "unclosed_tag",
  [ErrorCodes.missingEndTagName]: "unclosed_tag",
  [ErrorCodes.endTagWithAttributes]: "misnested_tag",
  [ErrorCodes.duplicateAttribute]: "duplicate_attribute",
};

/** User-readable message; parse5 error codes not in the table fall back to the raw code. */
const PARSE5_MESSAGE: Readonly<Partial<Record<ErrorCodes, string>>> = {
  [ErrorCodes.duplicateAttribute]:
    "开始标签里有重复属性（parse5: duplicate-attribute），解析器只保留第一个，写回去会少掉后一个",
};

const isString = (value: unknown): value is string => typeof value === "string";

const isElement = (node: P5Node): node is P5Element => "tagName" in node;

const isLeaf = (node: P5Node): node is P5Leaf =>
  node.nodeName === "#text" || node.nodeName === "#comment" || node.nodeName === "#documentType";

/**
 * Only `template` in the HTML namespace has a `content` fragment (parse5 attaches it only in
 * `_insertTemplate`, hardcoded to `NS.HTML`); a `<template>` in foreign content (svg/math) is a normal
 * element, and checking by `nodeName` would read a nonexistent `content`.
 */
const hasTemplateContent = (node: P5Element): node is P5Template => "content" in node;

const diagnosticOf = (
  code: DiagnosticCode,
  message: string,
  path: string | undefined,
): Diagnostic => {
  const severity = DIAGNOSTIC_SEVERITY[code];
  return path === undefined ? { code, severity, message } : { code, severity, message, path };
};

const attributeOf = (element: P5Element, name: string): string | undefined => {
  for (const attribute of element.attrs) {
    if (attribute.name === name) {
      return attribute.value;
    }
  }
  return undefined;
};

const joinPath = (parentPath: string, segment: string): string =>
  parentPath.length === 0 ? segment : `${parentPath}>${segment}`;

/** `template`'s children hang on `content`, not `childNodes`; missing this drops the whole subtree on round-trip. */
const descendantsOf = (element: P5Element): readonly P5Node[] =>
  hasTemplateContent(element) ? element.content.childNodes : element.childNodes;

const componentDiagnostic = (element: P5Element, context: ParseContext, path: string): void => {
  const value = attributeOf(element, COMPONENT_ATTRIBUTE);
  if (value === undefined || COMPONENT_WHITELIST.includes(value)) {
    return;
  }
  context.diagnostics.push(
    diagnosticOf(
      "invalid_component",
      `<${element.tagName} ${COMPONENT_ATTRIBUTE}="${value}"> 不在白名单内，属性保留待人工修复`,
      path,
    ),
  );
};

/** Only leaves handled here: elements are skeletonized first and filled by the caller, so deep documents don't blow the recursion stack. */
const leafNode = (source: P5Leaf, context: ParseContext): HtmlNode => {
  const location = context.locations ? source.sourceCodeLocation : undefined;
  const span: LeafSpan | undefined =
    location?.startOffset === undefined
      ? undefined
      : { start: location.startOffset, end: location.endOffset };
  if (source.nodeName === "#text") {
    return span === undefined
      ? { kind: "text", value: source.value }
      : { kind: "text", value: source.value, span };
  }
  if (source.nodeName === "#comment") {
    return span === undefined
      ? { kind: "comment", data: source.data }
      : { kind: "comment", data: source.data, span };
  }
  return {
    kind: "doctype",
    name: source.name,
    publicId: source.publicId,
    systemId: source.systemId,
  };
};

const toAttributes = (element: P5Element): readonly HtmlAttribute[] =>
  element.attrs.map((attribute) => [attribute.name, attribute.value] as const);

const createElementNode = (
  element: P5Element,
  children: HtmlNode[],
  context: ParseContext,
  path: string,
): HtmlNode => {
  componentDiagnostic(element, context, path);
  const base: HtmlElementNode = {
    kind: "element",
    tag: element.tagName,
    attrs: toAttributes(element),
    children,
  };
  const node: HtmlNode = context.locations ? { ...base, span: sourceSpanOf(element) } : base;
  const id = attributeOf(element, "id");
  if (element.tagName === "script" && id === META_SCRIPT_ID) {
    context.metaScripts.push(node);
  }
  return node;
};

const pushChildTasks = (
  children: readonly P5Node[],
  sink: HtmlNode[],
  stack: OpenTask[],
  parentPath: string,
): void => {
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (child !== undefined) {
      stack.push({ source: child, sink, parentPath, index });
    }
  }
};

const openSource = (task: OpenTask, context: ParseContext, stack: OpenTask[]): HtmlNode => {
  const { source, parentPath, index } = task;
  if (isLeaf(source)) {
    return leafNode(source, context);
  }
  if (isElement(source)) {
    const path = joinPath(parentPath, `${source.tagName}[${String(index)}]`);
    const children: HtmlNode[] = [];
    const node = createElementNode(source, children, context, path);
    pushChildTasks(descendantsOf(source), children, stack, path);
    return node;
  }
  const children: HtmlNode[] = [];
  pushChildTasks(source.childNodes, children, stack, parentPath);
  return { kind: "document", children };
};

const buildTree = (
  document: P5Document | DefaultTreeAdapterTypes.DocumentFragment,
  context: ParseContext,
): HtmlNode => {
  const stack: OpenTask[] = [];
  const root = openSource(
    { source: document, sink: [], parentPath: "", index: -1 },
    context,
    stack,
  );
  for (const task of drainStack(stack)) {
    task.sink.push(openSource(task, context, stack));
  }
  return root;
};

/**
 * The meta contract is "JSON.parse-able on the browser side". A literal `</script>` in the source ends raw
 * text early and the remaining JSON necessarily fails to parse, so JSON parseability is exactly the
 * "was it truncated" criterion.
 */
const metaScriptDiagnostics = (context: ParseContext): void => {
  for (const script of context.metaScripts) {
    const text = textContentOf(script).trim();
    if (text.length === 0) {
      continue;
    }
    try {
      JSON.parse(text);
    } catch {
      context.diagnostics.push(
        diagnosticOf(
          "script_in_meta",
          `<script id="${META_SCRIPT_ID}"> 内容不是完整 JSON，多半被正文里的 </script> 提前截断`,
          "script#hr-meta",
        ),
      );
    }
  }
};

const parseWithErrorDiagnostics = (html: string, context: ParseContext): P5Document =>
  parse5(html, {
    sourceCodeLocationInfo: context.locations,
    // The browser's default accounting when not running scripts: `<noscript>` content parses as markup (entities decoded), not raw text.
    // parse5's own default is true, treating it as raw text that keeps the original entity string — which then gets escaped once more on serialization.
    // The annotation body-text domain (relocate) needs true instead: that tree always
    // runs in a scripting-enabled browser, where `<noscript>` ends at the first
    // `</noscript>`, and both sides must agree on the visible text.
    scriptingEnabled: context.scriptingEnabled,
    onParseError: (error) => {
      const code = PARSE5_TO_DIAGNOSTIC[error.code];
      if (code !== undefined) {
        context.diagnostics.push(
          diagnosticOf(code, PARSE5_MESSAGE[error.code] ?? `parse5 报告 ${error.code}`, undefined),
        );
      }
    },
  });

/** `locations` is enabled only when writing back by source range; off by default, and
 *  turning it off leaves the tree and diagnostics unchanged. `scriptingEnabled` is
 *  enabled only for the annotation body-text domain (relocate): that tree always runs
 *  in a scripting-enabled browser (`<noscript>` is cut as raw text); every other path
 *  keeps the no-scripting view. */
export const parseHtml = (
  html: string,
  options: { readonly locations?: boolean; readonly scriptingEnabled?: boolean } = {},
): ParsedHtml => {
  if (!isString(html)) {
    throw new HrError("invalid_html", "parseHtml 只接受字符串；类型系统外的输入不可恢复");
  }
  const context: ParseContext = {
    diagnostics: [],
    metaScripts: [],
    locations: options.locations === true,
    scriptingEnabled: options.scriptingEnabled === true,
  };
  if (html.trim().length === 0) {
    context.diagnostics.push(
      diagnosticOf("empty_document", "文档为空，没有可解析的内容", undefined),
    );
    return { root: { kind: "document", children: [] }, diagnostics: context.diagnostics };
  }
  const document = parseWithErrorDiagnostics(html, context);
  context.diagnostics.push(...tagBalanceDiagnostics(html));
  const root = buildTree(document, context);
  metaScriptDiagnostics(context);
  // A quirks document leaves `<table>` inside `<p>` (HTML5 only adds the implicit close under no-quirks): patch the tree uniformly after it's built.
  return closeImplicitParagraphs({ root, diagnostics: context.diagnostics });
};

/**
 * The tree the bytes actually build: raw parse5 output with NO hReader
 * normalization — no `closeImplicitParagraphs`, no `buildTree` projection, no
 * diagnostics, no meta collection. The patch oracles judge this tree (a
 * normalized model verifies a DOM the bytes never produce, and a projected one
 * drops namespace), and locations are always on so a listed block maps by its
 * source extent. `scriptingEnabled` must be the caller's chosen mode —
 * `<noscript>` content differs between the two real DOMs.
 */
export const parseRawHtml = (html: string, scriptingEnabled: boolean): P5Document =>
  parse5(html, { sourceCodeLocationInfo: true, scriptingEnabled });

/**
 * The fragment source's top-level nodes on a raw parse — same contract as
 * `parseRawHtml`. The block-patch post-write oracle splices these at the block's
 * raw slot: this is the DOM parse5 builds for the fragment in place.
 */
export const parseRawFragmentNodes = (html: string, scriptingEnabled: boolean): readonly P5Node[] =>
  parse5Fragment(html, { sourceCodeLocationInfo: true, scriptingEnabled }).childNodes;
