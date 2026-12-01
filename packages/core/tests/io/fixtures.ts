// This layer: the HTML corpus for tests (a full document + a realistic-structured
// article); no assertions, no fs access.

/** Full document: realpath/atomic-write/undo all run on the real file shape; the fragment shape is covered by other cases. */
export const ARTICLE_DOC = [
  '<!DOCTYPE html><html lang="zh-CN"><head>',
  '<meta charset="utf-8">',
  "<title>测试夹具</title>",
  "</head><body>",
  '<article data-hr-id="root" class="post" data-site="hr">',
  '<h2 data-hr-id="h1">标题</h2>',
  '<section data-hr-id="box"><p data-hr-id="p0">零</p></section>',
  '<p data-hr-id="p1" class="lead">第一段</p>',
  '<p data-hr-id="p2">第二段</p>',
  "</article>",
  "</body></html>",
].join("\n");

/** Realistic article: component div, header, multiple paragraphs; the established fixture shape for `readNode`. */
export const CORPUS_DOC = [
  '<article data-hr-id="root" class="post" data-site="hr">',
  '<header data-hr-id="head"><h1 data-hr-id="title">标题</h1></header>',
  '<div data-hr-component="callout-insight" data-hr-id="insight"><p data-hr-id="i1">洞察</p></div>',
  '<p data-hr-id="p1" class="lead">第一段</p>',
  '<p data-hr-id="p2">第二段</p>',
  "</article>",
].join("\n");

/** Target relative to workspace: all io cases use the same entry name so history/lock keys are easy to assert. */
export const DOC_FILE = "post.html";
