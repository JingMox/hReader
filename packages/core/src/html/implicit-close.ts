// This layer: adds the implicit `<p>` closes that parse5 skipped in quirks documents (`<p>before<table>` → `<p>before</p><table>`); no validation, no IO.

import {
  HR_ID_ATTRIBUTE,
  type HtmlAttribute,
  type HtmlElementNode,
  type HtmlNode,
  P_CLOSING_TAGS,
  type ParsedHtml,
  type SourceSpan,
} from "./constants";
import { attributeValue } from "./hr-ids";
import { drainStack } from "./stack";

/** One piece of output: `children` holds this piece's child nodes (**not** yet processed), filled back level by level after copying. */
interface Piece {
  readonly node: HtmlElementNode;
  readonly children: readonly HtmlNode[];
}

/**
 * Depth criterion: under quirks parse5 leaves `<table>` inside `<p>` as-is, even with a `<span>`/`<b>`
 * in between (no-quirks, and `<div>`/`<ul>`-type cases, are closed by the parser itself). So "should this
 * child move out" can't look at its own tag alone: checking only direct children misses `<p>a<span><table>`,
 * and that tree is then judged invalid by the content model.
 */
const hasBlockInside = (element: HtmlElementNode): boolean => {
  const stack: HtmlNode[] = [...element.children];
  for (const node of drainStack(stack)) {
    if (node.kind !== "element") continue;
    if (P_CLOSING_TAGS.has(node.tag)) return true;
    stack.push(...node.children);
  }
  return false;
};

/** `<p>` can only hold inline content; hitting these (or **containing** these) splits it into siblings. */
const splitsParagraph = (node: HtmlNode): boolean =>
  node.kind === "element" && (P_CLOSING_TAGS.has(node.tag) || hasBlockInside(node));

/** Strip `data-hr-id`: the split-off trailing pieces get fresh ids from the injection stage (`html/inject.ts` runs after parsing). */
const withoutHrId = (attrs: readonly HtmlAttribute[]): readonly HtmlAttribute[] =>
  attrs.filter(([name]) => name !== HR_ID_ATTRIBUTE);

/**
 * The skeleton of one `<p>` piece: keeps only the span of its own content.
 * The first piece carries the original start tag (`start` counts from `<p`, `innerStart` uses it); later
 * pieces have no tag of their own in the source, so the span degrades to a "content span". `end` takes the
 * end of the last kept child: whitespace after p and `</p>` don't belong to it.
 */
const paragraphPiece = (
  paragraph: HtmlElementNode,
  start: number,
  end: number,
  first: boolean,
): HtmlElementNode => {
  const own = paragraph.span;
  const span: SourceSpan = {
    start,
    end,
    innerStart: first ? (own?.innerStart ?? start) : start,
    innerEnd: end,
  };
  return {
    ...paragraph,
    attrs: first ? paragraph.attrs : withoutHrId(paragraph.attrs),
    ...(own === undefined ? {} : { span }),
    children: [],
  };
};

/** One still-accumulating inline piece of the fragment. */
interface Run {
  readonly pieces: Piece[];
  children: HtmlNode[];
  start: number;
  paragraphCount: number;
}

/**
 * Closing an inline piece: the span only reaches `end`; empty pieces produce nothing (`<p>before<table>`
 * has no inline content after it).
 *
 * The exception is the **first** piece: `<p data-hr-id="p-1"><table>` has no inline content before the block,
 * but that `<p>` is an author-written element and `data-hr-id` lives only on it. Dropping the whole piece
 * would leave the id nowhere to land and silently lose it (reading `#p-1` gives `node_not_found` outright),
 * so the first piece is kept as an empty `<p>` with a zero-length span retaining the original attrs. Later
 * empty pieces have no id of their own and are still dropped — we can't conjure id-less empty blocks.
 */
