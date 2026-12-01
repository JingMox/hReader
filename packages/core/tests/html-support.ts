// Small HTML utilities shared by tests: tree traversal, element lookup by tag, and calls that
// erase the type at runtime.

import type { HtmlElementNode, HtmlNode, ParsedHtml } from "../src/index";

export const codesOf = (parsed: ParsedHtml): readonly string[] =>
  parsed.diagnostics.map((diagnostic) => diagnostic.code);

export const messagesOf = (parsed: ParsedHtml): readonly string[] =>
  parsed.diagnostics.map((diagnostic) => diagnostic.message);

/** Only element/document have children; other nodes return an empty list, saving callers a branch. */
export const childrenOf = (node: HtmlNode): readonly HtmlNode[] =>
  node.kind === "element" || node.kind === "document" ? node.children : [];

const pushChildrenReversed = (stack: HtmlNode[], children: readonly HtmlNode[]): void => {
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (child !== undefined) {
      stack.push(child);
    }
  }
};

/** Iterative DFS: find the first element whose tag matches (recursion would blow the stack on deep trees — not risking it here). */
export const findElement = (node: HtmlNode, tag: string): HtmlElementNode | undefined => {
  const stack: HtmlNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      break;
    }
    if (current.kind === "element" && current.tag === tag) {
      return current;
    }
    pushChildrenReversed(stack, childrenOf(current));
  }
  return undefined;
};

export const collectElements = (node: HtmlNode): readonly HtmlElementNode[] => {
  const found: HtmlElementNode[] = [];
  const stack: HtmlNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      break;
    }
    if (current.kind === "element") {
      found.push(current);
    }
    pushChildrenReversed(stack, childrenOf(current));
  }
  return found;
};

export const requireElement = (node: HtmlNode, tag: string): HtmlElementNode => {
  const found = findElement(node, tag);
  if (found === undefined) {
    throw new Error(`expected <${tag}> in tree`);
  }
  return found;
};

export const attributeValue = (node: HtmlElementNode, name: string): string | undefined =>
  node.attrs.find(([key]) => key === name)?.[1];

/**
 * Call a function as a JS caller would (bypassing the TS string parameter): `parseHtml`'s
 * `invalid_html` branch can only be triggered by calls outside the type system, and this repo
 * bans `as` / `any` / type-suppression comments, so this goes through `Function` type erasure —
 * what is asserted is the runtime contract itself.
 */
export const callWithUnknown = (fn: unknown, input: unknown): void => {
  if (typeof fn !== "function") {
    throw new Error("expected a function");
  }
  Reflect.apply(fn, undefined, [input]);
};

export const catchThrown = (action: () => void): unknown => {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
};
