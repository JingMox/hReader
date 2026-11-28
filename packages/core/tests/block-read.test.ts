// This layer covers `ops/block-address`'s `readBlock`: byte-exact outerHTML reads on
// ANY html (managed / normalizable / foreign — no class preflight), the byte budget
// (`truncated` + `truncated_output`), the annotation surface node-id reads share,
// and the bounded error wording for hostile addresses.

import { describe, expect, it } from "vitest";

import { HrError } from "../src/hr-error";
import { listBlocks, readBlock } from "../src/ops/block-address";
import { ADDRESS_LIMIT } from "../src/ops/block-address/constants";
import { MAX_BYTES_LIMIT } from "../src/ops/read-node/constants";
import { codeOf } from "./io/harness";

const DOC = [
  "<!DOCTYPE html><html><body><article>",
  "<h1>Title</h1>",
  "<p>one</p>",
  "<div><p>two</p></div>",
  "</article></body></html>",
].join("");

const addressAt = (html: string, index: number): string => {
  const block = listBlocks(html)[index];
  if (block === undefined) throw new Error(`no block at ${String(index)}`);
  return block.address;
};

const errorOf = (run: () => unknown): HrError => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof HrError) return error;
    throw error;
  }
  throw new Error("expected readBlock to throw");
};

describe("readBlock · byte-exact outerHTML reads", () => {
  it("should return the block's source bytes verbatim on a foreign document", () => {
    const html = "<body><p>alpha</p><section>beta</section></body>";
    const result = readBlock(html, addressAt(html, 1));

    expect(result.html).toBe("<section>beta</section>");
    expect(result.address).toBe(addressAt(html, 1));
    expect(result.truncated).toBe(false);
    expect(result.diagnostics).toEqual([]);
    expect(result.annotations).toEqual([]);
  });

  it("should work on a managed document and echo the canonical address", () => {
    const html =
      '<article data-hr-id="root"><h1 data-hr-id="h1">t</h1><p data-hr-id="p-1">正文</p></article>';
    const result = readBlock(html, addressAt(html, 1));

    expect(result.html).toBe('<p data-hr-id="p-1">正文</p>');
    expect(result.address).toMatch(/^css:body > article > p@[0-9a-f]{8}$/u);
  });

  it("should resolve a fingerprint-relocated address and answer the canonical form", () => {
    const html = "<body><p>a</p><div><p>b</p></div></body>";
    const stale = `css:body > section > p@${addressAt(html, 0).slice(-8)}`;
    const result = readBlock(html, stale);

    expect(result.html).toBe("<p>a</p>");
    expect(result.address).toBe(addressAt(html, 0));
    expect(result.address).not.toBe(stale);
  });

  it("should attach the block's own annotations from hr-meta", () => {
    const html = [
      '<article data-hr-id="doc">',
      '<script id="hr-meta" type="application/json">{"version":"1.0","annotations":[{"id":"ann-1","targetId":"p-1","comment":"fix"}]}</script>',
      '<p data-hr-id="p-1">正文</p><p data-hr-id="p-2">别段</p>',
      "</article>",
    ].join("");
    const result = readBlock(html, addressAt(html, 0));

    expect(result.annotations).toEqual([{ id: "ann-1", targetId: "p-1", comment: "fix" }]);
  });

  it("should report meta-field diagnostics the same way a node read does", () => {
    const html = [
      '<article data-hr-id="doc">',
      '<script id="hr-meta" type="application/json">{"version":"1.0","typo_field":1}</script>',
      '<p data-hr-id="p-1">正文</p>',
      "</article>",
    ].join("");
    const result = readBlock(html, addressAt(html, 0));

    expect(result.diagnostics.map((one) => one.code)).toEqual(["invalid_meta"]);
  });
});

