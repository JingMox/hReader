// This layer owns: layout-constraint checks (component structure spec + banned inline style); it only reads the tree and produces diagnostics — it does not modify the document or touch IO.

import {
  COMPONENT_ATTRIBUTE,
  DIAGNOSTIC_SEVERITY,
  HR_ID_ATTRIBUTE,
  type Diagnostic,
  type DiagnosticCode,
  type HtmlElementNode,
  type HtmlNode,
} from "../html/constants";
import { joinPath, pathSegment } from "../html/path";
import { drainStack } from "../html/stack";
import { attributeOf } from "../model/attrs";
import { componentRuleOf, type ComponentRule } from "./components";

/** Diagnostic cap: a document full of inline styles should not bloat the reply unboundedly (same idea as `LINT_HIT_LIMIT`). */
export const LAYOUT_ISSUE_LIMIT = 100;

/** The inside of inline SVG / MathML is drawing semantics (`style` attributes and `<g>` nesting are normal there), not layout — don't descend into it. */
const FOREIGN_TAGS: ReadonlySet<string> = new Set(["svg", "math"]);

interface Task {
  readonly node: HtmlNode;
  readonly path: string;
}

const labelOf = (node: HtmlElementNode): string => {
  const id = attributeOf(node, HR_ID_ATTRIBUTE);
  return id === undefined ? `<${node.tag}>` : `<${node.tag} ${HR_ID_ATTRIBUTE}="${id}">`;
};

const issueOf = (code: DiagnosticCode, message: string, path: string): Diagnostic => ({
  code,
  severity: DIAGNOSTIC_SEVERITY[code],
  message,
  path,
});

const childTagsOf = (node: HtmlElementNode): readonly string[] =>
  node.children.flatMap((child) => (child.kind === "element" ? [child.tag] : []));

const tagListOf = (tags: readonly string[]): string => tags.map((tag) => `<${tag}>`).join(" 或 ");

const rootIssuesOf = (
  node: HtmlElementNode,
  rule: ComponentRule,
  path: string,
): readonly Diagnostic[] =>
  rule.roots.includes(node.tag)
    ? []
    : [
        issueOf(
          "component_root",
          `组件 ${rule.name} 的根应是 ${tagListOf(rule.roots)}，现在是 ${labelOf(node)}`,
          path,
        ),
      ];

const countIssuesOf = (
  node: HtmlElementNode,
  rule: ComponentRule,
  path: string,
): readonly Diagnostic[] => {
  const [min, max] = rule.count;
  const count = childTagsOf(node).length;
  if (count >= min && count <= max) return [];
  const wanted = min === max ? `恰好 ${String(min)} 个` : ` ${String(min)}–${String(max)} 个`;
  return [
    issueOf(
      "component_shape",
      `组件 ${rule.name} 的直接子元素应为${wanted}，${labelOf(node)} 里有 ${String(count)} 个`,
      path,
    ),
  ];
};

const missingIssuesOf = (
  node: HtmlElementNode,
  rule: ComponentRule,
  path: string,
): readonly Diagnostic[] => {
  const tags = childTagsOf(node);
  return rule.requires
    .filter((group) => !group.some((tag) => tags.includes(tag)))
    .map((group) =>
      issueOf(
        "component_shape",
        `组件 ${rule.name} 缺少直接子元素 ${tagListOf(group)}：${labelOf(node)}`,
        path,
      ),
    );
};

/** Values outside the whitelist are already reported as `invalid_component` by the parse layer; don't report them again here. */
const componentIssuesOf = (node: HtmlElementNode, path: string): readonly Diagnostic[] => {
  const name = attributeOf(node, COMPONENT_ATTRIBUTE);
  const rule = name === undefined ? undefined : componentRuleOf(name);
  if (rule === undefined) return [];
  return [
    ...rootIssuesOf(node, rule, path),
    ...countIssuesOf(node, rule, path),
    ...missingIssuesOf(node, rule, path),
  ];
};

const styleIssuesOf = (node: HtmlElementNode, path: string): readonly Diagnostic[] =>
  attributeOf(node, "style") === undefined
    ? []
    : [
        issueOf(
          "inline_style",
          `${labelOf(node)} 带内联 style：长相交给主题，请删掉 style 属性`,
          path,
        ),
      ];

const childrenOf = (node: HtmlNode): readonly HtmlNode[] => {
  if (node.kind === "document") return node.children;
  return node.kind === "element" && !FOREIGN_TAGS.has(node.tag) ? node.children : [];
};

/** Push in reverse order so pops come out in document order; the path uses the same convention as parse-layer diagnostics (the raw index in the parent's `children`). */
const pushChildren = (task: Task, stack: Task[]): void => {
  const children = childrenOf(task.node);
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (child?.kind === "element") {
      stack.push({ node: child, path: joinPath(task.path, pathSegment(child.tag, index)) });
    }
  }
};

/**
 * The input may be a whole document tree or a single fragment root: a fragment root's own
 * path is recorded as `<tag>[0]`. Results come in document order, at most `LAYOUT_ISSUE_LIMIT` items.
 */
export const checkLayout = (root: HtmlNode): readonly Diagnostic[] => {
  const issues: Diagnostic[] = [];
  const stack: Task[] = [
    { node: root, path: root.kind === "element" ? pathSegment(root.tag, 0) : "" },
  ];
  for (const task of drainStack(stack)) {
    if (task.node.kind === "element") {
      issues.push(...styleIssuesOf(task.node, task.path));
      issues.push(...componentIssuesOf(task.node, task.path));
    }
    if (issues.length >= LAYOUT_ISSUE_LIMIT) break;
    pushChildren(task, stack);
  }
  return issues.slice(0, LAYOUT_ISSUE_LIMIT);
};
