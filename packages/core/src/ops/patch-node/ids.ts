// This layer: collecting and stripping `data-hr-id`; IDs inside a fragment are never trusted — strip the whole tree first, then re-inject.

import type { HtmlAttribute, HtmlElementNode, HtmlNode } from "../../html/constants";
import { HR_ID_ATTRIBUTE } from "../../html/constants";
import { drainStack } from "../../html/stack";
import { walkElements } from "./walk";

const isHrId = (attribute: HtmlAttribute): boolean => attribute[0] === HR_ID_ATTRIBUTE;

/** IDs already taken in the document (illegal values included): used as the reserved set when injecting a fragment, avoiding collisions that produce duplicate IDs. */
export const collectHrIds = (root: HtmlNode): readonly string[] => {
  const ids: string[] = [];
  walkElements(root, (node) => {
    for (const attribute of node.attrs) {
      if (isHrId(attribute)) ids.push(attribute[1]);
    }
  });
  return ids;
};

interface Sink {
  readonly push: (node: HtmlNode) => void;
}

interface EnterTask {
  readonly kind: "enter";
  readonly node: HtmlNode;
  readonly sink: Sink;
}

interface ExitTask {
  readonly kind: "exit";
  readonly node: HtmlElementNode;
  readonly attrs: readonly HtmlAttribute[];
  readonly children: readonly HtmlNode[];
  readonly sink: Sink;
}

type StripTask = EnterTask | ExitTask;

const openElement = (task: EnterTask, element: HtmlElementNode, stack: StripTask[]): void => {
  const children: HtmlNode[] = [];
  const sink: Sink = { push: (child) => children.push(child) };
  stack.push({
    kind: "exit",
    node: element,
    attrs: element.attrs.filter((attribute) => !isHrId(attribute)),
    children,
    sink: task.sink,
  });
  for (let index = element.children.length - 1; index >= 0; index -= 1) {
    const child = element.children[index];
    if (child !== undefined) stack.push({ kind: "enter", node: child, sink });
  }
};

/** Rebuild rather than mutate in place: the passed `parsed.root` may still be referenced elsewhere; patch must not mutate its inputs. */
export const stripHrIds = (root: HtmlNode): HtmlNode => {
  let result: HtmlNode = root;
  const stack: StripTask[] = [
    {
      kind: "enter",
      node: root,
      sink: {
        push: (node) => {
          result = node;
        },
      },
    },
  ];
  for (const task of drainStack(stack)) {
    if (task.kind === "exit") {
      task.sink.push({
        kind: "element",
        tag: task.node.tag,
        attrs: task.attrs,
        children: task.children,
      });
      continue;
    }
    if (task.node.kind === "element") {
      openElement(task, task.node, stack);
      continue;
    }
    task.sink.push(task.node);
  }
  return result;
};
