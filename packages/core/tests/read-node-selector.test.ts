// This layer owns `hr_read_node`'s selector grammar (4 forms + illegal rejection); truncation,
// annotations and shell are not tested here.

import { describe, expect, it } from "vitest";

import { HrError, parseHtml, readNode } from "../src/index";
import type { ReadNodeResult } from "../src/index";

const DOC =
  '<article data-hr-id="post"><h2 data-hr-id="head">标题</h2>' +
  '<section data-hr-id="s1">一</section><section data-hr-id="s2">二</section>' +
  '<div data-hr-id="wrap"><p data-hr-id="p1">段</p></div>' +
  '<div id="legacy">旧壳</div></article>';

const read = (target: string, html: string = DOC): ReadNodeResult =>
  readNode(parseHtml(html), target);

/** Return the error instead of throwing: the matrix cases must prove both `instanceof HrError` and `code`. */
const codeOf = (target: string, html: string = DOC): string => {
  const error = errorOf(target, html);
  return error instanceof HrError ? error.code : "no-throw";
};

const errorOf = (target: string, html: string = DOC): unknown => {
  try {
    read(target, html);
  } catch (error) {
    return error;
  }
  return undefined;
};

const codesOf = (target: string): readonly string[] =>
  read(target).diagnostics.map((diagnostic) => diagnostic.code);

describe("selector · the four legal shapes", () => {
  it("should resolve #<id> to the element carrying that data-hr-id", () => {
    expect(read("#s2").html).toBe('<section data-hr-id="s2">二</section>');
  });

  it("should treat the three quote variants of [data-hr-id] as the same selector", () => {
    const doubled = read('[data-hr-id="s2"]').html;
    const single = read("[data-hr-id='s2']").html;
    const bare = read("[data-hr-id=s2]").html;

    expect(single).toBe(doubled);
    expect(bare).toBe(doubled);
    expect(doubled).toBe('<section data-hr-id="s2">二</section>');
  });

  it("should treat #<id> and [data-hr-id] as synonyms", () => {
    const byId = read("#s2");
    const byAttribute = read('[data-hr-id="s2"]');

    expect(byId.html).toBe(byAttribute.html);
    expect(byId.annotations).toEqual(byAttribute.annotations);
    expect(byId.diagnostics).toEqual(byAttribute.diagnostics);
  });

  it("should resolve a bare tag to the first element of that tag in document order", () => {
    expect(read("section").html).toBe('<section data-hr-id="s1">一</section>');
  });

  it("should accept an uppercase #id because data-hr-id allows uppercase (contract)", () => {
    // `HR_ID_PATTERN` allows uppercase ids like `hr-Ab12`, so the narrow selector grammar must accept them too — `#hr-Ab12` must not be judged illegal.
    const html = '<article data-hr-id="hr-Root"><p data-hr-id="hr-Ab12">正文</p></article>';

    expect(read("#hr-Ab12", html).html).toBe('<p data-hr-id="hr-Ab12">正文</p>');
  });
});

describe("selector · child combinators and nth-of-type", () => {
  it("should resolve a child selector with an explicit index", () => {
    expect(read("div > p:nth-of-type(1)").html).toBe('<p data-hr-id="p1">段</p>');
    expect(read("article>section:nth-of-type(2)").html).toBe(
      '<section data-hr-id="s2">二</section>',
    );
    expect(read("article  >  section:nth-of-type(1)").html).toBe(
      '<section data-hr-id="s1">一</section>',
    );
  });

  it("should count nth-of-type among same-tag siblings, not globally", () => {
    // A `<section>`'s index inside the article is "the Nth of the same tag"; an interleaved `<div>` does not affect it.
    expect(read("article > section:nth-of-type(2)").html).toContain("s2");
    expect(codeOf("article > section:nth-of-type(3)")).toBe("node_not_found");
  });

  it("should ignore a native id that has no data-hr-id", () => {
    expect(codeOf("#legacy")).toBe("node_not_found");
  });

  it("should prefer data-hr-id over a native id on the same element", () => {
    const html = '<div id="legacy" data-hr-id="anchor">双锚</div>';

    expect(read("#anchor", html).html).toBe('<div id="legacy" data-hr-id="anchor">双锚</div>');
    expect(codeOf("#legacy", html)).toBe("node_not_found");
  });
});

