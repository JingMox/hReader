// This layer owns: this layer's vocabulary and data model (element/component/attribute/diagnostic codes + HTML tree and diagnostic types); no logic.
// Types and constants share one file: v8 reports 0% coverage for pure-type modules, so a standalone type file is unreachable under the perFile 100% gate.

/**
 * The vocabulary of legal `data-hr-component` values (semantic components); `media-card` was added
 * later (a unified audio/video wrapper). Each value's structure spec lives in `layout/components.ts`;
 * the two sides must match one-to-one.
 */
export const COMPONENT_WHITELIST: readonly string[] = [
  "kpi-bento",
  "callout-insight",
  "callout-warning",
  "split-compare",
  "deep-dive",
  "step-timeline",
  "diagram-stage",
  "media-card",
];

/** The document container tag: model root and the anchor of injection targets (`<article>` itself gets injected too). */
export const ARTICLE_TAG = "article";

/**
 * Block-level tags in the content-model sense: only answers "is this element block-level when
 * deriving the document model", not "can it be addressed / serve as a patch target". The
 * addressable surface is wider (`div` and table internals must be reachable by annotations and
 * patch) — see `ADDRESSABLE_TAGS`.
 */
export const BLOCK_TAGS: ReadonlySet<string> = new Set([
  "section",
  "header",
  "footer",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "ul",
  "ol",
  "li",
  "table",
  "figure",
  "details",
  "pre",
  "blockquote",
]);

/**
 * The addressable set: `hr normalize` assigns `data-hr-id` to these elements, so this is also the
 * surface reachable by `read`/`patch`/annotations.
 * = content-model block tags (`BLOCK_TAGS`) ∪ common block containers ∪ table structures.
 *
 * Relationship to `BLOCK_TAGS` (the three are not the same set — don't merge): `BLOCK_TAGS` governs
 * the content-model projection, this set governs "does it get an id", and `PATCHABLE_TAGS` governs
 * "can it be modified". Adding a block container but forgetting to add it here shows up as: it gets
 * no id and annotations have nothing to attach to.
 * `<article>` sits here so `PATCHABLE_TAGS` can hit `<article>` by id; the outermost/nested article
 * injection decision is made directly by the tag branch at `html/inject.ts:39` (when the tag is
 * article it takes the first branch, and this set's `has("article")` is never evaluated).
 */
export const ADDRESSABLE_TAGS: ReadonlySet<string> = new Set([
  ...BLOCK_TAGS,
  "h5",
  "h6",
  "div",
  "aside",
  "nav",
  "main",
  "article",
  "dl",
  "dt",
  "dd",
  "figcaption",
  "caption",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
]);

/**
 * Tags that may serve as an `hr patch` target: defaults to the same set as `ADDRESSABLE_TAGS`
 * (anything that can hold an id can be modified).
 * "Addressable but not a valid target" can only be expressed here (subtract from the set + give the
 * reason) — do not add an if-chain in `isPatchableTarget`.
 * Currently the exception list is empty: what a target may contain is judged by the content model in
 * `ops/patch-node/content.ts`, which is orthogonal to "can it be a target".
 */
// A standalone instance (not an alias of `ADDRESSABLE_TAGS`): the two conventions must evolve
// separately, and removals must not bleed into the addressable surface.
export const PATCHABLE_TAGS: ReadonlySet<string> = new Set(ADDRESSABLE_TAGS);

/** Elements whose content parses neither character references nor tags: serialize verbatim, never escaped. */
export const RAW_TEXT_TAGS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
]);

/** Elements whose content is text but character references still parse (RCDATA): serialize with normal text escaping, otherwise `&amp;` is lost. */
export const RCDATA_TAGS: ReadonlySet<string> = new Set(["textarea", "title"]);

/** HTML-spec void elements: no closing tag, must serialize self-closed. */
export const VOID_TAGS: ReadonlySet<string> = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

export const COMPONENT_ATTRIBUTE = "data-hr-component";
export const HR_ID_ATTRIBUTE = "data-hr-id";
export const META_SCRIPT_ID = "hr-meta";

/** A valid `data-hr-id`: starts with a letter, then letters/digits/`_`/`-`, total length ≤ 64. */
export const HR_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/**
 * Tags whose opening implicitly closes `<p>` (HTML5 "in body" insertion mode):
 * parse5 only moves `<table>` out of `<p>` in no-quirks mode; quirks documents (no doctype) keep a
 * whole `p > table` tree, which later content-model checks reject as illegal. Closing follows this
 * set uniformly to supply the implicit ends.
 */
export const P_CLOSING_TAGS: ReadonlySet<string> = new Set([
  "p",
  "table",
  "ul",
  "ol",
  "dl",
  "div",
  "section",
  "article",
  "aside",
  "nav",
  "main",
  "header",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
  "hr",
  "figure",
  "details",
  "address",
]);

