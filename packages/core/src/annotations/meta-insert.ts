// This layer owns: **where to insert when there is no meta script** — prefer the end of `<article>`, then the end of `<body>`, else append.
// Everything is located with parser spans: a literal `</body>` text node in the body does not affect the insertion point.
// Only pure string concatenation here; *which* script to insert is decided by the caller (store's full meta / server's first annotation).

import { type HtmlElementNode, type HtmlNode } from "../html/constants";
import { parseHtml } from "../html/parse";
import { spanOf } from "../html/span";

/** Elements of the parse tree in document order (the array iterator walks by index, so children `push`ed mid-loop are visited in the same pass). */
export const elementsOf = (root: HtmlNode): readonly HtmlElementNode[] => {
  const out: HtmlElementNode[] = [];
  const stack: HtmlNode[] = [root];
  for (const current of stack) {
    if (current.kind === "element") out.push(current);
    if (current.kind === "document" || current.kind === "element") {
      for (const child of current.children) stack.push(child);
    }
  }
  return out;
};

/**
 * Insert a complete `<script id="hr-meta">…</script>` fragment at the anchor: the `innerEnd`
 * of `article`/`body`. Synthetic nodes (the `body` of a fragment input) have a zero-width
 * range — when `end <= start` fall back to "append at the end", otherwise it would land at the top.
 */
export const insertMeta = (html: string, script: string): string => {
  const parsed = parseHtml(html, { locations: true });
  const elements = elementsOf(parsed.root);
  const anchor =
    elements.filter((element) => element.tag === "article").at(-1) ??
    elements.filter((element) => element.tag === "body").at(-1);
  const span = spanOf(anchor);
  if (span === null || span.end <= span.start) return html + script;
  return `${html.slice(0, span.innerEnd)}${script}${html.slice(span.innerEnd)}`;
};
