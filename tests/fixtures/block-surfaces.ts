// Shared fixture table for the block-address surface tests: five managed documents
// covering the outline/read/patch surface breadth, plus the ids and fragment the
// differential replay calls use. Every document is fully managed on purpose — every
// ADDRESSABLE element carries a valid `data-hr-id`, so `hr outline`/`hr read`/`hr patch`
// succeed on origin/main and the recorded outputs pin the frozen contract.

export interface SurfaceDoc {
  readonly name: string;
  readonly html: string;
  /** The `nodeId` the differential replay reads by. */
  readonly readId: string;
  /** The `nodeId` the differential replay patches (`replace` with `patchHtml`). */
  readonly patchId: string;
  readonly patchHtml: string;
}

/** One `hr-meta`-carrying document with a pending annotation: exercises `pendingAnnotations` and `annotations`. */
const ANNOTATED = `<!doctype html>
<html lang="zh">
<head><meta charset="utf-8"><title>草案</title></head>
<body>
<article data-hr-id="post">
<script id="hr-meta" type="application/json">{"version":"1.0","style":{"visual":"atelier-editorial","tone":"feynman-tech"},"annotations":[{"id":"ann-01","nodeId":"p-1","targetId":"p-1","anchor":{"exact":"旧结论"},"comment":"换成新数据","status":"pending_ai","createdAt":"2026-11-12T14:30:00Z"}]}</script>
<h1 data-hr-id="h1">标题</h1>
<section data-hr-id="s1"><p data-hr-id="p-1">正文</p></section>
</article>
</body>
</html>
`;

/** Nested sections with a list: deeper outline tree and word counts. */
const NESTED = `<!doctype html>
<html><head><title>嵌套</title></head><body>
<article data-hr-id="root">
<h1 data-hr-id="h1">顶层</h1>
<section data-hr-id="s1">
<h2 data-hr-id="h2a">一节</h2>
<p data-hr-id="p1">一段</p>
<ul data-hr-id="u1"><li data-hr-id="l1">甲</li><li data-hr-id="l2">乙</li></ul>
</section>
<section data-hr-id="s2">
<h2 data-hr-id="h2b">二节</h2>
<blockquote data-hr-id="q1">引文 <b>加重</b></blockquote>
</section>
</article>
</body></html>
`;

/** A table (structure cells carry ids too), a `pre`, CJK plus emoji text. */
const TABLE_DOC = `<!doctype html>
<html><head><title>表格</title></head><body>
<article data-hr-id="root">
<h1 data-hr-id="h1">含表文档 🚀</h1>
<p data-hr-id="p1">前导语<strong>重点</strong>，with English.</p>
<table data-hr-id="t1"><thead data-hr-id="th1"><tr data-hr-id="tr1"><th data-hr-id="c1">列</th></tr></thead><tbody data-hr-id="tb1"><tr data-hr-id="tr2"><td data-hr-id="d1">值</td></tr></tbody></table>
<pre data-hr-id="pre1">code &lt;tag&gt;</pre>
</article></body></html>
`;

/** Bare fragment-style file: parse5 supplies html/head/body, the article is still managed. */
const MINIMAL = `<article data-hr-id="a"><p data-hr-id="p">x</p></article>
`;

/** `hr-meta` with zero annotations, `hr-theme` style, a dl/dt/dd triple. */
const META_EMPTY = `<!doctype html>
<html><head><title>空批注</title><style id="hr-theme">:root{color-scheme:light}</style></head><body>
<article data-hr-id="doc">
<script id="hr-meta" type="application/json">{"version":"1.0","annotations":[]}</script>
<h1 data-hr-id="h1">第一章</h1>
<h2 data-hr-id="h2a">一节</h2>
<p data-hr-id="p1">正文一</p>
<h2 data-hr-id="h2b">二节</h2>
<dl data-hr-id="dl1"><dt data-hr-id="dt1">术语</dt><dd data-hr-id="dd1">定义</dd></dl>
</article>
</body></html>
`;

export const MANAGED_DOCS: readonly SurfaceDoc[] = [
  {
    name: "annotated",
    html: ANNOTATED,
    readId: "p-1",
    patchId: "p-1",
    patchHtml: "<p>换代正文</p>",
  },
  { name: "nested", html: NESTED, readId: "u1", patchId: "u1", patchHtml: "<ul><li>丙</li></ul>" },
  { name: "table", html: TABLE_DOC, readId: "t1", patchId: "p1", patchHtml: "<p>新前导</p>" },
  { name: "minimal", html: MINIMAL, readId: "p", patchId: "p", patchHtml: "<p>y</p>" },
  {
    name: "meta-empty",
    html: META_EMPTY,
    readId: "dl1",
    patchId: "dd1",
    patchHtml: "<dd>新定义</dd>",
  },
];
