// When a `<p>` wrapping text + `<table>` + more text splits into two pieces, **"the original
// element" is the first piece** — the first piece keeps the original `data-hr-id`, later pieces
// carry no id and get one from the injection phase. This layer owns `parseHtml`'s tree output;
// after landing on disk, "deleting the first piece deletes only the first piece" is pinned once
// more in `packages/cli/tests/implicit-end-tags.test.ts`.
//
// Why pin `data-hr-id` ownership separately: the injection phase renames duplicate ids, so
// "copied the original id" may be invisible on the **final bytes** (the second piece still gets a
// legal new id) — only looking directly at the parsed tree proves the second piece had **no** id
// to begin with (`implicit-close.ts`'s `withoutHrId`). Otherwise this criterion would be
// swallowed by injection's dedup logic.

import { describe, expect, it } from "vitest";

import { injectNodeIds, parseHtml, serializeHtml } from "../src/index";
import { closeImplicitParagraphs } from "../src/html/implicit-close";
import type { HtmlElementNode, HtmlNode, ParsedHtml } from "../src/index";
import { attributeValue, childrenOf, requireElement } from "./html-support";

const HR_ID = "data-hr-id";
const HR_ID_SHAPE = /^hr-[0-9a-f]{8}$/u;

/** A quirks document (**no** doctype): only our own `implicitClose` moves a `<table>` out of a `<p>`. */
const QUIRKS_DOC = [
  "<html><head><title>t</title></head><body>",
  '<article data-hr-id="hr-a"><p data-hr-id="hr-p1">甲',
  '<table data-hr-id="hr-t"><tr><td data-hr-id="hr-c">1</td></tr></table>',
  "乙</p></article>",
  "</body></html>",
].join("");

/** Same as above, but the table sits behind a layer of `<span>`: parse5 does not close `p` under quirks either, so `hasBlockInside` has to look inside. */
const QUIRKS_NESTED_DOC = [
  "<html><head><title>t</title></head><body>",
  '<article data-hr-id="hr-a"><p data-hr-id="hr-p1">甲<span data-hr-id="hr-s">',
  '<table data-hr-id="hr-t"><tr><td data-hr-id="hr-c">1</td></tr></table>',
  "</span>乙</p></article>",
  "</body></html>",
].join("");

const bodyOf = (parsed: ParsedHtml): HtmlElementNode => {
  const html = requireElement(parsed.root, "html");
  return requireElement(html, "body");
};

const articleChildrenOf = (parsed: ParsedHtml): readonly HtmlNode[] =>
  childrenOf(requireElement(bodyOf(parsed), "article"));

const paragraphsOf = (parsed: ParsedHtml): readonly HtmlElementNode[] =>
  articleChildrenOf(parsed).filter(
    (node): node is HtmlElementNode => node.kind === "element" && node.tag === "p",
  );

const idOf = (element: HtmlElementNode): string | undefined => attributeValue(element, HR_ID);

const twoPiecesOf = (parsed: ParsedHtml): readonly [HtmlElementNode, HtmlElementNode] => {
  const [first, second] = paragraphsOf(parsed);
  if (first === undefined || second === undefined)
    throw new Error("did not split into two <p> elements");
  return [first, second];
};

