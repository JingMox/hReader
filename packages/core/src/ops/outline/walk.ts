// This layer: one pre-order traversal of `<article>` producing the outline draft tree and word counts; no freezing, no byte trimming, no meta reading.

import {
  type Diagnostic,
  DIAGNOSTIC_SEVERITY,
  type HtmlElementNode,
  type HtmlNode,
  type ParsedHtml,
} from "../../html/constants";
import { drainStack } from "../../html/stack";
import { normalizeWhitespace, textContentOf } from "../../html/text";
import { validIdOf } from "../../model/attrs";
import { HEADING_LEVELS } from "../../model/constants";
import {
  NON_VISIBLE_TEXT_TAGS,
  OUTLINE_DEPTH_LIMIT,
  OUTLINE_TAGS,
  OUTLINE_TEXT_LIMIT,
} from "./constants";
import { firstArticleOf } from "./locate";
import { countWords, truncate } from "./text";

/** Draft during tree-building: `level` -1 means "to be decided by the first heading". */
export interface DraftNode {
  readonly id: string;
  readonly tag: string;
  level: number;
  text: string;
  wordCount: number;
  readonly children: DraftNode[];
}

interface Frame {
  /** Empty when the id is missing or depth exceeded: a frame still opens so the subtree's word count accrues to ancestors. */
  readonly node: DraftNode | undefined;
  readonly children: DraftNode[];
  /** The chain inside the container that can still hold deeper headings, increasing by level. */
  readonly headings: DraftNode[];
  /** The container node's own depth; the root container (article) records 0. */
  readonly depth: number;
  words: number;
  levelSet: boolean;
  textSet: boolean;
  /** The document-order-first heading's level/text in the subtree (a section/header takes "its owning heading level / first heading text"). */
  firstHeadingLevel: number | undefined;
  firstHeadingText: string | undefined;
}

type Task =
  | { readonly kind: "enter"; readonly node: HtmlNode }
  | { readonly kind: "exit"; readonly frame: Frame; readonly previous: Frame };

interface WalkedArticle {
  readonly nodes: readonly DraftNode[];
  readonly wordCount: number;
  readonly diagnostics: readonly Diagnostic[];
  readonly truncatedText: number;
  readonly truncatedDepth: number;
  /** Number of nodes actually built (so the budget can compute the true drop count). */
  readonly builtNodes: number;
}

interface WalkState {
  current: Frame;
  readonly tasks: Task[];
  readonly diagnostics: Diagnostic[];
  truncatedText: number;
  truncatedDepth: number;
  built: number;
}

const withoutId = (node: HtmlElementNode): Diagnostic => ({
  code: "outline_node_without_id",
  severity: DIAGNOSTIC_SEVERITY.outline_node_without_id,
  message: `<${node.tag}> 缺少合法 data-hr-id，已从 outline 省略`,
});

const pushChildren = (node: HtmlNode, state: WalkState): void => {
  if (node.kind !== "element" && node.kind !== "document") {
    return;
  }
  const { children } = node;
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (child !== undefined) {
      state.tasks.push({ kind: "enter", node: child });
    }
  }
};

const takeLevelAndText = (frame: Frame, level: number, text: string): void => {
  const { node } = frame;
  if (frame.firstHeadingLevel === undefined) {
    frame.firstHeadingLevel = level;
    frame.firstHeadingText = text;
  }
  if (node === undefined) {
    return;
  }
  if (!frame.levelSet) {
    node.level = level;
    frame.levelSet = true;
  }
  if (!frame.textSet) {
    node.text = text;
    frame.textSet = true;
  }
};

/** Headings indent by level inside one container: after popping all headings whose level is no smaller than its own, hang under the last shallower heading. */
const attachHeading = (frame: Frame, draft: DraftNode): void => {
  for (let last = frame.headings.at(-1); last !== undefined && last.level >= draft.level;) {
    frame.headings.pop();
    last = frame.headings.at(-1);
  }
  const parent = frame.headings.at(-1);
  (parent === undefined ? frame.children : parent.children).push(draft);
  frame.headings.push(draft);
};

