import { describe, expect, it } from "vitest";

import { parseHtml, serializeHtml } from "../src/index";

/** The required invariant: the tree must equal the first parse, deeply, on tag/attrs/children. */
const roundTripRoot = (html: string): unknown => parseHtml(serializeHtml(parseHtml(html))).root;

const expectStable = (html: string): void => {
  const first = parseHtml(html);
  const reprinted = serializeHtml(first);
  const second = parseHtml(reprinted);

  expect(second.root).toEqual(first.root);
  expect(serializeHtml(second)).toBe(reprinted);
};

// The 12 nastiest samples in my view: each steps on a corner where an HTML parser "eats or
// rewrites something".
const NASTY = {
  duplicateAndCase: '<article><div z="1" A="2" z="3" Data-X="y"><p>x</p></div></article>',
  voidsAndSelfClosing: '<article><p>a<br/>b<img src="x"/><hr/><input disabled></p></article>',
  rawText:
    '<article><script>if (a<b && c>d) { x="&amp;"; }</script><style>a>b{content:"&"}</style></article>',
  preWhitespace: "<article><pre>\n  a\n    b\n</pre></article>",
  entities: "<article><p>&amp; &lt; &gt; &quot; &apos; &nbsp; &#65; &#x42;</p></article>",
  doctypeIds:
    '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd"><article><!--c-->x</article>',
  template: "<article><template><p>t</p></template></article>",
  brokenNesting: "<article><p>a<p>b</div></article>",
  impliedTableCells: "<article><table><tr><td>a<td>b</table></article>",
  uppercaseUnicode: "<ARTICLE><SECTION><P>Ünïcode 😀 & <b>bold</b></SECTION></ARTICLE>",
  foreignContent: '<article><svg viewBox="0 0 1 1"><path d="M0 0"/></svg></article>',
  metaWithScriptClose: '<article><p>x</p></article><script id="hr-meta">{"x":"</script>"}</script>',
  textareaRaw: "<article><textarea></div>&amp;</textarea></article>",
  // A real document (real document skeleton + real meta JSON): the round trip must be verbatim stable.
  realDocument: [
    "<!DOCTYPE html>",
    '<html lang="zh-CN"><head><meta charset="utf-8"><title>hReader</title></head><body><article>',
    '<section data-hr-id="sec-problem" data-hr-component="callout-warning"><h2 data-hr-id="h2-problem">为什么直觉上的主从复制一定会丢数据？</h2><p data-hr-id="p-problem-1">假设网络发生分区……</p></section>',
    '<section data-hr-id="sec-comparison" data-hr-component="kpi-bento"><h2>指标</h2><table><tr><td>a<td>b</table></section>',
    "</article>",
    '<script id="hr-meta" type="application/json">{"version":"1.0","annotations":[{"id":"ann-01","targetId":"p-problem-1","selectedText":"网络发生分区","comment":"用银行转账举例","status":"pending_ai"}]}</script>',
    "</body></html>",
  ].join(""),
} as const;

describe("round-trip invariant parse(serialize(parse(x)))", () => {
  for (const [name, html] of Object.entries(NASTY)) {
    it(`should keep the tree stable for ${name}`, () => {
      expectStable(html);
      expect(roundTripRoot(html)).toEqual(parseHtml(html).root);
    });
  }
});

describe("round-trip · serialization does not beautify the document", () => {
  it("should not add whitespace or reindent a compact document", () => {
    const html =
      "<!DOCTYPE html><html><head><title>t</title></head><body><article><h1>a</h1><p>b</p></article></body></html>";

    expect(serializeHtml(parseHtml(html))).toBe(html);
  });

  it("should survive three consecutive round trips without drift", () => {
    let html: string = NASTY.entities;
    let printed = serializeHtml(parseHtml(html));

    for (let index = 0; index < 3; index += 1) {
      const parsed = parseHtml(html);
      const next = serializeHtml(parsed);
      expect(next).toBe(printed);
      html = next;
      printed = next;
    }
  });
});
