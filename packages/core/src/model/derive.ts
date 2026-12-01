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
}

const freezeDraft = (draft: Draft): DocumentModel => {
  const text = normalizeWhitespace(draft.textPieces.join(""));
  if (draft.component === undefined) {
    return Object.freeze({
      id: draft.id,
      tag: draft.tag,
      text,
      children: Object.freeze(draft.children),
    });
  }
  return Object.freeze({
    id: draft.id,
    tag: draft.tag,
    component: draft.component,
    text,
    children: Object.freeze(draft.children),
  });
};

const draftOf = (node: HtmlElementNode, tag: string): Draft => ({
  id: validIdOf(node),
  tag,
  component: componentOf(node),
  textPieces: [],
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

/** A block subtree's boundary renders as a line break: append a space to the parent's text so "lo"+"hi" doesn't fuse into "lohi". */
const separateBlock = (owner: Draft): void => {
  owner.textPieces.push(" ");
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
    return;
  }
  pushChildren(node, state);
};

const exitDraft = (draft: Draft, state: DeriveState): void => {
  state.open.pop();
  const model = freezeDraft(draft);
  const parent = state.open.at(-1);
  if (parent === undefined) {
    state.root = model;
    return;
  }
  parent.children.push(model);
};

/**
 * Single pre-order pass + explicit stack: depth only affects stack length, never overflows the call stack.
 * Text nodes always belong to the nearest open block ancestor (block descendants become their own nodes and are naturally separated).
 */
export const toDocumentModel = (parsed: ParsedHtml): DocumentModel => {
  const state: DeriveState = {
    tasks: [{ kind: "enter", node: parsed.root }],
    open: [],
    root: undefined,
    articles: 0,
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
  return state.root;
};
