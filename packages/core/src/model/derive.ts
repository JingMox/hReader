// This layer owns: projecting a ParsedHtml into a read-only DocumentModel (single pre-order pass, freeze on close); no re-parsing, no mutating the input.

import { HrError } from "../hr-error";
import { type HtmlElementNode, type HtmlNode, type ParsedHtml } from "../html/constants";
import { drainStack } from "../html/stack";
import { normalizeWhitespace } from "../html/text";
import { ARTICLE_TAG, BR_TAG, type DocumentModel } from "./constants";
import { componentOf, isBlockElement, validIdOf } from "./attrs";

interface Draft {
  readonly id: string;
  readonly tag: string;
  readonly component: string | undefined;
  /** Raw text pieces accumulated in document order, normalized once at close. */
  readonly textPieces: string[];
  /** Raw offsets (into the joined pieces) of each `separateBlock` space — kept so the annotation matcher can tell boundary whitespace from real whitespace (D97). */
  readonly separators: number[];
  /** Length of `textPieces` joined — the offset the next pushed piece lands at. */
  length: number;
  /** Children are filled back in after they close (freeze), so everything landing here is finished. */
  readonly children: DocumentModel[];
}

type Task =
  | { readonly kind: "enter"; readonly node: HtmlNode }
  | { readonly kind: "exit"; readonly draft: Draft };

interface DeriveState {
  readonly tasks: Task[];
  /** Entered but not yet closed block ancestors; the stack top owns the current text. */
  readonly open: Draft[];
  root: DocumentModel | undefined;
  articles: number;
  /** Per-node boundary spaces (indices into `node.text`) — a side channel off the frozen model surface (D97). */
  readonly marks: Map<DocumentModel, readonly number[]>;
}

const WHITESPACE = /\s/u;

/**
 * Map each `separateBlock` offset in the RAW joined pieces to the index of the
 * " " it became in the normalized `node.text`. Separators swallowed by the edge
 * trim (a leading or trailing whitespace run) produce no mark — nothing exists
 * at that position to skip. One left→right pass, O(n).
 */
const boundarySpacesOf = (raw: string, separators: readonly number[]): readonly number[] => {
  const marks: number[] = [];
  let normalized = 0;
  let runStart = -1;
  let runMark = -1;
  let sepIndex = 0;
  const closeRun = (end: number): void => {
    const interior = runStart > 0 && end < raw.length;
    for (;;) {
      const at = separators[sepIndex];
      if (at === undefined || at >= end) break;
      if (interior && at >= runStart && marks[marks.length - 1] !== runMark) marks.push(runMark);
      sepIndex += 1;
    }
    if (interior) normalized += 1;
    runStart = -1;
  };
  for (let index = 0; index < raw.length; index += 1) {
    if (WHITESPACE.test(raw.charAt(index))) {
      if (runStart === -1) {
        runStart = index;
        runMark = normalized;
      }
      continue;
    }
    if (runStart !== -1) closeRun(index);
    normalized += 1;
  }
  if (runStart !== -1) closeRun(raw.length);
  return marks;
};

const freezeDraft = (draft: Draft): { model: DocumentModel; marks: readonly number[] } => {
  const raw = draft.textPieces.join("");
  const text = normalizeWhitespace(raw);
  const marks = boundarySpacesOf(raw, draft.separators);
  if (draft.component === undefined) {
    return {
      model: Object.freeze({
        id: draft.id,
        tag: draft.tag,
        text,
        children: Object.freeze(draft.children),
      }),
      marks,
    };
  }
  return {
    model: Object.freeze({
      id: draft.id,
      tag: draft.tag,
      component: draft.component,
      text,
      children: Object.freeze(draft.children),
    }),
    marks,
  };
};

const draftOf = (node: HtmlElementNode, tag: string): Draft => ({
  id: validIdOf(node),
  tag,
  component: componentOf(node),
  textPieces: [],
  separators: [],
  length: 0,
  children: [],
});

const childNodesOf = (node: HtmlNode): readonly HtmlNode[] =>
  node.kind === "element" || node.kind === "document" ? node.children : [];