const flushRun = (run: Run, paragraph: HtmlElementNode, end: number): void => {
  if (run.children.length === 0) {
    if (
      run.paragraphCount === 0 &&
      attributeValue(paragraph.attrs, HR_ID_ATTRIBUTE) !== undefined
    ) {
      run.pieces.push({
        node: paragraphPiece(paragraph, run.start, run.start, true),
        children: [],
      });
      run.paragraphCount += 1;
    }
    return;
  }
  run.pieces.push({
    node: paragraphPiece(paragraph, run.start, end, run.paragraphCount === 0),
    children: run.children,
  });
  run.children = [];
  run.paragraphCount += 1;
};

const startOffset = (span: SourceSpan | undefined): number => span?.start ?? 0;
const endOffset = (span: SourceSpan | undefined): number => span?.end ?? 0;

/**
 * Move the block-level children of `<p>` out to be its siblings: inline content before a block stays in the
 * original `<p>`; if inline content follows the block, a new `<p>` opens.
 *
 * Each piece's span is computed separately: an inline piece only reaches the **start of the next block**, so
 * `hr patch <inline-piece id> --action delete` doesn't also cut the moved-out block (blocks keep their
 * original spans and ids).
 */
const piecesOf = (paragraph: HtmlElementNode): readonly Piece[] => {
  if (!paragraph.children.some(splitsParagraph)) {
    return [{ node: paragraph, children: paragraph.children }];
  }
  const own = paragraph.span;
  const run: Run = {
    pieces: [],
    children: [],
    start: own?.innerStart ?? 0,
    paragraphCount: 0,
  };
  for (const child of paragraph.children) {
    if (splitsParagraph(child) && child.kind === "element") {
      flushRun(run, paragraph, startOffset(child.span));
      // A moved-out block keeps **its own** span and id: it was already an independent node and must not be cut along with `<p>`.
      run.pieces.push({ node: child, children: child.children });
      run.start = endOffset(child.span);
      continue;
    }
    run.children.push(child);
  }
  flushRun(run, paragraph, endOffset(own));
  return run.pieces;
};

interface Frame {
  readonly source: readonly HtmlNode[];
  readonly out: HtmlNode[];
  cursor: number;
}

/**
 * Elements are skeletonized first and children filled later (the `out` array is handed to the parent when
 * copying), so deep documents don't blow the recursion stack. Only `<p>` splits; other elements copy as-is.
 */
const rebuild = (children: readonly HtmlNode[]): readonly HtmlNode[] => {
  const root: HtmlNode[] = [];
  const stack: Frame[] = [{ source: children, out: root, cursor: 0 }];
  for (const frame of drainStack(stack)) {
    for (; frame.cursor < frame.source.length; frame.cursor += 1) {
      const node = frame.source[frame.cursor];
      /* v8 ignore next */
      if (node === undefined) continue;
      if (node.kind !== "element") {
        frame.out.push(node);
        continue;
      }
      for (const piece of node.tag === "p" ? piecesOf(node) : [{ node, children: node.children }]) {
        const pieceChildren: HtmlNode[] = [];
        frame.out.push({ ...piece.node, children: pieceChildren });
        stack.push({ source: piece.children, out: pieceChildren, cursor: 0 });
      }
    }
  }
  return root;
};

/**
 * Idempotent: in the output no `<p>` contains block-level children anymore, so a second run changes nothing
 * (the second `unchanged` of `normalize` relies on this). Only patches the tree after parsing; doesn't change
 * parse5's mode: quirks determination is parser-internal state and can't be changed from outside.
 * Must run **before** `injectNodeIds`: trailing pieces carry no `data-hr-id` and rely on the injection stage
 * for assignment, otherwise two elements in the same document share the original `<p>`'s id and the loading
 * side manufactures a `duplicate_id` itself.
 */
export const closeImplicitParagraphs = (parsed: ParsedHtml): ParsedHtml => {
  if (parsed.root.kind !== "document") return parsed;
  return {
    root: { kind: "document", children: rebuild(parsed.root.children) },
    diagnostics: parsed.diagnostics,
  };
};
