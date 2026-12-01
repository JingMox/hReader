// Empty paragraphs produced by implied closes still get an id; an existing `data-hr-id` stays
// untouched.
// In a quirks document `<p data-hr-id="p-1"><table>…</table></p>` the **first piece has no inline
// content**. Dropping the whole paragraph would leave the `data-hr-id` the author wrote on `<p>`
// with no carrier, silently gone (`hr read #p-1` would be a straight `node_not_found`), so the
// first piece is completed into an empty `<p>` with a zero-length span that keeps the original
// attrs; **other** empty pieces have no id of their own and are still dropped.
//
// This layer owns: the parsed tree (which `<p>` the id stays on, what the zero-length span looks
// like, that a second close changes nothing), the bytes on disk, `read` addressability, `outline`
// not listing textless blocks, and "the second id-less empty piece still disappears".
// The CLI delete semantics after landing on disk live in `packages/cli/tests/implicit-end-tags.test.ts`.

import { describe, expect, it } from "vitest";

import {
  applyPatch,
  buildOutline,
  HrError,
  injectNodeIds,
  parseHtml,
  readNode,
  serializeHtml,
} from "../src/index";
import { closeImplicitParagraphs } from "../src/html/implicit-close";
import type { HtmlElementNode, HtmlNode, ParsedHtml } from "../src/index";
import { attributeValue, childrenOf, collectElements, requireElement } from "./html-support";

const HR_ID = "data-hr-id";
const DOC_WITH_IDS = [
  "<html><head><title>t</title></head><body>",
  '<article data-hr-id="hr-a"><p data-hr-id="p-1">',
  '<table data-hr-id="hr-t"><tr><td data-hr-id="hr-c">1</td></tr></table>',
  '</p><p data-hr-id="p-2">乙</p></article>',
  "</body></html>",
].join("");

/** The criterion looks at "does the `<p>` contain a block-level element", not "is a direct child block-level": a block behind a layer of `<b>` must still be recognized. */
const DOC_WITH_DEEP_BLOCK = [
  "<html><head><title>t</title></head><body>",
  '<article data-hr-id="hr-a"><p data-hr-id="p-1">甲<span data-hr-id="hr-s"><b>',
  "<table><tr><td>1</td></tr></table>",
  "</b></span></p></article></body></html>",
].join("");

/** The counterexample: a `<span>` inside `<p>` only holds inline content — it is not a block, so the inline paragraph stays as usual. */
const DOC_WITH_INLINE_SPAN = [
  "<html><head><title>t</title></head><body>",
  '<article data-hr-id="hr-a"><p data-hr-id="p-1">甲<span data-hr-id="hr-s">乙</span>',
  '<table data-hr-id="hr-t"><tr><td>1</td></tr></table></p></article></body></html>',
].join("");

/** Carries a heading so `outline` has something to list (it only lists headings and sections). */
const DOC_WITH_HEADING = [
  "<html><head><title>t</title></head><body>",
  '<article data-hr-id="hr-a"><h2 data-hr-id="p-h">标题</h2><p data-hr-id="p-1">',
  '<table data-hr-id="hr-t"><tr><td data-hr-id="hr-c">1</td></tr></table>',
  "</p></article></body></html>",
].join("");

/** The **second** empty piece in the same document, and it has no id: it must still disappear (the fix must not become "keep every empty piece"). */
const DOC_WITH_ID_LESS_EMPTY = [
  "<html><head><title>t</title></head><body>",
  "<article>",
  '<p data-hr-id="p-1"><table data-hr-id="hr-t"><tr><td data-hr-id="hr-c">1</td></tr></table></p>',
  '<p><table data-hr-id="hr-u"><tr><td data-hr-id="hr-d">2</td></tr></table></p>',
  "</article></body></html>",
].join("");

const quirks = (html: string): ParsedHtml => parseHtml(html);

const injectedHtml = (html: string): string => serializeHtml(injectNodeIds(quirks(html)).parsed);

const articleChildrenOf = (parsed: ParsedHtml): readonly HtmlNode[] =>
  childrenOf(
    requireElement(requireElement(requireElement(parsed.root, "html"), "body"), "article"),
  );

const paragraphsOf = (parsed: ParsedHtml): readonly HtmlElementNode[] =>
  articleChildrenOf(parsed).filter(
    (node): node is HtmlElementNode => node.kind === "element" && node.tag === "p",
  );

const tagsOf = (parsed: ParsedHtml): readonly string[] =>
  articleChildrenOf(parsed).map((node) => (node.kind === "element" ? node.tag : node.kind));

/** Every `data-hr-id` in the document (in document order). */
const idsOf = (parsed: ParsedHtml): readonly string[] =>
  collectElements(parsed.root)
    .map((element) => attributeValue(element, HR_ID))
    .filter((id): id is string => id !== undefined);

/** `injectNodeIds` merges new diagnostics into `parsed.diagnostics` (there is no separate diagnostics field). */
const codesOf = (parsed: ParsedHtml): readonly string[] =>
  injectNodeIds(parsed).parsed.diagnostics.map((diagnostic) => diagnostic.code);

