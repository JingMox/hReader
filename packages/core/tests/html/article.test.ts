// This layer owns `hasArticle`, the minimal criterion for "is this a document" — it only looks
// at the tag, not at ids, not at structure.
//
// The two kinds of "not a document" map to two codes: a missing id can be fixed by one command
// (`hr normalize`), a missing `<article>` cannot.

import { describe, expect, it } from "vitest";

import { hasArticle } from "../../src/html/article";
import { parseHtml } from "../../src/html/parse";

const articleOf = (html: string): boolean => hasArticle(parseHtml(html));

describe("hasArticle · tag only", () => {
  it("should find <article> even when it carries no id at all", () => {
    expect(articleOf("<article><p>x</p></article>")).toBe(true);
    // id does not affect "is this a document": with or without `data-hr-id` it is true.
    expect(articleOf('<article data-hr-id="hr-a"><p>x</p></article>')).toBe(true);
  });

  it("should say no when the file is not a document", () => {
    expect(articleOf("<!doctype html><html><body><p>随手记一段</p></body></html>")).toBe(false);
    expect(articleOf("")).toBe(false);
  });
});
