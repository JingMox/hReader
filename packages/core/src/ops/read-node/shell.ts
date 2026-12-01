// This layer: judging/stripping the page shell (html/body/head, hr-meta, hr-theme, script/style/template); doesn't mutate inputs.

import type { HtmlElementNode, HtmlNode } from "../../html/constants";
import { drainStack } from "../../html/stack";
import { BLOCKED_CONTENT_TAGS, META_ANCHOR_ID, SHELL_TAGS, THEME_ANCHOR_ID } from "./constants";

interface Stripped {
  readonly root: HtmlElementNode;
  /** Count of stripped shell contents (`script`/`style`/`template`, plus the two anchors). */
  readonly stripped: number;
}

/** The target itself is shell: `html`/`body`/`head` and any `script`/`style`/`template`. */
export const isForbiddenTarget = (node: HtmlElementNode): boolean =>
  SHELL_TAGS.has(node.tag) || BLOCKED_CONTENT_TAGS.has(node.tag);

/** Anchor ids are reserved words: `#hr-meta`/`#hr-theme` point at shell anchors, unrelated to the `data-hr-id` space. */
export const isReservedAnchorId = (id: string): boolean =>
  id === META_ANCHOR_ID || id === THEME_ANCHOR_ID;

/** "Target itself is unreadable" only guards the entry: executable/template content in the subtree must be stripped wholesale to count as non-leaking. */
const isShellContent = (node: HtmlElementNode): boolean => BLOCKED_CONTENT_TAGS.has(node.tag);

interface Task {
  readonly node: HtmlNode;
  /** The sibling array this node lands in (the parent element's `children`). */
  readonly sink: HtmlNode[];
}

/**
 * Iterative copy: deep documents would blow the recursion stack. Only shell anchors are dropped; all other
 * nodes (text/comments included) are reused as-is. A new element's `children` and the landing array share
 * one reference, so no second "back-fill parents" pass is needed.
 */
export const stripShell = (node: HtmlElementNode): Stripped => {
  const children: HtmlNode[] = [];
  const root: HtmlElementNode = { kind: "element", tag: node.tag, attrs: node.attrs, children };
  const tasks: Task[] = [];
  let stripped = 0;
  const load = (source: readonly HtmlNode[], sink: HtmlNode[]): void => {
    for (const child of [...source].reverse()) {
      tasks.push({ node: child, sink });
    }
  };
  load(node.children, children);
  for (const task of drainStack(tasks)) {
    if (task.node.kind !== "element") {
      task.sink.push(task.node);
      continue;
    }
    if (isShellContent(task.node)) {
      stripped += 1;
      continue;
    }
    const sink: HtmlNode[] = [];
    task.sink.push({ kind: "element", tag: task.node.tag, attrs: task.node.attrs, children: sink });
    load(task.node.children, sink);
  }
  return { root, stripped };
};
