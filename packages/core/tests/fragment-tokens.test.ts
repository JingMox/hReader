// This layer owns both the "allow / refuse" sides of each of the four fragment-token scan
// checks — `scanTokens` (tokenizer counts), `assertNoAncestorClosed` (a wrapping ancestor got
// closed), `assertTokensSurvived` (the parser drops tags), `assertNothingEscaped` (foster
// parenting moves content out of the wrapper); no tree building, no IO.
//
// The four checks are the only net catching the class of defects where "the parser reports no
// error, yet something is gone from the written bytes": a red case means the corresponding check
// was deleted or degraded into a no-op.

import type { HtmlElementNode, HtmlNode } from "../src/html/constants";
import { parseHtml } from "../src/html/parse";
import type { FragmentTokens } from "../src/ops/patch-node/fragment-tokens";
import {
  assertNoAncestorClosed,
  assertNothingEscaped,
  assertTokensSurvived,
  scanTokens,
} from "../src/ops/patch-node/fragment-tokens";
import { describe, expect, it } from "vitest";

/** Take code/message out of the thrown error: when the check degrades into a no-op no error reaches here and `code` becomes `no_throw`. */
const failureOf = (body: () => void): { code: string; message: string } => {
  try {
    body();
  } catch (error) {
    const code: unknown = Reflect.get(Object(error), "code");
    const message: unknown = Reflect.get(Object(error), "message");
    return {
      code: typeof code === "string" ? code : "no_code",
      message: typeof message === "string" ? message : "no_message",
    };
  }
  return { code: "no_throw", message: "" };
};

/** Take from the parsed tree "the ancestor chain down to the first `<tag>` (inclusive)": the chain objects must be the same instances as in the tree. */
const chainToTag = (root: HtmlNode, tag: string): readonly HtmlElementNode[] => {
  const path: HtmlElementNode[] = [];
  const walk = (node: HtmlNode): boolean => {
    if (node.kind !== "element" && node.kind !== "document") return false;
    if (node.kind === "element") path.push(node);
    if (node.kind === "element" && node.tag === tag) return true;
    for (const child of node.children) {
      if (walk(child)) return true;
    }
    if (node.kind === "element") path.pop();
    return false;
  };
  if (!walk(root)) throw new Error(`test fixture: no <${tag}> in the tree`);
  return path;
};

/** Run `assertNoAncestorClosed` once: the result is both the allow/refuse outcome and hands the tokens back to whoever wants the counters. */
const closedFailureOf = (
  fragment: string,
  ancestors: readonly string[],
): { readonly code: string; readonly message: string; readonly tokens: FragmentTokens } => ({
  ...failureOf(() => {
    assertNoAncestorClosed(scanTokens(fragment, ancestors), ancestors);
  }),
  tokens: scanTokens(fragment, ancestors),
});

/** Run `assertTokensSurvived` once: `parsed` is the document string of the fragment already parsed with its ancestor chain on. */
const survivedFailureOf = (
  fragment: string,
  context: { readonly ancestors: readonly string[]; readonly parsed: string },
): { readonly code: string; readonly message: string } =>
  failureOf(() => {
    assertTokensSurvived(
      scanTokens(fragment, context.ancestors),
      parseHtml(context.parsed).root,
      context.ancestors,
    );
  });

describe("scanTokens · tokenizer counts", () => {
  it("should count start tags in document order and report no closed ancestor", () => {
    expect(scanTokens("<tr><td>b</td></tr>", ["table", "tbody"])).toEqual({
      startTags: ["tr", "td"],
      closedAncestor: undefined,
    });
  });

  it("should not count wrapper ancestors as fragment start tags", () => {
    // The ancestor chain is spliced into the parse input by the test itself, not written by the user: counting it would make `assertTokensSurvived` see extra elements.
    expect(scanTokens("<td>b</td>", ["table", "tbody", "tr"]).startTags).toEqual(["td"]);
  });

  it("should treat raw-text container bodies as literal text, not as tags", () => {
    // Inside `<textarea>` parse5 produces no child tokens: counting it would misjudge `<b>` as "dropped".
    expect(scanTokens("<textarea><b>x</b></textarea>", []).startTags).toEqual(["textarea"]);
  });

  it("should ignore comments, doctypes and whitespace", () => {
    expect(scanTokens("<!-- c --><p>x</p>", []).startTags).toEqual(["p"]);
  });
});