describe("implicitClose · id ownership of the empty first piece", () => {
  it("should keep the author id on an empty first piece instead of dropping the paragraph", () => {
    const parsed = quirks(DOC_WITH_IDS);

    // The table moves out as a sibling; the empty first piece is still **a** `<p>` and the id stays on it unchanged.
    expect(tagsOf(parsed)).toEqual(["p", "table", "p"]);
    const [first, second] = paragraphsOf(parsed);
    expect(first === undefined ? undefined : attributeValue(first, HR_ID)).toBe("p-1");
    expect(second === undefined ? undefined : attributeValue(second, HR_ID)).toBe("p-2");
    expect(first === undefined ? undefined : childrenOf(first)).toEqual([]);
  });

  it("should give the empty first piece a zero-length span, which is all the source text it owns", () => {
    const parsed = parseHtml(DOC_WITH_IDS, { locations: true });
    const article = requireElement(parsed.root, "article");
    const first = requireElement(article, "p");
    const table = requireElement(article, "table");

    // Between this `</p>` and the `<table>` no source bytes belong to it: the span degenerates to "a point where the table starts".
    expect(first.span).toEqual({
      start: table.span?.start,
      end: table.span?.start,
      innerStart: table.span?.start,
      innerEnd: table.span?.start,
    });
  });
});

describe("implicitClose · empty-piece filtering and idempotence", () => {
  it("should drop an id-less empty piece so the fix does not keep every empty paragraph", () => {
    const parsed = quirks(DOC_WITH_ID_LESS_EMPTY);

    // The second `<p>` has no id and the first piece is empty too: there are no attrs to keep, and no extra id-less empty block may appear out of thin air.
    expect(tagsOf(parsed)).toEqual(["p", "table", "table"]);
    expect(paragraphsOf(parsed)).toHaveLength(1);
    expect(idsOf(parsed)).toEqual(["p-1", "hr-t", "hr-c", "hr-u", "hr-d"]);
  });

  it("should stay idempotent: closing an already split tree changes nothing", () => {
    const once = closeImplicitParagraphs(quirks(DOC_WITH_IDS));
    const twice = closeImplicitParagraphs(once);
    expect(serializeHtml(twice)).toBe(serializeHtml(once));
  });
});

describe("implicitClose · depth of the block-level criterion", () => {
  it("should find a block nested below an inline wrapper and move the wrapper out", () => {
    const parsed = quirks(DOC_WITH_DEEP_BLOCK);

    // The direct child is `<span><b><table>`: the whole `<span>` layer, block included, moves out as a sibling; `<p>` keeps only inline content.
    expect(tagsOf(parsed)).toEqual(["p", "span"]);
    const [first] = paragraphsOf(parsed);
    expect(first === undefined ? undefined : attributeValue(first, HR_ID)).toBe("p-1");
  });

  it("should keep an inline-only wrapper inside and split only at the real block", () => {
    const parsed = quirks(DOC_WITH_INLINE_SPAN);

    expect(tagsOf(parsed)).toEqual(["p", "table"]);
    const [first] = paragraphsOf(parsed);
    expect(first === undefined ? undefined : attributeValue(first, HR_ID)).toBe("p-1");
  });
});

describe("on disk · id of the empty first piece", () => {
  it("should write the id back on a paragraph and never report id_reassigned", () => {
    const html = injectedHtml(DOC_WITH_IDS);

    expect(html).toMatch(/<p data-hr-id="p-1"><\/p><table\b/u);
    // The id is still on some `<p>`: the author's marker was not moved onto another element "to make up the number".
    expect([...html.matchAll(/<p\b[^>]*>/gu)].map(([tag]) => tag)).toEqual([
      '<p data-hr-id="p-1">',
      '<p data-hr-id="p-2">',
    ]);
    expect(codesOf(quirks(DOC_WITH_IDS))).not.toContain("id_reassigned");
  });

  it("should be addressable after landing on disk", () => {
    const parsed = parseHtml(injectedHtml(DOC_WITH_IDS));
    const result = readNode(parsed, "#p-1");

    expect(result.html).toBe('<p data-hr-id="p-1"></p>');
    expect(result.diagnostics).toEqual([]);
  });

  it("should not list the empty block in the outline", () => {
    const parsed = parseHtml(injectedHtml(DOC_WITH_HEADING));
    const outlined = collectOutlinedIds(buildOutline(parsed).nodes);

    // The other half of the rule: getting an id ≠ showing up in the outline; textless blocks are not listed.
    expect(outlined).toEqual(["p-h"]);
  });
});

interface OutlinedNode {
  readonly id: string;
  readonly children: readonly OutlinedNode[];
}

const collectOutlinedIds = (nodes: readonly OutlinedNode[]): readonly string[] =>
  nodes.flatMap((node) => [node.id, ...collectOutlinedIds(node.children)]);

describe("applyPatch · the zero-span empty first piece before normalize", () => {
  it("should reject delete on a zero-span empty paragraph with needs_normalize", () => {
    expect(() => applyPatch(DOC_WITH_IDS, { targetId: "p-1", action: "delete" })).toThrowError(
      HrError,
    );
    expect(() => applyPatch(DOC_WITH_IDS, { targetId: "p-1", action: "delete" })).toThrow(
      /hr normalize --write/u,
    );
  });

  it("should reject replace on a zero-span empty paragraph with needs_normalize", () => {
    expect(() =>
      applyPatch(DOC_WITH_IDS, { targetId: "p-1", action: "replace", html: "<p>新</p>" }),
    ).toThrow(/needs_normalize|hr normalize --write/u);
  });

  it("should allow insert_before on a zero-span empty paragraph", () => {
    const outcome = applyPatch(DOC_WITH_IDS, {
      targetId: "p-1",
      action: "insert_before",
      html: "<p>前</p>",
    });
    expect(outcome.changed).toBe(true);
    expect(outcome.html).toContain(">前</p>");
  });
});