describe("readBlock · byte budget", () => {
  it("should cut at a code-point boundary and flag truncation", () => {
    const html = `<body><p>${"汉".repeat(40)}</p></body>`;
    // Each CJK char is 3 UTF-8 bytes: outer is `<p>` + 120 bytes of text + `</p>`.
    const outerBytes = new TextEncoder().encode(`<p>${"汉".repeat(40)}</p>`).length;
    const result = readBlock(html, addressAt(html, 0), 30);

    expect(result.truncated).toBe(true);
    expect(new TextEncoder().encode(result.html).length).toBeLessThanOrEqual(30);
    expect(result.html.endsWith("�")).toBe(false);
    const diagnostic = result.diagnostics.find((one) => one.code === "truncated_output");
    expect(diagnostic?.message).toBe(`（已截断：块原 ${String(outerBytes)} 字节 / 上限 30 字节）`);
  });

  it("should never split a surrogate pair at the byte edge", () => {
    const html = `<body><p>ab🚀cd</p></body>`;
    // `<p>ab🚀` is a 4-byte emoji: a cap landing mid-emoji must drop the whole char.
    const result = readBlock(html, addressAt(html, 0), `<p>ab`.length + 1);

    expect(result.truncated).toBe(true);
    expect(result.html).toBe("<p>ab");
  });

  it("should report the whole block when the budget fits exactly", () => {
    const html = "<body><p>x</p></body>";
    const exact = new TextEncoder().encode("<p>x</p>").length;
    const result = readBlock(html, addressAt(html, 0), exact);

    expect(result.truncated).toBe(false);
    expect(result.html).toBe("<p>x</p>");
  });

  it("should flag truncation when the budget is one byte under an exact fit", () => {
    const html = "<body><p>x</p></body>";
    const exact = new TextEncoder().encode("<p>x</p>").length;
    const result = readBlock(html, addressAt(html, 0), exact - 1);

    expect(result.truncated).toBe(true);
    expect(new TextEncoder().encode(result.html).length).toBeLessThanOrEqual(exact - 1);
    expect(result.diagnostics.some((one) => one.code === "truncated_output")).toBe(true);
  });

  it.each([0, -1, Number.MAX_SAFE_INTEGER, 1.5, MAX_BYTES_LIMIT + 1])(
    "should reject maxBytes %j as invalid_max_bytes",
    (maxBytes) => {
      expect(codeOf(() => readBlock(DOC, addressAt(DOC, 0), maxBytes))).toBe("invalid_max_bytes");
    },
  );

  it("should accept maxBytes at exactly MAX_BYTES_LIMIT", () => {
    // `assertMaxBytes` is `<=`, not `<`: the limit itself is a legal budget.
    const result = readBlock(DOC, addressAt(DOC, 0), MAX_BYTES_LIMIT);
    expect(result.truncated).toBe(false);
  });
});

describe("readBlock · hostile addresses", () => {
  it.each([
    "css:",
    "css:body > p:nth-of-type(0)@zzzz",
    "css:body > p@ABCDEF12",
    "css:body > p@abcdef123",
    `css:body > p@abcde\nf12`,
    `css:body > p@abc\r\nf12`,
    "css:__proto__@abcdef12",
    "css:body > p </script>@abcdef12",
    "css:body > p@abc\u0000ef12",
  ])("should reject %j with invalid_selector carrying reason syntax", (address) => {
    const error = errorOf(() => readBlock(DOC, address));

    expect(error.code).toBe("invalid_selector");
    expect(error.data).toEqual({ reason: "syntax" });
    expect(error.message.length).toBeLessThan(2 * ADDRESS_LIMIT);
  });

  it("should reject an over-limit address without echoing it", () => {
    const address = `css:body > p@${"a".repeat(10_000)}`;
    const error = errorOf(() => readBlock(DOC, address));

    expect(error.code).toBe("invalid_selector");
    expect(error.message).toContain("块地址过长");
    expect(error.message.length).toBeLessThan(200);
  });

  it("should answer target_moved for a syntactically valid but stale address", () => {
    const html = "<body><p>one</p></body>";
    const moved = `css:body > p@${"0".repeat(8)}`;

    expect(codeOf(() => readBlock(html, moved))).toBe("target_moved");
  });

  it("should answer target_moved when the path hits a block whose fingerprint changed", () => {
    const before = "<body><p>one</p></body>";
    const after = "<body><p>one edited</p></body>";
    expect(codeOf(() => readBlock(after, addressAt(before, 0)))).toBe("target_moved");
  });
});
