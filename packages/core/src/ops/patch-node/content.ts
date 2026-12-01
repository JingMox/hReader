// This layer: content-model judgment (can a block-level fragment become a child of a given container); no locating, no parsing, no IO.

import type { HtmlElementNode, HtmlNode } from "../../html/constants";
import { HrError } from "../../hr-error";

/**
 * phrasing-content whitelist: **only judges whether the fragment itself is inline content** (can it land in
 * an inline-content container), not container semantics — whether a container can hold block content is
 * judged separately by `INLINE_ONLY_CONTAINERS` / `RAW_TEXT_CONTAINERS` / `FORBIDDEN_CHILDREN`. Lists are
 * phrasing content per the HTML spec (`select`/`textarea` are themselves inline content, legal as
 * fragments; their special semantics as **containers** are judged elsewhere).
 */
const PHRASING_TAGS: ReadonlySet<string> = new Set([
  "a",
  "abbr",
  "audio",
  "b",
  "bdi",
  "bdo",
  "br",
  "button",
  "canvas",
  "cite",
  "code",
  "data",
  "datalist",
  "del",
  "dfn",
  "em",
  "i",
  "img",
  "input",
  "ins",
  "kbd",
  "label",
  "map",
  "mark",
  "math",
  "meter",
  "object",
  "output",
  "picture",
  "progress",
  "q",
  "ruby",
  "s",
  "samp",
  "select",
  "slot",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "svg",
  "template",
  "textarea",
  "time",
  "u",
  "var",
  "video",
  "wbr",
]);

/**
 * Containers whose content model is phrasing: a block-level child either gets the tree split by the parser
 * (`p`: closes early on a block, the block becomes a sibling) or is merely content-model-noncompliant with
 * the tree unchanged (`pre`: the parser doesn't rearrange). `dt` can hold flow per spec; `p`/`pre` are the
 * truly phrasing-only ones.
 */
const INLINE_ONLY_CONTAINERS: ReadonlySet<string> = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "pre",
  "legend",
]);

/** Containers whose children are treated as **literal text**: a written-out `<b>` parses back as plain text — distortion on write, so always refuse. */
const RAW_TEXT_CONTAINERS: ReadonlySet<string> = new Set(["script", "style", "textarea", "title"]);

/**
 * Structural containers holding only fixed child classes: swap in another tag and the parser discards/
 * rearranges or reshapes the tree.
 * - `select`: only `option`/`optgroup`;
 * - `table`: only table-structure elements; anything else (`p`/`div`/`ul`/`li`/`form`/`h1…`) gets
 *   foster-parented before the table in in-table mode and is no longer inside `<table>` — refuse by
 *   default, no after-the-fact parse-and-compare rescue; `tr`/`td`/`th` stay in this table so
 *   `FORBIDDEN_CHILDREN`'s dedicated message refuses them (hanging them directly under `<table>` would
 *   insert an extra `<tbody>`);
 * - `tr`: only cells `td`/`th` (anything else is foster-parented out of the table);
 * - `thead`/`tbody`/`tfoot`: only `tr`;
 * - `dl`: only `dt`/`dd`/`div` (HTML5 allows `div` grouping; the parser doesn't rearrange).
 * `td`/`th`/`div`/`aside`/`nav`/`main`/`article`/`figcaption`/`caption` hold flow — no dedicated entries.
 */
const ONLY_CHILDREN: Readonly<Record<string, ReadonlySet<string>>> = {
  select: new Set(["option", "optgroup"]),
  table: new Set(["caption", "colgroup", "tr", "td", "th", "thead", "tbody", "tfoot"]),
  tr: new Set(["td", "th"]),
  thead: new Set(["tr"]),
  tbody: new Set(["tr"]),
  tfoot: new Set(["tr"]),
  dl: new Set(["dt", "dd", "div"]),
};

/**
 * Container→child-tag combos that **move children out / split them into siblings**: these are the combos
 * where the parser really does change the tree after writing; refuse on hit. Combos like `<ul><p>` or
 * `<dl><p>` that are merely content-model-noncompliant with unchanged trees are **not registered**.
 * What's allowed inside `<table>` is covered negatively by `ONLY_CHILDREN.table` (foster parenting applies
 * to any non-table content — a "forbidden" list could never be complete); this table keeps only the few
 * that insert an extra `<tbody>`/`<colgroup>` when hung directly under `<table>`. Why each key changes the
 * tree:
 * - `li`: `<li>` auto-closes on a new `<li>` — the second becomes a **sibling**, not a child;
 * - `table`: table-structure elements only hold in table context; misplaced rows/cells get auto-wrapped in
 *   `<tbody>` or foster-parented out of the table;
 * - `dd`/`dt`: `<dd>`/`<dt>` auto-close each other in a definition list — the later one becomes a sibling;
 * - `a`: nested `<a>` triggers the "adoption agency algorithm" — the inner one is promoted to sibling;
 * - `button`: a `<button>` inside `<button>` pops the outer first — the inner becomes a sibling;
 * - `form`: nested `<form>` is ignored by the parser — the inner form simply disappears;
 * - `label`: nested `<label>` is a content-model violation (parser doesn't split the tree; registered per
 *   audit requirements to avoid meaningless self-nesting);
 * - `option`: an `<option>` inside `<option>` closes the outer first — becomes a sibling.
 */
const FORBIDDEN_CHILDREN: Readonly<Record<string, ReadonlySet<string>>> = {
  li: new Set(["li"]),
  table: new Set(["tr", "td", "th"]),
  dd: new Set(["dd", "dt"]),
  dt: new Set(["dd", "dt"]),
  a: new Set(["a"]),
  button: new Set(["button"]),
  form: new Set(["form"]),
  label: new Set(["label"]),
  option: new Set(["option"]),
};