describe("parseHtml · id ownership of the split pieces", () => {
  it("should keep the original id on the first piece and leave the later piece id-less", () => {
    const parsed = parseHtml(QUIRKS_DOC);

    // The table is a **sibling** between the two `<p>` pieces, inside neither `<p>`.
    expect(articleChildrenOf(parsed).map((node) => node.kind === "element" && node.tag)).toEqual([
      "p",
      "table",
      "p",
    ]);
    const [first, second] = twoPiecesOf(parsed);

    // First piece = the original element: the id stays on it unchanged.
    expect(idOf(first)).toBe("hr-p1");
    // The later piece has no tag of its own in the source, hence no id "of its own": only the injection phase can compute one.
    expect(idOf(second)).toBeUndefined();
  });

  it("should hand the id-less piece a fresh id at injection time, not the original one", () => {
    const injected = injectNodeIds(parseHtml(QUIRKS_DOC));
    const [first, second] = twoPiecesOf(injected.parsed);

    expect(idOf(first)).toBe("hr-p1");
    const secondId = idOf(second);
    expect(secondId).toMatch(HR_ID_SHAPE);
    expect(secondId).not.toBe("hr-p1");
    // What shows up in the injected list is this piece's new id (not a rename — a fresh allocation).
    expect(injected.injected).toContain(secondId);
  });

  it("should be idempotent: re-parsing the serialized result splits nothing new", () => {
    const injected = injectNodeIds(parseHtml(QUIRKS_DOC));
    const [, second] = twoPiecesOf(injected.parsed);
    const again = injectNodeIds(parseHtml(serializeHtml(injected.parsed)));

    expect(again.injected).toEqual([]);
    expect(paragraphsOf(again.parsed).map(idOf)).toEqual(["hr-p1", idOf(second)]);
  });
});

describe("parseHtml · split-piece spans and the nested block", () => {
  it("should give each piece its own source range when locations are on", () => {
    const parsed = parseHtml(QUIRKS_DOC, { locations: true });
    const [first, second] = twoPiecesOf(parsed);

    // The first piece ends where the table begins (`start` is the beginning of its own content,
    // the `<p …>` start tag belongs to it); the second piece only holds the text after the table
    // and does not wrap the table that moved out — the two spans do not overlap, so each can be
    // deleted separately.
    expect(first.span?.end).toBe(QUIRKS_DOC.indexOf("<table"));
    expect(second.span?.start).toBe(QUIRKS_DOC.indexOf("乙"));
    // The second piece's `end` reaches the close of `<p>` (`</p>` travels with it): non-empty at least, and it must not reach back over the first piece.
    expect(Number(second.span?.end)).toBeGreaterThan(QUIRKS_DOC.indexOf("乙"));
    expect(Number(first.span?.start)).toBeLessThan(QUIRKS_DOC.indexOf("<table"));
    expect(Number(first.span?.end)).toBeLessThanOrEqual(Number(second.span?.start));
  });
  it("should hoist a block that sits inside inline markup, not only a direct child", () => {
    // The other half of the rule from the file header: in `<p>a<span><table>` the block sits behind a layer of inline markup, and parse5 does not close `p` either.
    const parsed = parseHtml(QUIRKS_NESTED_DOC);

    expect(articleChildrenOf(parsed).map((node) => node.kind === "element" && node.tag)).toEqual([
      "p",
      "span",
      "p",
    ]);
    // What moves out is the whole `<span>` (the table still inside it); each of the two `<p>` pieces keeps one sentence.
    const [, span] = articleChildrenOf(parsed);
    const insideSpan = span?.kind === "element" ? span.children : [];
    expect(insideSpan.map((node) => node.kind === "element" && node.tag)).toEqual(["table"]);
    expect(twoPiecesOf(parsed).map((piece) => idOf(piece))).toEqual(["hr-p1", undefined]);
  });
});

describe("closeImplicitParagraphs · root is not a document (public type contract)", () => {
  it("should hand back a non-document root untouched instead of rebuilding it", () => {
    // `ParsedHtml.root` is typed `HtmlNode` (`html/constants.ts:265`), not Document: the type
    // allows a caller to hand in a subtree as root. It must not be wrapped in a document silently
    // nor rebuilt (the `<p>` inside the subtree would be split apart).
    const article = requireElement(bodyOf(parseHtml(QUIRKS_DOC)), "article");
    const parsed: ParsedHtml = { root: article, diagnostics: [] };

    const closed = closeImplicitParagraphs(parsed);

    // Returned as-is: the same `ParsedHtml`, the same subtree (a rebuild would swap in new nodes and wrap a document around them).
    expect(closed).toBe(parsed);
    expect(closed.root).toBe(article);
    expect(closed.root.kind).toBe("element");
  });
});