const pushChildren = (node: HtmlNode, state: DeriveState): void => {
  const children = childNodesOf(node);
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (child !== undefined) {
      state.tasks.push({ kind: "enter", node: child });
    }
  }
};

const enterArticle = (node: HtmlElementNode, state: DeriveState): void => {
  state.articles += 1;
  if (state.articles > 1) {
    throw new HrError(
      "invalid_document",
      `文档里有多个 <${ARTICLE_TAG}>：模型只能有 1 个顶层 article`,
    );
  }
  const draft = draftOf(node, ARTICLE_TAG);
  if (draft.id === "") {
    // Don't name `injectNodeIds`: that's an internal function and users don't have that entry point (B-02).
    throw new HrError(
      "needs_normalize",
      `<${ARTICLE_TAG}> 缺少合法的 data-hr-id：这份文档还没 normalize 过（先跑 hr normalize --write）`,
    );
  }
  state.open.push(draft);
  state.tasks.push({ kind: "exit", draft });
  pushChildren(node, state);
};

/** A block subtree's boundary renders as a line break: append a space to the parent's text so "lo"+"hi" doesn't fuse into "lohi". The offset is recorded — the annotation matcher needs to know the space is a BOUNDARY (D97). */
const separateBlock = (owner: Draft): void => {
  owner.separators.push(owner.length);
  owner.textPieces.push(" ");
  owner.length += 1;
};

const enterElement = (node: HtmlElementNode, state: DeriveState): void => {
  if (node.tag === ARTICLE_TAG) {
    enterArticle(node, state);
    return;
  }
  const owner = state.open.at(-1);
  if (node.tag === BR_TAG) {
    if (owner !== undefined) {
      separateBlock(owner);
    }
    return;
  }
  if (!isBlockElement(node) || owner === undefined) {
    pushChildren(node, state);
    return;
  }
  separateBlock(owner);
  const draft = draftOf(node, node.tag);
  if (draft.id !== "") {
    state.open.push(draft);
    state.tasks.push({ kind: "exit", draft });
  }
  pushChildren(node, state);
};

const enterNode = (node: HtmlNode, state: DeriveState): void => {
  if (node.kind === "element") {
    enterElement(node, state);
    return;
  }
  const owner = state.open.at(-1);
  if (node.kind === "text" && owner !== undefined) {
    owner.textPieces.push(node.value);
    owner.length += node.value.length;
    return;
  }
  pushChildren(node, state);
};

const exitDraft = (draft: Draft, state: DeriveState): void => {
  state.open.pop();
  const { model, marks } = freezeDraft(draft);
  state.marks.set(model, marks);
  const parent = state.open.at(-1);
  if (parent === undefined) {
    state.root = model;
    return;
  }
  parent.children.push(model);
};

/** The model plus its annotation-matching side channel (D97): `boundaryMarks` keys each node to the indices of `node.text` that are `separateBlock` spaces — positions the needle may consume or skip. */
export interface MarkedModel {
  readonly model: DocumentModel;
  readonly boundaryMarks: ReadonlyMap<DocumentModel, readonly number[]>;
}

/**
 * Single pre-order pass + explicit stack: depth only affects stack length, never overflows the call stack.
 * Text nodes always belong to the nearest open block ancestor (block descendants become their own nodes and are naturally separated).
 */
export const toMarkedModel = (parsed: ParsedHtml): MarkedModel => {
  const state: DeriveState = {
    tasks: [{ kind: "enter", node: parsed.root }],
    open: [],
    root: undefined,
    articles: 0,
    marks: new Map(),
  };
  for (const task of drainStack(state.tasks)) {
    if (task.kind === "exit") {
      exitDraft(task.draft, state);
      continue;
    }
    enterNode(task.node, state);
  }
  if (state.root === undefined) {
    throw new HrError("invalid_document", `文档里没有 <${ARTICLE_TAG}>：无法派生文档模型`);
  }
  return { model: state.root, boundaryMarks: state.marks };
};

export const toDocumentModel = (parsed: ParsedHtml): DocumentModel =>
  toMarkedModel(parsed).model;