describe("assertNoAncestorClosed · wrapping ancestor closed", () => {
  it("should stay silent when the fragment never closes an ancestor", () => {
    expect(closedFailureOf("<tr><td>b</td></tr>", ["table", "tbody"]).code).toBe("no_throw");
  });

  it("should reject a fragment that closes the wrapper table and name the inner ancestors too", () => {
    const failure = closedFailureOf("<tr><td>b</td></tr></table><p>evil</p>", ["table", "tbody"]);

    expect(failure.code).toBe("invalid_input");
    // Closing `<table>` also closes `<tbody>` with it: if the message only named `<table>`, the user would step on it again after fixing.
    expect(failure.message).toContain("闭合了外层的 <table>");
    expect(failure.message).toContain("<table><tbody>");
    expect(failure.message).toContain("</table>");
  });

  it("should allow a nested end tag of the same name that closes its own element", () => {
    // Writing a complete `<table>…</table>` under a `<tbody>` target: depth goes +1 then -1, which does not count as escaping.
    const { tokens } = closedFailureOf("<tbody><tr><td>b</td></tr></tbody>", ["table"]);
    expect(tokens.closedAncestor).toBeUndefined();
  });

  it("should not talk about inner ancestors when the wrapper is a single element", () => {
    // With a single-level ancestor chain there is no "with it" to talk about: forcing a clause in would make people think another level was closed too.
    const failure = closedFailureOf("</table><p>x</p>", ["table"]);

    expect(failure.code).toBe("invalid_input");
    expect(failure.message).toContain("闭合了外层的 <table>");
    expect(failure.message).not.toContain("连带包装祖先");
  });
});

describe("assertTokensSurvived · parser drops tags", () => {
  it("should stay silent for a table row fragment whose elements all survive", () => {
    const survived = survivedFailureOf("<tr><td>b</td></tr>", {
      ancestors: ["table", "tbody"],
      parsed: "<table><tbody><tr><td>b</td></tr></tbody></table>",
    });

    expect(survived.code).toBe("no_throw");
  });

  it("should not report elements the parser implies (tbody/colgroup/head/body)", () => {
    // The fragment has no `<tbody>` token, the parser implied one: an implied element does not count as "lost".
    const survived = survivedFailureOf("<tr><td>b</td></tr>", {
      ancestors: ["table"],
      parsed: "<table><tr><td>b</td></tr></table>",
    });

    expect(survived.code).toBe("no_throw");
  });

  it("should reject a div swallowed by a select and name it", () => {
    const failure = survivedFailureOf("<div>x</div>", {
      ancestors: [],
      parsed: "<select><div>x</div></select>",
    });

    expect(failure.code).toBe("invalid_input");
    expect(failure.message).toContain("1 个元素在解析时被丢弃");
    expect(failure.message).toContain("<div>");
  });

  it("should count a fragment element whose wrapper ancestor is missing from the tree", () => {
    // When the ancestor tag is not in the tree the count must not turn into NaN: it must honestly count as "none at all".
    const survived = survivedFailureOf("<p>x</p>", { ancestors: ["table"], parsed: "<p>x</p>" });

    expect(survived.code).toBe("no_throw");
  });
});

describe("assertNothingEscaped · content moved out of the wrapper", () => {
  it("should stay silent when every fragment node sits inside the context", () => {
    const html = "<table><tbody><tr><td>b</td></tr></tbody></table>";
    const root = parseHtml(html).root;

    expect(() => {
      assertNothingEscaped(root, chainToTag(root, "tbody"));
    }).not.toThrow();
  });

  it("should reject a paragraph fostered out of the table body", () => {
    // A `<p>` inside `<tbody>` gets foster-parented to before `<table>`: the root list only looks at container children, so it silently goes missing.
    const html = "<table><tbody><tr><td>b</td></tr><p>evil</p></tbody></table>";
    const root = parseHtml(html).root;
    const failure = failureOf(() => {
      assertNothingEscaped(root, chainToTag(root, "tbody"));
    });

    expect(failure.code).toBe("invalid_input");
    expect(failure.message).toContain("移到了包装容器之外");
    expect(failure.message).toContain("<p>");
  });
});

describe("assertNothingEscaped · when there is no wrapper to speak of", () => {
  it("should do nothing when there is no context chain to compare against", () => {
    // With no context layers (the fragment hangs directly on the document) there is no "wrapper" to speak of.
    const root = parseHtml("<div><p>x</p></div>").root;
    expect(() => {
      assertNothingEscaped(root, []);
    }).not.toThrow();
  });

  it("should treat a context that is not in the tree as wrapping nothing", () => {
    // The chain element handed in by the caller comes from another tree (made up on the spot):
    // `pathToNode` cannot find it on this tree and must not crash over that; treat it as "nothing
    // was wrapped" and report the escape as usual, otherwise the user only sees a TypeError.
    const root = parseHtml("<div><p>x</p></div>").root;
    const detached = chainToTag(parseHtml("<div><p>y</p></div>").root, "div");
    const failure = failureOf(() => {
      assertNothingEscaped(root, detached);
    });

    expect(failure.code).toBe("invalid_input");
    expect(failure.message).toContain("移到了包装容器之外");
  });
});
