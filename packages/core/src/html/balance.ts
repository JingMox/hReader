// This layer owns: counting unclosed and misnested tags from the source (parse5 only reports tokenizer-level errors, not tree-construction ones); it does not repair.

import {
  type Diagnostic,
  type DiagnosticCode,
  DIAGNOSTIC_SEVERITY,
  RCDATA_TAGS,
  RAW_TEXT_TAGS,
  VOID_TAGS,
} from "./constants";

/** Elements whose end tag may be omitted: at EOF their absence is normal (HTML allows it) — not unclosed. */
const OPTIONAL_END_TAGS: ReadonlySet<string> = new Set([
  "p",
  "li",
  "dt",
  "dd",
  "tr",
  "td",
  "th",
  "thead",
  "tbody",
  "tfoot",
  "colgroup",
  "caption",
  "option",
  "optgroup",
  "html",
  "head",
  "body",
]);

/** When one of these tags opens, the matching element on the stack top is closed by the browser in effect; pop silently, not an error. */
const BLOCK_STARTERS: ReadonlySet<string> = new Set([
  "p",
  "div",
  "ul",
  "ol",
  "table",
  "section",
  "header",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "pre",
  "blockquote",
  "figure",
  "details",
  "article",
  "aside",
  "nav",
  "form",
  "hr",
  "dl",
  "address",
  "main",
  "fieldset",
]);

const CLOSED_BY: Readonly<Record<string, ReadonlySet<string>>> = {
  p: BLOCK_STARTERS,
  li: new Set(["li"]),
  dt: new Set(["dt", "dd"]),
  dd: new Set(["dt", "dd"]),
  tr: new Set(["tr"]),
  td: new Set(["td", "th", "tr"]),
  th: new Set(["td", "th", "tr"]),
  thead: new Set(["tbody", "tfoot"]),
  tbody: new Set(["tbody", "tfoot"]),
  tfoot: new Set(["tbody"]),
  option: new Set(["option", "optgroup"]),
  optgroup: new Set(["optgroup"]),
};

/**
 * Keep only "formatting elements": when an outer end tag closes them, the browser has to run the
 * adoption agency algorithm and rebuild nodes — the structure really is rewritten → misnested.
 * Other elements closed by an ancestor's end tag are spec-legal implicit closes (`<ul><li>a</ul>`).
 */
const FORMATTING_TAGS: ReadonlySet<string> = new Set([
  "a",
  "b",
  "big",
  "code",
  "em",
  "font",
  "i",
  "nobr",
  "s",
  "small",
  "span",
  "strike",
  "strong",
  "tt",
  "u",
]);

/**
 * Minimal parent chains required by tree construction (only the three table-cell siblings): when the
 * on-stack parent isn't a legal parent, these elements were force-inserted by the parser
 * (`<table><td>x</table>`) — a genuine misnesting that can't close silently like `<li>`.
 * `tr` allows a `table` parent: `<table><tr>` is legal at the source level; synthesizing `tbody`
 * is the parser's business and deserves no diagnostic.
 */
const LEGAL_PARENTS: Readonly<Record<string, ReadonlySet<string>>> = {
  td: new Set(["tr"]),
  th: new Set(["tr"]),
  tr: new Set(["table", "tbody", "thead", "tfoot"]),
};

const RAW_TEXT_PATTERN = new RegExp(
  `<(${[...RAW_TEXT_TAGS, ...RCDATA_TAGS].join("|")})(\\s[^>]*)?>[\\s\\S]*?<\\/\\1\\s*>`,
  "giu",
);
const COMMENT_PATTERN = /<!--[\s\S]*?-->/gu;
const BANG_PATTERN = /<![^>]*>/gu;
const TAG_PATTERN = /<(\/?)([a-zA-Z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gu;

interface TagToken {
  readonly closing: boolean;
  readonly tag: string;
}

const diagnosticOf = (code: DiagnosticCode, message: string): Diagnostic => ({
  code,
  severity: DIAGNOSTIC_SEVERITY[code],
  message,
});

/** A raw-text element's content may contain `<` / `</`; strip it wholesale (including its end tag) so no tag is misread. */
const stripRawText = (html: string): string => html.replaceAll(RAW_TEXT_PATTERN, "<$1$2></$1>");

const tagTokens = (html: string): readonly TagToken[] => {
  const cleaned = stripRawText(html).replaceAll(COMMENT_PATTERN, "").replaceAll(BANG_PATTERN, "");
  const tokens: TagToken[] = [];
  for (const match of cleaned.matchAll(TAG_PATTERN)) {
    const closing = match[1] === "/";
    // Capture group 2 is a mandatory part of the regex; String() only satisfies the type layer (noUncheckedIndexedAccess), it's not a runtime fallback.
    const tag = String(match[2]).toLowerCase();
    if (tag.length > 0) {
      tokens.push({ closing, tag });
    }
  }
  return tokens;
};

const popImplied = (stack: string[], tag: string): void => {
  let top = stack.at(-1);
  while (top !== undefined && CLOSED_BY[top]?.has(tag) === true) {
    stack.pop();
    top = stack.at(-1);
  }
};

const closeTag = (stack: string[], tag: string, diagnostics: Diagnostic[]): void => {
  const index = stack.lastIndexOf(tag);
  if (index === -1) {
    if (!VOID_TAGS.has(tag)) {
      diagnostics.push(diagnosticOf("misnested_tag", `<${tag}> 的结束标签没有对应的开始标签`));
    }
    return;
  }
  for (let position = index + 1; position < stack.length; position += 1) {
    const open = String(stack[position]);
    const parent = String(stack[position - 1]);
    if (FORMATTING_TAGS.has(open)) {
      diagnostics.push(
        diagnosticOf("misnested_tag", `<${open}> 被 </${tag}> 强行闭合，属于错嵌套`),
      );
      continue;
    }
    const legalParents = LEGAL_PARENTS[open];
    if (legalParents !== undefined && !legalParents.has(parent)) {
      const expected = [...legalParents].map((candidate) => `<${candidate}>`).join("/");
      diagnostics.push(
        diagnosticOf(
          "misnested_tag",
          `<${open}> 的父元素是 <${parent}>，应为 ${expected}；被 </${tag}> 强行闭合`,
        ),
      );
    }
  }
  stack.length = index;
};

const openTag = (stack: string[], tag: string): void => {
  popImplied(stack, tag);
  if (!VOID_TAGS.has(tag)) {
    stack.push(tag);
  }
};

export const tagBalanceDiagnostics = (html: string): readonly Diagnostic[] => {
  const diagnostics: Diagnostic[] = [];
  const stack: string[] = [];
  for (const token of tagTokens(html)) {
    if (token.closing) {
      closeTag(stack, token.tag, diagnostics);
    } else {
      openTag(stack, token.tag);
    }
  }
  for (const tag of stack) {
    if (!OPTIONAL_END_TAGS.has(tag)) {
      diagnostics.push(diagnosticOf("unclosed_tag", `<${tag}> 到文档结束仍未闭合`));
    }
  }
  return diagnostics;
};