/** ---------------------------- Data model ---------------------------- */

export type HtmlAttribute = readonly [name: string, value: string];

interface HtmlDocumentNode {
  readonly kind: "document";
  readonly children: readonly HtmlNode[];
}

/** The doctype keeps its public/system identifiers, otherwise round-tripping demotes an identified document to `<!DOCTYPE html>`. */
export interface HtmlDoctypeNode {
  readonly kind: "doctype";
  readonly name: string;
  readonly publicId: string;
  readonly systemId: string;
}

/** attrs keep their order and allow duplicate names (the duplicate-name diagnostic comes from the parse layer; the tree doesn't dedupe silently). */
/** The element's range in the **original input string** (filled only under `locations: true`): range splicing only touches these three boundaries. */
export interface SourceSpan {
  /** Start offset of `<p`. */
  readonly start: number;
  /** Offset after `</p>` (includes the end tag). */
  readonly end: number;
  /** End of the start tag, i.e. the start of the children region. */
  readonly innerStart: number;
  /** Start of the end tag, i.e. the end of the children region; equals `end` when there is no end tag. */
  readonly innerEnd: number;
}

export interface HtmlElementNode {
  readonly kind: "element";
  readonly tag: string;
  readonly attrs: readonly HtmlAttribute[];
  readonly children: readonly HtmlNode[];
  /** Implicitly generated skeleton elements have no source location; `parseHtml` gives a zero-width range under locations mode. */
  readonly span?: SourceSpan;
}

/** Source range of a leaf node (text/comment); leaves have only outer bounds, no inner bounds. */
export interface LeafSpan {
  readonly start: number;
  readonly end: number;
}

interface HtmlTextNode {
  readonly kind: "text";
  readonly value: string;
  /** Set when `locations: true`; block-address ownership checks use it to spot foreign text lodged inside a block's range. */
  readonly span?: LeafSpan;
}

interface HtmlCommentNode {
  readonly kind: "comment";
  readonly data: string;
  /** Like `HtmlTextNode.span`: comment ranges let the in-block `</` scan skip comments and identify foreign comments. */
  readonly span?: LeafSpan;
}

export type HtmlNode =
  HtmlDocumentNode | HtmlDoctypeNode | HtmlElementNode | HtmlTextNode | HtmlCommentNode;

/** Closed set: adding a value is a deliberate contract change here — no free-string detours. */
export type DiagnosticCode =
  | "unclosed_tag"
  | "misnested_tag"
  | "duplicate_attribute"
  | "invalid_component"
  | "invalid_hr_id"
  | "id_reassigned"
  | "fragment_ids_ignored"
  | "script_in_meta"
  | "empty_document"
  | "duplicate_id"
  | "missing_article"
  | "multiple_article"
  | "heading_level_jump"
  | "outline_node_without_id"
  | "outline_truncated"
  | "annotation_target_missing"
  | "invalid_meta"
  | "ambiguous_selector"
  | "stripped_shell"
  | "truncated_output"
  // Layout constraints (`layout/check.ts`): wrong component root tag / incomplete component structure / inline style
  | "component_root"
  | "component_shape"
  | "inline_style";

export type DiagnosticSeverity = "error" | "warning";

/**
 * Severity per code: misnesting means structure was rewritten by an outside force (later semantic
 * layers must know); most unclosed tags are absorbed by error-tolerant parsing. The tier table lives
 * here so no site writes `severity: "warning"` itself and leaves `"error"` a dead value.
 */
export const DIAGNOSTIC_SEVERITY: Readonly<Record<DiagnosticCode, DiagnosticSeverity>> = {
  unclosed_tag: "warning",
  misnested_tag: "error",
  duplicate_attribute: "warning",
  invalid_component: "warning",
  invalid_hr_id: "warning",
  id_reassigned: "warning",
  fragment_ids_ignored: "warning",
  script_in_meta: "warning",
  empty_document: "warning",
  duplicate_id: "error",
  missing_article: "error",
  multiple_article: "error",
  heading_level_jump: "warning",
  outline_node_without_id: "warning",
  outline_truncated: "warning",
  annotation_target_missing: "warning",
  invalid_meta: "warning",
  ambiguous_selector: "warning",
  stripped_shell: "warning",
  truncated_output: "warning",
  component_root: "warning",
  component_shape: "warning",
  inline_style: "warning",
};

export interface Diagnostic {
  readonly code: DiagnosticCode;
  readonly severity: DiagnosticSeverity;
  readonly message: string;
  /** Node locator string (`article[0]>section[1]>p[2]`); parser-level errors have no location. */
  readonly path?: string;
}

export interface ParsedHtml {
  readonly root: HtmlNode;
  readonly diagnostics: readonly Diagnostic[];
}
