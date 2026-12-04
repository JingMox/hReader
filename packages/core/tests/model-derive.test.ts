import { describe, expect, it } from "vitest";

import { HrError, injectNodeIds, parseHtml, toDocumentModel } from "../src/index";
import type { DocumentModel } from "../src/index";
import { toMarkedModel } from "../src/model/derive";
import { catchThrown } from "./html-support";

// The model is a read-only projection of ParsedHtml. This file only hits "the derived shape":
// text ownership, whitespace folding, block/inline boundaries, <br> word boundaries, collapsing,
// throw conditions. Freezing and validation live in their own files.

const modelOf = (html: string): DocumentModel =>
  toDocumentModel(injectNodeIds(parseHtml(html)).parsed);

/** An un-injected input (block elements have no data-hr-id) verifies "a block element without an ID folds into the parent text". */
const rawModelOf = (html: string): DocumentModel => toDocumentModel(parseHtml(html));

const child = (node: DocumentModel, index: number): DocumentModel => {
  const found = node.children[index];
  if (found === undefined) {
    throw new Error(`expected child #${String(index)} under <${node.tag}>`);
  }
  return found;
};

const childrenOf = (node: DocumentModel): readonly DocumentModel[] => [...node.children];

describe("toDocumentModel · text ownership", () => {
  it("should keep each paragraph's own text when inline elements sit inside", () => {
    const root = modelOf("<article><p>a<span>b</span></p><p>c</p></article>");

    expect(root.tag).toBe("article");
    expect(root.text).toBe("");
    expect(root.children.map((node) => node.text)).toEqual(["ab", "c"]);
  });

  it("should keep nested inline text on the enclosing block only", () => {
    const root = modelOf("<article><p>a<em><strong>b</strong></em></p><p>c</p></article>");

    expect(root.children.map((node) => node.tag)).toEqual(["p", "p"]);
    expect(root.children.map((node) => node.text)).toEqual(["ab", "c"]);
    expect(child(root, 0).children).toEqual([]);
  });

  it("should treat <br> as a word boundary instead of gluing words", () => {
    expect(child(modelOf("<article><p>a<br>b</p></article>"), 0).text).toBe("a b");
  });

  it("should collapse consecutive <br> into a single separator", () => {
    expect(child(modelOf("<article><p>a<br><br>b</p></article>"), 0).text).toBe("a b");
  });
});

describe("toDocumentModel · text ownership · continued", () => {
  it("should not derive blocks from inline styling", () => {
    const p = child(modelOf('<article><p>a<span style="display:block">b</span>c</p></article>'), 0);

    expect(p.text).toBe("abc");
    expect(p.children).toEqual([]);
  });

  it("should separate block-subtree text from the sibling text around it", () => {
    const section = child(modelOf("<article><section>lo<p>in</p>hi</section></article>"), 0);

    expect(section.text).toBe("lo hi");
    expect(section.children.map((node) => node.text)).toEqual(["in"]);
  });

  it("should fold block descendants without ids into the parent text", () => {
    const root = rawModelOf('<article data-hr-id="doc"><section>x<p>y</p></section></article>');

    expect(root.text).toBe("x y");
    expect(root.children).toEqual([]);
  });

  // Registered known defect (P2, fix deferred): inline text right after a folded block
  // subtree sticks to the preceding paragraph. The spec treats a block boundary as a word
  // boundary (like <br>), so "x<section>y</section>z" should read "x y z"; the
  // implementation only inserts a space when *entering* a block (derive.ts:separateBlock),
  // not when leaving one, and produces "x yz". After id injection every block element has
  // an id, so the folded path is only reachable on un-injected input — hence P2. When the
  // fix lands this case turns red; flip it to a plain it then.
  // KD-02
  it.fails("should separate text that follows a folded block subtree", () => {
    const root = rawModelOf('<article data-hr-id="doc"><section>x<p>y</p>z</section></article>');

    expect(root.text).toBe("x y z");
  });

  it("should order children by document order", () => {
    const root = modelOf("<article><p>a</p><ul><li>i</li></ul><p>b</p></article>");

    expect(root.children.map((node) => node.tag)).toEqual(["p", "ul", "p"]);
    expect(child(root, 1).children.map((node) => node.tag)).toEqual(["li"]);
  });
});