describe("selector · the #id synonym trap", () => {
  // In one document `id="twin"` and `data-hr-id="twin"` sit on **different** elements, the shell
  // element first. If the implementation mistakenly used the native id attribute (or
  // getElementById), it would read the shell element instead of the body element — exactly the
  // hole to close: `#x` and `[data-hr-id=x]` only honor `data-hr-id`; the native `id` plays no
  // part.
  const TRAP =
    '<article data-hr-id="post"><div id="twin">壳</div><section data-hr-id="twin">正文</section></article>';

  it("should resolve #<id> to data-hr-id even when a native id with the same value comes first", () => {
    const result = read("#twin", TRAP);

    expect(result.html).toBe('<section data-hr-id="twin">正文</section>');
  });

  it("should refuse a native only id instead of falling back to it", () => {
    expect(codeOf("#twin", '<article data-hr-id="post"><div id="twin">壳</div></article>')).toBe(
      "node_not_found",
    );
  });

  it("should match [data-hr-id] strictly on the attribute value", () => {
    expect(read('[data-hr-id="twin"]', TRAP).html).toBe(
      '<section data-hr-id="twin">正文</section>',
    );
  });
});

describe("selector · diagnostics for multiple matches", () => {
  it("should reject a child selector that omits the nth-of-type index", () => {
    expect(codeOf("article > section")).toBe("invalid_selector");
    expect(codeOf("article > section:nth-of-type()")).toBe("invalid_selector");
    expect(codeOf("article > section:nth-of-type(2")).toBe("invalid_selector");
  });

  it("should report ambiguous_selector with the real match count", () => {
    const result = read("section");

    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["ambiguous_selector"]);
    expect(result.diagnostics[0]?.message).toContain("命中 2 个元素");
    expect(result.diagnostics[0]?.severity).toBe("warning");
  });

  it("should stay silent when only one element matches", () => {
    expect(codesOf("h2")).toEqual([]);
    expect(codesOf("p")).toEqual([]);
  });
});

interface Illegal {
  readonly input: string;
  readonly why: string;
}

const ILLEGAL: readonly Illegal[] = [
  { input: "", why: "empty string" },
  { input: "   ", why: "pure whitespace" },
  { input: "*", why: "wildcard" },
  { input: "a,b", why: "comma list" },
  { input: "a b", why: "descendant selector" },
  { input: "a > *", why: "child selector + wildcard" },
  { input: ":not(.x)", why: "pseudo-class" },
  { input: ":first-child", why: "structural pseudo-class" },
  { input: "[href]", why: "attribute selector other than data-hr-id" },
  { input: "[data-hr-id]", why: "missing value" },
  { input: '[data-hr-id="s1', why: "unclosed quote" },
  { input: '[data-hr-id="s1"', why: "unclosed bracket" },
  { input: '[data-hr-id="s1"]x', why: "trailing garbage" },
  { input: "article > section:nth-of-type(0)", why: "index 0" },
  { input: "article > section:nth-of-type(-1)", why: "negative index" },
  { input: "article > section:nth-of-type(1.5)", why: "fractional index" },
  { input: "article > section:nth-of-type(+2)", why: "signed index" },
  { input: "article > section:nth-of-type( 2 )", why: "spaces inside the index" },
  { input: "article > section:nth-of-type(2)x", why: "garbage after the index" },
  { input: "article >", why: "child selector missing right side" },
  { input: "(", why: "bare paren" },
  { input: "#", why: "missing id after #" },
  { input: "#s2 x", why: "trailing after id" },
  { input: "my-tag", why: "tag name with a hyphen" },
  { input: "＃s2", why: "fullwidth hash" },
  { input: `#${"a".repeat(200_000)}!`, why: "overlong string with trailing garbage" },
];

describe("selector · illegal grammar is rejected, never degraded", () => {
  it.each(ILLEGAL)("should reject $why as invalid_selector", ({ input }) => {
    expect(codeOf(input)).toBe("invalid_selector");
  });

  it("should keep the thrown error a HrError that survives the public entry", async () => {
    const foreign = await import("@hreader/core");
    const error = errorOf("");

    expect(error).toBeInstanceOf(HrError);
    expect(error).toBeInstanceOf(foreign.HrError);
    expect(error).toHaveProperty("name", "HrError");
    expect(error).toHaveProperty("code", "invalid_selector");
  });
});

describe("selector · missing targets (not a grammar error)", () => {
  it("should throw node_not_found when the grammar is fine but nothing matches", () => {
    expect(codeOf("#nope")).toBe("node_not_found");
    expect(codeOf("table")).toBe("node_not_found");
    expect(codeOf("article > div:nth-of-type(9)")).toBe("node_not_found");
  });

  it("should treat an uppercase #id as a miss, not a grammar error (contract)", () => {
    // `#S2` is grammatically legal (uppercase ids may be written); the document only has lowercase `s2`, so it is "not found" rather than "illegal".
    expect(codeOf("#S2")).toBe("node_not_found");
  });
});
