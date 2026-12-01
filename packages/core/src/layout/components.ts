// This layer owns: the structure spec table for semantic components (root tags, direct-child counts and required children); it does not walk documents or produce diagnostics.

export interface ComponentRule {
  /** The `data-hr-component` value, one-to-one with `COMPONENT_WHITELIST` in `html/constants.ts`. */
  readonly name: string;
  /** Allowed root tags. */
  readonly roots: readonly string[];
  /** Closed interval for the number of direct children. */
  readonly count: readonly [min: number, max: number];
  /** Each group needs at least one direct-child match (OR within a group, AND across groups). */
  readonly requires: readonly (readonly string[])[];
}

const ANY_COUNT: readonly [number, number] = [0, Number.POSITIVE_INFINITY];

const CALLOUT_ROOTS: readonly string[] = ["aside", "div", "section"];

export const COMPONENT_RULES: readonly ComponentRule[] = [
  { name: "kpi-bento", roots: ["section", "div", "ul"], count: [3, 6], requires: [] },
  { name: "callout-insight", roots: CALLOUT_ROOTS, count: ANY_COUNT, requires: [] },
  { name: "callout-warning", roots: CALLOUT_ROOTS, count: ANY_COUNT, requires: [] },
  { name: "split-compare", roots: ["section", "div"], count: [2, 2], requires: [] },
  { name: "deep-dive", roots: ["details"], count: ANY_COUNT, requires: [["summary"]] },
  { name: "step-timeline", roots: ["ol"], count: ANY_COUNT, requires: [["li"]] },
  { name: "diagram-stage", roots: ["figure"], count: ANY_COUNT, requires: [["figcaption"]] },
  {
    name: "media-card",
    roots: ["figure"],
    count: ANY_COUNT,
    requires: [["audio", "video"], ["figcaption"]],
  },
];

export const componentRuleOf = (name: string): ComponentRule | undefined =>
  COMPONENT_RULES.find((rule) => rule.name === name);