describe("toDocumentModel · whitespace folding", () => {
  it("should collapse newlines, tabs and runs of spaces", () => {
    expect(child(modelOf("<article><p>a\n\t   b</p></article>"), 0).text).toBe("a b");
  });

  it("should trim leading and trailing whitespace", () => {
    expect(child(modelOf("<article><p>  a  </p></article>"), 0).text).toBe("a");
  });

  it("should collapse NBSP and the ideographic space through the shared parser normaliser", () => {
    // The contract reuses the existing `src/html/text.ts` normalization (`\s+`), and `\s`
    // covers U+00A0/U+3000, so these space-looking characters collapse to a single space
    // too — a spec-level choice, not a call made in this case.
    expect(child(modelOf("<article><p>a\u00a0\u3000 b</p></article>"), 0).text).toBe("a b");
  });

  it("should keep the zero width space because \\s does not match it", () => {
    expect(child(modelOf("<article><p>a\u200bb</p></article>"), 0).text).toBe("a\u200bb");
  });

  it("should keep text that only contains spaces empty", () => {
    expect(child(modelOf("<article><p>   </p></article>"), 0).text).toBe("");
  });
});

describe("toDocumentModel · decoding and attributes", () => {
  it("should keep decoded characters and no markup residue", () => {
    const text = child(modelOf("<article><p>&amp;&lt;&gt;&quot;</p></article>"), 0).text;

    // The decoded `<`/`&` are body text; the "markup" left behind refers to entity sources like `&amp;`/`&lt;`.
    expect(text).toBe('&<>"');
    expect(text.includes("&amp;")).toBe(false);
    expect(text.includes("&lt;")).toBe(false);
  });

  it("should take a whitelisted component value and drop unknown ones", () => {
    const root = modelOf(
      '<article><div data-hr-component="kpi-bento">k</div><div data-hr-component="nope">n</div></article>',
    );

    // Both divs carry the component attribute → both count as block-level and both get injected; the one outside the whitelist just carries no component field.
    expect(root.children.map((node) => node.tag)).toEqual(["div", "div"]);
    expect(root.children.map((node) => node.component)).toEqual(["kpi-bento", undefined]);
  });

  it("should expose only the contract keys", () => {
    const model = modelOf("<article><p>a</p></article>");

    expect(Object.keys(model).sort()).toEqual(["children", "id", "tag", "text"]);
    expect(Object.keys(child(model, 0)).sort()).toEqual(["children", "id", "tag", "text"]);
  });

  it("should lowercase the tag", () => {
    const root = modelOf("<ARTICLE><P>a</P></ARTICLE>");

    expect(root.tag).toBe("article");
    expect(child(root, 0).tag).toBe("p");
  });
});

describe("toDocumentModel · unrecoverable problems throw invalid_document", () => {
  it("should throw when the document has no article", () => {
    const thrown = catchThrown(() => rawModelOf("<div>a</div>"));

    expect(thrown).toBeInstanceOf(HrError);
    expect(thrown instanceof HrError ? thrown.code : undefined).toBe("invalid_document");
  });

  it("should throw when the article was never injected with an id", () => {
    const thrown = catchThrown(() => rawModelOf("<article><p>a</p></article>"));

    expect(thrown instanceof HrError ? thrown.message : "").toContain("data-hr-id");
  });

  it("should throw when a second top-level article makes the root ambiguous", () => {
    const injected = injectNodeIds(parseHtml("<article>a</article><article>b</article>"));
    const thrown = catchThrown(() => toDocumentModel(injected.parsed));

    expect(thrown instanceof HrError ? thrown.message : "").toContain("多个");
  });

  it("should throw for a nested article as well, since the root must be unique", () => {
    const injected = injectNodeIds(parseHtml("<article><article><p>a</p></article></article>"));

    expect(() => toDocumentModel(injected.parsed)).toThrow(HrError);
  });

  it("should use the article's existing data-hr-id as the root id", () => {
    const root = rawModelOf('<article data-hr-id="root-article"><p>a</p></article>');

    expect(root.id).toBe("root-article");
    expect(childrenOf(root).map((node) => node.tag)).toEqual([]);
  });
});

