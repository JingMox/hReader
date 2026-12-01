// This layer owns `spanOf` (`packages/core/src/html/span.ts`) — the single existence criterion
// for an element's source span.
// All three arms must really run: has a span / element exists but has no `span` (→ zero-width
// `ZERO_SPAN`) / element does not exist (→ `null`).
// `null` only means "element does not exist"; "element exists but is zero-width" must be judged
// by the call site itself via `span.end <= span.start`.

import { describe, expect, it } from "vitest";

import type { HtmlElementNode, HtmlNode } from "../../src/html/constants";
import { parseHtml } from "../../src/html/parse";
import { spanOf } from "../../src/html/span";

const HTML = "<article><p>一</p></article>";

const elementsOf = (node: HtmlNode): HtmlElementNode[] => {
  const found: HtmlElementNode[] = [];
  const walk = (current: HtmlNode): void => {
    if (current.kind === "element") {
      found.push(current);
      for (const child of current.children) walk(child);
      return;
    }
    if (current.kind === "document") {
      for (const child of current.children) walk(child);
    }
  };
  walk(node);
  return found;
};

const articleOf = (locations = true): HtmlElementNode => {
  const [article] = elementsOf(parseHtml(HTML, { locations }).root).filter(
    (element) => element.tag === "article",
  );
  if (article === undefined) throw new Error("no <article> in the parse tree");
  return article;
};

describe("spanOf · three inputs", () => {
  it("should return the span of an element parsed with locations", () => {
    const article = articleOf();

    const span = spanOf(article);

    // The span is a **source coordinate**: the `<article>` of the whole tree necessarily covers `[0, HTML.length)`.
    expect(span).toStrictEqual(article.span);
    expect(span.start).toBe(0);
    expect(span.end).toBe(HTML.length);
  });

  it("should return a zero-width span for an element without a span", () => {
    // A `locations: false` tree has **no** `span` field at all (`span?: SourceSpan`): the element
    // exists, so the answer is zero-width, not `null` — `null` is reserved for "element does not
    // exist", otherwise call sites would mistake "zero-width" for "no such element".
    const bare = articleOf(false);
    expect(bare).not.toHaveProperty("span");

    expect(spanOf(bare)).toStrictEqual({ start: 0, end: 0, innerStart: 0, innerEnd: 0 });
  });

  it("should return null when the element is missing", () => {
    // Call sites often use `.at(-1)`: it must not throw when there is no such element.
    expect(spanOf(undefined)).toBeNull();
  });
});
