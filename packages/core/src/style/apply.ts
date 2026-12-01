// This layer: rewrites only the `<style id="hr-theme">` span (source-span splicing, bytes outside the block verbatim); no IO.

import { type HtmlElementNode, type HtmlNode, type SourceSpan } from "../html/constants";
import { parseHtml } from "../html/parse";
import { ZERO_SPAN } from "../html/span";
import { drainStack } from "../html/stack";
import { HrError } from "../hr-error";
import { assertThemeSafe } from "./css";

/** Same value as `THEME_ANCHOR_ID` in `ops/read-node/constants.ts`: the shell anchor is a spec constant. */
const THEME_ANCHOR_ID = "hr-theme";

/** The only landing point when there's no `<html>`: right after the prologue (doctype/comments/indentation) — never before it. */
const PROLOGUE = /^(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/iu;

export interface ReplaceThemeResult {
  readonly html: string;
  readonly changed: boolean;
  /** Count of removed duplicate theme blocks: the anchor always converges to one. */
  readonly removed: number;
}

interface Splice {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface Anchor {
  readonly node: HtmlElementNode;
  readonly span: SourceSpan;
}

/** Under `locations: true` every element has a span; `{ ...ZERO_SPAN, ...undefined }` is still zero-width — no branch needed. */
/** Unlike `html/span.ts`'s `spanOf`: here we only read — missing (locations off) means zero-width fallback; "does the element exist" isn't answered. */
const spanOrZero = (node: HtmlElementNode): SourceSpan => ({ ...ZERO_SPAN, ...node.span });

/** Bytes really exist in source: a parse5-synthesized `<html>`/`<head>` gets a zero-width span — synonymous with "tag absent from source". */
const hasBytes = (span: SourceSpan): boolean => span.end > span.start;

const attributeOf = (node: HtmlElementNode, wanted: string): string | undefined => {
  for (const [name, value] of node.attrs) {
    if (name === wanted) return value;
  }
  return undefined;
};

/** The anchor `id` is case-insensitive (`id="HR-THEME"` is still the same anchor). */
const isThemeBlock = (node: HtmlElementNode): boolean =>
  node.tag === "style" && attributeOf(node, "id")?.toLowerCase() === THEME_ANCHOR_ID;

/** Non-canonical spellings (uppercase/extra attributes) rewrite the whole block to canonical form — idempotent afterwards. */
const isCanonicalAnchor = (node: HtmlElementNode): boolean =>
  attributeOf(node, "id") === THEME_ANCHOR_ID;

/** Document-order (pre-order) element search: children push in reverse so pop order is source order. */
const pushReversed = (children: readonly HtmlNode[], stack: HtmlNode[]): void => {
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (child !== undefined) stack.push(child);
  }
};

const themesOf = (root: HtmlNode): readonly Anchor[] => {
  const stack: HtmlNode[] = [root];
  const anchors: Anchor[] = [];
  for (const node of drainStack(stack)) {
    if (node.kind === "element") {
      if (isThemeBlock(node)) anchors.push({ node, span: spanOrZero(node) });
      pushReversed(node.children, stack);
      continue;
    }
    if (node.kind === "document") pushReversed(node.children, stack);
  }
  return anchors;
};

/** First occurrence position (one per tag): a synthesized `<head>` vs "no head at all" are distinguished by the zero-width span. */
const tagSpansOf = (root: HtmlNode): ReadonlyMap<string, SourceSpan> => {
  const spans = new Map<string, SourceSpan>();
  const stack: HtmlNode[] = [root];
  for (const node of drainStack(stack)) {
    if (node.kind === "element") {
      if (!spans.has(node.tag)) spans.set(node.tag, spanOrZero(node));
      pushReversed(node.children, stack);
      continue;
    }
    if (node.kind === "document") pushReversed(node.children, stack);
  }
  return spans;
};

const tagSpanOf = (spans: ReadonlyMap<string, SourceSpan>, tag: string): SourceSpan => ({
  ...ZERO_SPAN,
  ...spans.get(tag),
});

const styleBlock = (css: string): string => `<style id="${THEME_ANCHOR_ID}">${css}</style>`;

const splice = (start: number, end: number, text: string): Splice => ({ start, end, text });

const prologueEnd = (html: string): number => PROLOGUE.exec(html)?.[0].length ?? 0;

/** Replace the first anchor, remove the rest wholesale: keeping an old block lets the later one win in the CSS cascade. */
const rewriteSplices = (
  anchors: readonly Anchor[],
  chosen: Anchor,
  css: string,
): readonly Splice[] => {
  const replacement = isCanonicalAnchor(chosen.node)
    ? splice(chosen.span.innerStart, chosen.span.innerEnd, css)
    : splice(chosen.span.start, chosen.span.end, styleBlock(css));
  const deletions = anchors
    .filter((anchor) => anchor !== chosen)
    .map((anchor) => splice(anchor.span.start, anchor.span.end, ""));
  return [replacement, ...deletions];
};

/**
 * Injection point when there's no anchor: a real `<head>` takes its own tail; a synthesized `<head>` has
 * no source position, so a fresh one is inserted after the `<html>` open tag (after the doctype when
 * there's no `<html>`) — otherwise `<!doctype html>` would be pushed off byte 0 and the browser would
 * drop into quirks mode.
 */
const insertSplices = (html: string, root: HtmlNode, css: string): readonly Splice[] => {
  const spans = tagSpansOf(root);
  if (!spans.has("head")) {
    throw new HrError(
      "invalid_html",
      "文档没有 <head>：无从注入主题样式块（AC7.4 要求注入 head 末尾）",
    );
  }
  const head = tagSpanOf(spans, "head");
  if (hasBytes(head)) return [splice(head.innerEnd, head.innerEnd, styleBlock(css))];
  const htmlSpan = tagSpanOf(spans, "html");
  const at = hasBytes(htmlSpan) ? htmlSpan.innerStart : prologueEnd(html);
  return [splice(at, at, `<head>${styleBlock(css)}</head>`)];
};

/** Splice back-to-front: all offsets come from the same original text — applying in reverse keeps them aligned. */
const spliceAll = (html: string, splices: readonly Splice[]): string => {
  const ordered = [...splices].sort((left, right) => right.start - left.start);
  return ordered.reduce(
    (acc, one) => `${acc.slice(0, one.start)}${one.text}${acc.slice(one.end)}`,
    html,
  );
};

const removedOf = (anchors: readonly Anchor[], chosen: Anchor | undefined): number =>
  anchors.filter((anchor) => anchor !== chosen && hasBytes(anchor.span)).length;

/** Idempotent: re-applying the same CSS returns `changed: false` with `html` byte-identical to the input. */
export const replaceTheme = (html: string, css: string): ReplaceThemeResult => {
  assertThemeSafe(css);
  const parsed = parseHtml(html, { locations: true });
  const anchors = themesOf(parsed.root);
  const chosen = anchors.find((anchor) => hasBytes(anchor.span));
  const splices =
    chosen === undefined
      ? insertSplices(html, parsed.root, css)
      : rewriteSplices(anchors, chosen, css);
  const patched = spliceAll(html, splices);
  return { html: patched, changed: patched !== html, removed: removedOf(anchors, chosen) };
};

/**
 * Inverse of "document has theme applied": take the first `<style id="hr-theme">`'s byte span as CSS.
 * No anchor (or a zero-width synthesized anchor) returns `undefined`; a blank block returns its text — the
 * caller judges emptiness.
 */
export const embeddedThemeCssOf = (html: string): string | undefined => {
  const parsed = parseHtml(html, { locations: true });
  const chosen = themesOf(parsed.root).find((anchor) => hasBytes(anchor.span));
  return chosen === undefined
    ? undefined
    : html.slice(chosen.span.innerStart, chosen.span.innerEnd);
};
