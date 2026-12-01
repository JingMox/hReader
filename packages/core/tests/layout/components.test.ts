// This layer owns the one-to-one correspondence between the component rules table and
// `COMPONENT_WHITELIST` (add a value but forget its rule, and this turns red).

import { describe, expect, it } from "vitest";

import { COMPONENT_WHITELIST } from "../../src/html/constants";
import { COMPONENT_RULES, componentRuleOf } from "../../src/layout/components";

describe("component rules table", () => {
  it("should cover exactly the whitelisted component names", () => {
    expect(COMPONENT_RULES.map((rule) => rule.name).sort()).toEqual(
      [...COMPONENT_WHITELIST].sort(),
    );
  });

  it("should give every rule at least one root tag and a sane count range", () => {
    const broken = COMPONENT_RULES.filter(
      (rule) => rule.roots.length === 0 || rule.count[0] > rule.count[1],
    );

    expect(broken).toEqual([]);
  });

  it("should look a rule up by name and return undefined for an unknown one", () => {
    expect(componentRuleOf("media-card")?.requires).toEqual([["audio", "video"], ["figcaption"]]);
    expect(componentRuleOf("nope")).toBeUndefined();
  });
});
