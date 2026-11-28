// This layer covers `outlineBlocksOf` — the additive outline part for non-managed
// documents: the managed freeze (`{}`), the script-rendered `blocksHint` rule, the
// 2000-entry cap with `blocksTruncated`, and the blocks' `{address, tag, textPreview}`
// shape in document order.

import { describe, expect, it } from "vitest";

import { parseHtml } from "../src/html/parse";
import { outlineBlocksOf } from "../src/ops/block-address";
import { BLOCKS_OUTLINE_LIMIT } from "../src/ops/block-address/outline";
import { listBlocks } from "../src/ops/block-address";

const partOf = (html: string) => outlineBlocksOf(parseHtml(html), html);

describe("outlineBlocksOf · document classes", () => {
  it("should give no keys for a managed document — the frozen contract stays byte-identical", () => {
    const html =
      '<article data-hr-id="root"><p data-hr-id="p">正文</p><script>let x=1;</script></article>';
    expect(partOf(html)).toEqual({});
  });

  it("should list blocks for a foreign document in document order", () => {
    const html = "<body><p>alpha</p><div><span><p>beta</p></span></div></body>";
    const part = partOf(html);

    expect(part.blocksTruncated).toBeUndefined();
    expect(part.blocksHint).toBeUndefined();
    expect(part.blocks).toEqual(
      listBlocks(html).map(({ address, tag, textPreview }) => ({
        address,
        tag,
        textPreview,
      })),
    );
    expect(part.blocks?.map((block) => block.tag)).toEqual(["p", "p"]);
  });

  it("should list blocks for a normalizable document (article without a valid id)", () => {
    const html = "<article><p>尚未带 id</p></article>";
    const part = partOf(html);

    expect(part.blocks?.length).toBe(1);
    expect(part.blocks?.[0]?.textPreview).toBe("尚未带 id");
  });

  it("should give an empty blocks list on a foreign document with no leaf blocks", () => {
    expect(partOf("<body><span>inline only</span></body>").blocks).toEqual([]);
  });
});

describe("outlineBlocksOf · script-rendered rule", () => {
  const HINT = "这个页面的正文由脚本生成，块地址无法指向它；请修改生成它的源文件";

  it("should give blocksHint instead of blocks on a script-rendered page", () => {
    const html =
      '<body><div id="app"></div><script>document.getElementById("app").textContent="x"</script></body>';
    const part = partOf(html);

    expect(part.blocks).toBeUndefined();
    expect(part.blocksHint).toBe(HINT);
  });

  it("should still list blocks when scripts exist but body text reaches 200 code points", () => {
    const html = `<body><p>${"字".repeat(200)}</p><script>let x=1;</script></body>`;
    const part = partOf(html);

    expect(part.blocksHint).toBeUndefined();
    expect(part.blocks?.length).toBe(1);
  });

  it("should count code points, not UTF-16 units: 199 points including an emoji still hints", () => {
    // "🚀" is one code point but two UTF-16 units — a UTF-16 count would read 200+ here.
    const html = `<body><p>${"a".repeat(198)}🚀</p><script>x()</script></body>`;
    expect(partOf(html).blocksHint).toBe(HINT);
  });

  it("should still list blocks at exactly 200 code points including an emoji", () => {
    const html = `<body><p>${"a".repeat(199)}🚀</p><script>x()</script></body>`;
    const part = partOf(html);

    expect(part.blocksHint).toBeUndefined();
    expect(part.blocks?.length).toBe(1);
  });

  it("should list blocks on a page with little text and no scripts", () => {
    const html = "<body><p>短</p></body>";
    expect(partOf(html).blocks?.length).toBe(1);
  });

  it("should not count script bytes as body text", () => {
    const html = `<body><script>${"x".repeat(500)}</script></body>`;
    expect(partOf(html).blocksHint).toBe(HINT);
  });

  it("should treat leading/trailing whitespace as no content", () => {
    const html = `<body><p>   </p><script>x()</script></body>`;
    expect(partOf(html).blocksHint).toBe(HINT);
  });

  it("should trim before the 200-code-point threshold: 199 chars plus padding still hints", () => {
    // Untrimmed the body text reads 203 chars — over the threshold — so this only
    // stays a hint because `scriptRenderedOf` measures `.trim()`med text.
    const html = `<body>  <p>${"字".repeat(199)}</p>  <script>x()</script></body>`;
    expect(partOf(html).blocksHint).toBe(HINT);
  });

  it("should list blocks at exactly 200 trimmed code points with padding around them", () => {
    const html = `<body>  <p>${"字".repeat(200)}</p>  <script>x()</script></body>`;
    const part = partOf(html);

    expect(part.blocksHint).toBeUndefined();
    expect(part.blocks?.length).toBe(1);
  });
});

describe("outlineBlocksOf · 2000-entry cap", () => {
  const blocksDoc = (count: number): string =>
    `<body>${Array.from({ length: count }, (_, index) => `<p>b${String(index)}</p>`).join("")}</body>`;

  it("should cap at 2000 entries and flag truncation past it", () => {
    const part = partOf(blocksDoc(BLOCKS_OUTLINE_LIMIT + 1));

    expect(part.blocks?.length).toBe(BLOCKS_OUTLINE_LIMIT);
    expect(part.blocksTruncated).toBe(true);
    // The first blocks must stay at the document-order head — truncation only drops the tail.
    expect(part.blocks?.[0]?.textPreview).toBe("b0");
    expect(part.blocks?.at(-1)?.textPreview).toBe(`b${String(BLOCKS_OUTLINE_LIMIT - 1)}`);
  });

  it("should not flag truncation at exactly the cap", () => {
    const part = partOf(blocksDoc(BLOCKS_OUTLINE_LIMIT));

    expect(part.blocks?.length).toBe(BLOCKS_OUTLINE_LIMIT);
    expect(part.blocksTruncated).toBeUndefined();
  });
});
