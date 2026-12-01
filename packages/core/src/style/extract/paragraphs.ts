// This layer: corpus → plain-text paragraphs → sentence counts (two splittings: Markdown line blocks and HTML block elements); doesn't compute statistics, doesn't judge styles.

import { injectNodeIds, parseHtml } from "../../html";
import type { HtmlNode, ParsedHtml } from "../../html";
import { toDocumentModel } from "../../model";
import type { DocumentModel } from "../../model";

import type { CorpusText } from "./contracts";

/**
 * Block elements that count as "narrative text" on the HTML side: headings, code, tables are excluded by
 * the same accounting as the Markdown side. Only tags from `BLOCK_TAGS` are listed — an element not there
 * never becomes a model node; listing one is a dead entry.
 */
const PARAGRAPH_TAGS: ReadonlySet<string> = new Set(["p", "li", "blockquote"]);

const ASCII_ALNUM = /[0-9A-Za-z]/u;

const SPACE = /\s/u;

const FENCE = /^\s*(?:```|~~~)/u;

const HEADING = /^\s*#{1,6}\s/u;

const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/u;

const QUOTE_MARKER = /^\s*>\s?/u;

const HORIZONTAL_RULE = /^\s*(?:-{3,}|\*{3,}|_{3,}|={3,})\s*$/u;

const TABLE_ROW = /^\s*\|/u;

const HTML_TAG_LINE = /^\s*<\/?[A-Za-z][^>]*>\s*$/u;

const REFERENCE_DEFINITION = /^\s*\[[^\]]+\]:/u;

const FRONT_MATTER = /^---$/u;

/** Two-line soft-wrap join: a space is inserted only when both sides are ASCII alphanumeric — a Chinese soft wrap mustn't be stretched. */
const needsSpace = (left: string, right: string): boolean => {
  const last = left.charAt(left.length - 1);
  const first = right.charAt(0);
  return ASCII_ALNUM.test(last) && ASCII_ALNUM.test(first);
};

const joinSoft = (lines: readonly string[]): string =>
  lines.reduce(
    (acc, line) => (acc === "" ? line : `${acc}${needsSpace(acc, line) ? " " : ""}${line}`),
    "",
  );

/** Strip list/quote markers: each forms its own paragraph, but the marker itself isn't content. */
const stripMarker = (line: string): string =>
  line.replace(LIST_MARKER, "").replace(QUOTE_MARKER, "");

/** Structural lines (headings/tables/rules/whole-line HTML tags/link definitions) don't enter content paragraphs. */
const isStructuralLine = (line: string): boolean =>
  HEADING.test(line) ||
  HORIZONTAL_RULE.test(line) ||
  TABLE_ROW.test(line) ||
  HTML_TAG_LINE.test(line) ||
  REFERENCE_DEFINITION.test(line);

/** Only when the first non-empty line is `---` is it skipped as front matter: a `---` inside content is a divider, not a block head. */
const frontMatterEnd = (lines: readonly string[]): number => {
  let opening = -1;
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;
    opening = FRONT_MATTER.test(line.trim()) ? index : -1;
    break;
  }
  if (opening === -1) return 0;
  for (const [index, line] of lines.entries()) {
    if (index > opening && FRONT_MATTER.test(line.trim())) return index + 1;
  }
  return 0;
};

/** @internal Only for the statistics layer's boundary tests to drive line-level splitting directly; the public entry is `paragraphTextsOf`. */
export const markdownParagraphsOf = (text: string): readonly string[] => {
  const lines = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  const paragraphs: string[] = [];
  let current: string[] = [];
  let inFence = false;
  const flush = (): void => {
    if (current.length > 0) paragraphs.push(joinSoft(current));
    current = [];
  };
  for (const line of lines.slice(frontMatterEnd(lines))) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      flush();
      continue;
    }
    if (inFence) continue;
    if (line.trim() === "" || isStructuralLine(line)) {
      flush();
      continue;
    }
    const stripped = stripMarker(line);
    if (stripped !== line) flush();
    current.push(stripped);
  }
  flush();
  return paragraphs;
};

const paragraphsOfModel = (node: DocumentModel): readonly string[] => [
  ...(PARAGRAPH_TAGS.has(node.tag) && node.text.trim() !== "" ? [node.text] : []),
  ...node.children.flatMap(paragraphsOfModel),
];

const ARTICLE = "article";

const childrenOf = (node: HtmlNode): readonly HtmlNode[] =>
  node.kind === "element" || node.kind === "document" ? node.children : [];

const hasArticle = (node: HtmlNode): boolean =>
  (node.kind === "element" && node.tag === ARTICLE) || childrenOf(node).some(hasArticle);

/**
 * Most saved-as web pages lack `<article>`, while model derivation requires exactly one.
 * Only here is an empty shell wrapped: changing the reader's derivation semantics would strip real
 * documents' `invalid_document` of meaning.
 */
const withArticle = (parsed: ParsedHtml): ParsedHtml =>
  hasArticle(parsed.root)
    ? parsed
    : {
        ...parsed,
        root: { kind: "element", tag: ARTICLE, attrs: [], children: childrenOf(parsed.root) },
      };

/**
 * The document model counts only block elements carrying `data-hr-id` as nodes — other text gets absorbed
 * into the nearest ancestor: user-supplied HTML corpus usually has no ids, so inject first — missing ids
 * are filled; illegal ids are rewritten with an `invalid_hr_id` diagnostic appended; text nodes pass
 * through as-is.
 */
const htmlParagraphsOf = (text: string): readonly string[] =>
  paragraphsOfModel(toDocumentModel(injectNodeIds(withArticle(parseHtml(text))).parsed));

export const paragraphTextsOf = (corpus: readonly CorpusText[]): readonly string[] =>
  corpus
    .flatMap((one) =>
      one.format === "markdown" ? markdownParagraphsOf(one.text) : htmlParagraphsOf(one.text),
    )
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "");

const TERMINATORS = "。！？!?…";

/** An ASCII period only counts as sentence end "when followed by whitespace or line end": `3.5`, `v1.0.1` aren't two sentences. */
const isAsciiPeriodEnd = (text: string, index: number): boolean => {
  if (text.charAt(index) !== ".") return false;
  const next = text.charAt(index + 1);
  return next === "" || SPACE.test(next);
};

/** A semicolon isn't a sentence end: `；` joins clauses — `。！？!?…` and line-end periods finish a sentence.
 *
 * @internal Only for the statistics layer and boundary tests; externally only aggregates surface via `statisticsOf`.
 */
export const sentenceCountOf = (text: string): number => {
  let count = 0;
  let previousTerminator = false;
  for (let index = 0; index < text.length; index += 1) {
    const terminal = TERMINATORS.includes(text.charAt(index)) || isAsciiPeriodEnd(text, index);
    if (!terminal) {
      previousTerminator = false;
      continue;
    }
    // Consecutive "？！"/"……" count once: they still close at the same sentence end.
    if (!previousTerminator) count += 1;
    previousTerminator = true;
  }
  if (count > 0) return count;
  return text.trim() === "" ? 0 : 1;
};