describe("toMarkedModel · boundary marks (D97)", () => {
  it("should mark the space a <br> inserts as a boundary position", () => {
    const { model, boundaryMarks } = toMarkedModel(
      parseHtml('<article data-hr-id="hr-a"><p data-hr-id="hr-b">a<br>b</p></article>'),
    );
    const p = child(model, 0);

    expect(p.text).toBe("a b");
    expect(boundaryMarks.get(p)).toEqual([1]);
  });

  it("should mark each folded block's enter boundary and drop the trimmed edge ones", () => {
    // Unidentified <p>s fold into the identified blockquote: leading separator
    // is trimmed away (no mark), the interior one marks the space it became.
    const { model, boundaryMarks } = toMarkedModel(
      parseHtml(
        '<article data-hr-id="hr-a"><blockquote data-hr-id="hr-b"><p>x</p><p>y</p></blockquote></article>',
      ),
    );
    const block = child(model, 0);

    expect(block.text).toBe("x y");
    expect(boundaryMarks.get(block)).toEqual([1]);
  });

  it("should mark a boundary even when it merges into a real whitespace run", () => {
    const { model, boundaryMarks } = toMarkedModel(
      parseHtml('<article data-hr-id="hr-a"><p data-hr-id="hr-b">a <br>b</p></article>'),
    );
    const p = child(model, 0);

    expect(p.text).toBe("a b");
    expect(boundaryMarks.get(p)).toEqual([1]);
  });

  it("should report one mark per run — repeated <br> collapse into the same position", () => {
    const { model, boundaryMarks } = toMarkedModel(
      parseHtml('<article data-hr-id="hr-a"><p data-hr-id="hr-b">a<br><br>b</p></article>'),
    );
    const p = child(model, 0);

    expect(p.text).toBe("a b");
    expect(boundaryMarks.get(p)).toEqual([1]);
  });

  it("should not mark plain whitespace — real spaces are not boundaries", () => {
    const { model, boundaryMarks } = toMarkedModel(
      parseHtml('<article data-hr-id="hr-a"><p data-hr-id="hr-b">a  b</p></article>'),
    );
    const p = child(model, 0);

    expect(p.text).toBe("a b");
    expect(boundaryMarks.get(p)).toEqual([]);
  });

  it("should drop a boundary that the trim swallows at the text's edge", () => {
    const { model, boundaryMarks } = toMarkedModel(
      parseHtml('<article data-hr-id="hr-a"><p data-hr-id="hr-b"><br>a</p></article>'),
    );
    const p = child(model, 0);

    expect(p.text).toBe("a");
    expect(boundaryMarks.get(p)).toEqual([]);
  });

  it("should drop a boundary the trailing trim swallows", () => {
    const { model, boundaryMarks } = toMarkedModel(
      parseHtml('<article data-hr-id="hr-a"><p data-hr-id="hr-b">a<br></p></article>'),
    );
    const p = child(model, 0);

    expect(p.text).toBe("a");
    expect(boundaryMarks.get(p)).toEqual([]);
  });

  it("should mark each separate boundary run at its own position", () => {
    const { model, boundaryMarks } = toMarkedModel(
      parseHtml('<article data-hr-id="hr-a"><p data-hr-id="hr-b">a<br>b<br>c</p></article>'),
    );
    const p = child(model, 0);

    expect(p.text).toBe("a b c");
    expect(boundaryMarks.get(p)).toEqual([1, 3]);
  });

  it("should key marks by node so identified nested blocks keep their own", () => {
    const { model, boundaryMarks } = toMarkedModel(
      parseHtml(
        '<article data-hr-id="hr-a"><p data-hr-id="hr-b">x<br>y</p><p data-hr-id="hr-c">z</p></article>',
      ),
    );
    const b = child(model, 0);
    const c = child(model, 1);

    expect(boundaryMarks.get(b)).toEqual([1]);
    expect(boundaryMarks.get(c)).toEqual([]);
    // The parent's own text carries the children's enter boundaries.
    expect(model.text).toBe("");
    expect(boundaryMarks.get(model)).toEqual([]);
  });
});
