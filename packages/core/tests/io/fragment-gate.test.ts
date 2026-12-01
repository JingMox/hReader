// This layer: the adversarial matrix for pure-layer fragment validation (imports only
// ops/patch-node, not via io) plus the "tolerance boundary" record.

import { describe, expect, it } from "vitest";

import type { HtmlElementNode } from "../../src/html/constants";

import { parseFragment } from "../../src/ops/patch-node";
import { ACCEPTED_FRAGMENTS, REJECTED_FRAGMENTS, rejectedFragmentOf } from "./fragments";

describe("parseFragment · fragments that must be rejected", () => {
  it.each(REJECTED_FRAGMENTS)(
    "should reject $fragment with $code",
    ({ fragment, code, marker }) => {
      const failure = rejectedFragmentOf(fragment);
      expect(failure.code).toBe(code);
      expect(failure.message).toContain(marker);
    },
  );
});

const fragmentElementOf = (html: string): HtmlElementNode => {
  const node = parseFragment(html);
  if (node.kind !== "element") throw new Error(`fragment root is not an element: ${node.kind}`);
  return node;
};

describe("parseFragment · fragments that must be accepted", () => {
  it.each(ACCEPTED_FRAGMENTS)("should accept $fragment", ({ fragment, tag }) => {
    expect(fragmentElementOf(fragment).tag).toBe(tag);
  });

  it("should keep the author attributes verbatim (id stripping happens later)", () => {
    const node = fragmentElementOf('<p data-hr-id="p1" class="lead" title="t">x</p>');

    expect(node.attrs).toEqual([
      ["class", "lead"],
      ["title", "t"],
    ]);
  });

  it("should keep nested inline markup and text", () => {
    expect(fragmentElementOf("<p>前<b>中</b>后</p>").children.length).toBe(3);
  });

  it("should tolerate whitespace around a single root and a missing end tag", () => {
    expect(fragmentElementOf("  <p>x</p>  ").tag).toBe("p");
    expect(fragmentElementOf("<p>未闭合").tag).toBe("p");
  });

  it("should drop the shell but keep the inner element as the only root", () => {
    expect(fragmentElementOf("<html><body><section>x</section></body></html>").tag).toBe("section");
  });
});

describe("parseFragment · SVG animation writing event attributes", () => {
  const rejects = (html: string): string => {
    try {
      parseFragment(html);
      return "no_throw";
    } catch (error: unknown) {
      const code: unknown = Reflect.get(Object(error), "code");
      return typeof code === "string" ? code : "no_code";
    }
  };

  it("should reject an SVG animation that writes an on* attribute", () => {
    expect(rejects('<svg><set attributeName="onload" to="alert(1)"/></svg>')).toBe(
      "forbidden_content",
    );
    expect(rejects('<svg><animate attributeName="onclick" to="x"/></svg>')).toBe(
      "forbidden_content",
    );
  });

  it("should allow an SVG animation targeting a non-event attribute and a non-svg <set>", () => {
    expect(fragmentElementOf('<svg><set attributeName="fill" to="red"/></svg>').tag).toBe("svg");
    expect(fragmentElementOf('<div><set attributeName="onload"/></div>').tag).toBe("div");
  });
});

describe("parseFragment · constructs the parser swallows or moves", () => {
  // What these four fragment kinds share: the parser **does not error**, it just ignores
  // the element or moves it outside the container. What rejects them is the four checks of
  // fragment validation — degrade any of them to a no-op and these go from `invalid_*`
  // back to `no_throw`.
  const CASES: readonly { fragment: string; code: string; marker: string; why: string }[] = [
    {
      fragment: "<select><div>x</div></select>",
      code: "invalid_input",
      marker: "被丢弃（<div>）",
      why: "`<div>` inside `<select>` is ignored wholesale (assertTokensSurvived)",
    },
    {
      fragment: "<td><tr>x</tr></td>",
      code: "invalid_input",
      marker: "移到了包装容器之外（<tr>/文本）",
      why: "`<tr>` cannot nest inside `<td>` and is pushed outside the wrapper (assertNothingEscaped)",
    },
    {
      fragment: "<table><p>x</p></table>",
      code: "invalid_fragment",
      marker: "恰好有一个根元素（实际 2 个根级内容节点）",
      why: "`<p>` is foster-parented before `<table>`, adding one extra root (the root-count check before assertNothingEscaped)",
    },
    {
      fragment: "<tr><td>b</td></tr></table><p>evil</p>",
      code: "invalid_input",
      marker: "闭合了外层的 <table>",
      why: "`</table>` closes the wrapping ancestor, so the following `<p>` is pushed outside the wrapper (assertNoAncestorClosed, rejected before parsing)",
    },
  ];

  it.each(CASES)("should reject $fragment ($why)", ({ fragment, code, marker }) => {
    const failure = rejectedFragmentOf(fragment);

    expect(failure.code).toBe(code);
    expect(failure.message).toContain(marker);
  });
});