/**
 * Table-structure elements may only appear in table context: written into another container, they parse
 * back with the tag dropped or foster-parented away (`<div><tr>` after writing no longer has `<tr>` as a
 * child of div). These are the only allowed parents; everything else is refused before writing.
 */
const TABLE_STRUCTURE_TAGS: ReadonlySet<string> = new Set([
  "caption",
  "col",
  "colgroup",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
]);

const TABLE_STRUCTURE_PARENTS: ReadonlySet<string> = new Set([
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
]);

const CONTAINER_WORDS: Readonly<Record<string, string>> = {
  p: "段落（只装行内内容）",
  pre: "预排版块（只装行内内容）",
};

/** Deliberately vague fallback: here we only answer the class "this container holds inline content only", without committing to a concrete tag name (the specific ones are in `CONTAINER_WORDS`). */
const containerWordOf = (tag: string): string =>
  CONTAINER_WORDS[tag] ?? (/^h[1-6]$/u.test(tag) ? "标题（只装行内内容）" : "行内内容容器");

/** Candidate container names (like `<a>/<b>`): for messages that want to list the allowed child tags to the user. */
const tagListOf = (tags: ReadonlySet<string>): string =>
  [...tags].map((tag) => `<${tag}>`).join("/");

const conflict = (message: string): never => {
  throw new HrError("content_model_conflict", message);
};

/** ① Raw-text containers: child elements write out and parse back as literal text only. */
const assertNotRawText = (containerTag: string, tag: string): void => {
  if (!RAW_TEXT_CONTAINERS.has(containerTag)) return;
  conflict(
    `目标 <${containerTag}> 的内容按字面文本处理，装不下子元素 <${tag}>：` +
      `写出去的 <${tag}> 解析回来只是一段文本，而不是元素`,
  );
};

/** ② Structural containers holding only fixed child classes (`ONLY_CHILDREN`). */
const assertOnlyChildren = (containerTag: string, tag: string): void => {
  const onlyChildren = ONLY_CHILDREN[containerTag];
  if (onlyChildren === undefined || onlyChildren.has(tag)) return;
  // Tables are the category most prone to "silent rearrangement": non-table content gets foster-parented before `<table>`.
  const why =
    containerTag === "table"
      ? "；<table> 里的非表格内容会被 foster-parent 移到表格之前，写出去解析回来不在同一位置"
      : `；要加内容请 append 到能真正容纳 <${tag}> 的容器`;
  conflict(`目标 <${containerTag}> 只装 ${tagListOf(onlyChildren)}，装不下 <${tag}>${why}`);
};

/** ③ Table-structure elements may only appear in table context: written into another container, they parse back with a different parent. */
const assertTableStructureInsideTable = (containerTag: string, tag: string): void => {
  if (!TABLE_STRUCTURE_TAGS.has(tag) || TABLE_STRUCTURE_PARENTS.has(containerTag)) return;
  conflict(
    `目标 <${containerTag}> 装不下表格结构元素 <${tag}>：它只在 <table> 上下文里成立，` +
      `写出去解析回来不再是 <${containerTag}> 的子节点；请改到 <table>/<tbody>/<tr> 上追加`,
  );
};

/** ④ Combos where the parser changes the tree (`FORBIDDEN_CHILDREN`): sibling-ization, foster-parenting, being ignored. */
const assertNotRestructuring = (containerTag: string, tag: string): void => {
  if (FORBIDDEN_CHILDREN[containerTag]?.has(tag) !== true) return;
  conflict(
    `目标 <${containerTag}> 装不下子节点 <${tag}>：HTML 解析器会改结构` +
      `（<${containerTag}> 里再放 <${tag}> 会被解析成兄弟或被移出容器，而不是子节点），` +
      `写出去的字节与解析回来的树不一致。请改 append 到一个能真正容纳 <${tag}> 的容器`,
  );
};

/** ⑤ An inline-content-only container meeting a block-level fragment. */
const assertPhrasingOnly = (container: HtmlElementNode, tag: string): void => {
  if (!INLINE_ONLY_CONTAINERS.has(container.tag) || PHRASING_TAGS.has(tag)) return;
  conflict(
    `目标 <${container.tag}> 是${containerWordOf(container.tag)}，装不下子节点 <${tag}>；` +
      "要插段落请选容器元素，如 article/section/div",
  );
};

/**
 * Refuse before writing any combo where "written out and parsed back isn't the same tree"; the judgment
 * looks only at the content model — not at the target's name, and no after-the-fact "parse back and
 * compare" rescue. Five classes of refusal reasons, each message pointing at the next step:
 * ① raw-text containers; ② structural containers holding only fixed child classes (`ONLY_CHILDREN`);
 * ③ table-structure elements written outside a table; ④ the parser changes the tree
 * (`FORBIDDEN_CHILDREN`); ⑤ an inline-content-only container meeting a block-level fragment.
 */
export const assertFragmentFits = (container: HtmlElementNode, fragment: HtmlNode): void => {
  // `parseFragment` returns a single element only; non-elements have no "content model" here — skipped (fragment legality was already refused by `parseFragment`).
  if (fragment.kind !== "element") return;
  assertNotRawText(container.tag, fragment.tag);
  assertOnlyChildren(container.tag, fragment.tag);
  assertTableStructureInsideTable(container.tag, fragment.tag);
  assertNotRestructuring(container.tag, fragment.tag);
  assertPhrasingOnly(container, fragment.tag);
};