const enterHeading = (node: HtmlElementNode, level: number, state: WalkState): void => {
  const frame = state.current;
  const raw = normalizeWhitespace(textContentOf(node));
  const words = countWords(raw);
  frame.words += words;
  const text = truncate(raw, OUTLINE_TEXT_LIMIT);
  if (text !== raw) {
    state.truncatedText += 1;
  }
  if (validIdOf(node) === "") {
    state.diagnostics.push(withoutId(node));
    takeLevelAndText(frame, level, text);
    return;
  }
  if (frame.depth + 1 > OUTLINE_DEPTH_LIMIT) {
    state.truncatedDepth += 1;
    takeLevelAndText(frame, level, text);
    return;
  }
  const draft: DraftNode = {
    id: validIdOf(node),
    tag: node.tag,
    level,
    text,
    wordCount: words,
    children: [],
  };
  state.built += 1;
  attachHeading(frame, draft);
  takeLevelAndText(frame, level, text);
};

const enterContainer = (node: HtmlElementNode, state: WalkState): void => {
  const id = validIdOf(node);
  const depth = state.current.depth + 1;
  const overDepth = depth > OUTLINE_DEPTH_LIMIT;
  if (id === "") {
    state.diagnostics.push(withoutId(node));
  }
  if (overDepth) {
    state.truncatedDepth += 1;
  }
  const draft: DraftNode | undefined =
    id === "" || overDepth
      ? undefined
      : { id, tag: node.tag, level: -1, text: "", wordCount: 0, children: [] };
  if (draft !== undefined) {
    state.built += 1;
    state.current.children.push(draft);
  }
  const frame: Frame = {
    node: draft,
    children: draft === undefined ? [] : draft.children,
    headings: [],
    depth,
    words: 0,
    levelSet: false,
    textSet: false,
    firstHeadingLevel: undefined,
    firstHeadingText: undefined,
  };
  state.tasks.push({ kind: "exit", frame, previous: state.current });
  state.current = frame;
  pushChildren(node, state);
};

const enterNode = (node: HtmlNode, state: WalkState): void => {
  if (node.kind === "text") {
    state.current.words += countWords(node.value);
    return;
  }
  if (node.kind !== "element") {
    pushChildren(node, state);
    return;
  }
  if (NON_VISIBLE_TEXT_TAGS.has(node.tag)) {
    return;
  }
  const level = HEADING_LEVELS[node.tag];
  if (level !== undefined && level <= OUTLINE_DEPTH_LIMIT) {
    enterHeading(node, level, state);
    return;
  }
  if (OUTLINE_TAGS.has(node.tag)) {
    enterContainer(node, state);
    return;
  }
  pushChildren(node, state);
};

/** Closing a container frame: settle subtree word count, fill in section/header's inherited level, then merge the count back into the parent frame. */
const closeFrame = (frame: Frame, previous: Frame, state: WalkState): void => {
  const { node } = frame;
  previous.firstHeadingLevel ??= frame.firstHeadingLevel;
  previous.firstHeadingText ??= frame.firstHeadingText;
  if (node !== undefined) {
    node.wordCount = frame.words;
    if (!frame.levelSet) {
      const inherited =
        previous.node === undefined || previous.node.level < 0 ? 0 : previous.node.level;
      node.level = frame.firstHeadingLevel ?? inherited;
    }
    if (!frame.textSet) {
      node.text = frame.firstHeadingText ?? "";
    }
  }
  previous.words += frame.words;
  state.current = previous;
};

const rootFrameOf = (): Frame => ({
  node: undefined,
  children: [],
  headings: [],
  depth: 0,
  words: 0,
  levelSet: false,
  textSet: false,
  firstHeadingLevel: undefined,
  firstHeadingText: undefined,
});

const emptyWalk = (): WalkedArticle => ({
  nodes: [],
  wordCount: 0,
  diagnostics: [],
  truncatedText: 0,
  truncatedDepth: 0,
  builtNodes: 0,
});

export const walkArticle = (parsed: ParsedHtml): WalkedArticle => {
  const article = firstArticleOf(parsed.root);
  if (article === undefined) {
    return emptyWalk();
  }
  const root: Frame = rootFrameOf();
  const state: WalkState = {
    current: root,
    tasks: [],
    diagnostics: [],
    truncatedText: 0,
    truncatedDepth: 0,
    built: 0,
  };
  pushChildren(article, state);
  for (const task of drainStack(state.tasks)) {
    if (task.kind === "exit") {
      closeFrame(task.frame, task.previous, state);
      continue;
    }
    enterNode(task.node, state);
  }
  return {
    nodes: root.children,
    wordCount: root.words,
    diagnostics: state.diagnostics,
    truncatedText: state.truncatedText,
    truncatedDepth: state.truncatedDepth,
    builtNodes: state.built,
  };
};
