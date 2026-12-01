// This layer: the pure foreign-HTML → hosted-document conversion (trunk selection → import stripping → semantic projection → sectioning → skeleton + id injection);
// no IO, no clock reads — the same input must produce the same bytes (patch/undo depend on repeatable anchors).

import {
  type HtmlAttribute,
  type HtmlElementNode,
  type HtmlNode,
  type ParsedHtml,
} from "../html/constants";
import { injectNodeIds } from "../html/inject";
import { parseHtml } from "../html/parse";
import { attributeOf, isDroppedNode, normalizedUrl, sanitizedAttributesOf } from "../html/sanitize";
import { serializeHtml } from "../html/serialize";
import { drainStack } from "../html/stack";
import { normalizeWhitespace, textContentOf } from "../html/text";
import { HrError } from "../hr-error";
import { checkLayout } from "../layout/check";
import { DEFAULT_DOC_KIND, KIND_ATTRIBUTE, type DocKind } from "../layout/kinds";
import { classifyDocument } from "../model/classify";
import { validateDocument } from "../model/validate";

export interface ImportOptions {
  readonly kind?: DocKind;
  readonly title?: string;
}

/** Aggregation entry for dropped content: `what` is a tag (`script`) or an attribute class (`on*`, `data-hr-*`), aggregated in first-seen order. */
export interface ImportDiscard {
  readonly what: string;
  readonly reason: string;
  readonly count: number;
}

export interface ImportReport {
  readonly kind: DocKind;
  readonly title: string;
  /** Title provenance: explicit arg → `<title>` → first `<h1>` → fallback copy. */
  readonly titleSource: "option" | "title" | "h1" | "fallback";
  /** Trunk judgment: `main` hits `<main>`; `largest` hits the body subtree holding the majority of text; `body` is the fallback. */
  readonly trunk: "main" | "largest" | "body";
  /** The body-subtree tag selected when `trunk === "largest"`; invariably `undefined` otherwise. */
  readonly trunkTag: string | undefined;
  /** Number of generated top-level `<section>`s (page count in slides form). */
  readonly sections: number;
  /** Count of wholesale-dropped elements (scripts/controls/decorations/page furniture combined). */
  readonly removedElements: number;
  /** Count of stripped attributes (events, inline styles, `data-hr-*`, interaction residue combined). */
  readonly strippedAttributes: number;
  readonly discarded: readonly ImportDiscard[];
}

export interface ImportResult {
  readonly html: string;
  readonly report: ImportReport;
}

/* ---------------------------- Trunk selection ---------------------------- */

/** Page furniture: neither a trunk candidate nor part of the product (a `nav` menu chain isn't content). */
const CHROME_TAGS: ReadonlySet<string> = new Set(["nav", "header", "footer", "aside"]);

const childrenOf = (node: HtmlNode): readonly HtmlNode[] =>
  node.kind === "element" || node.kind === "document" ? node.children : [];

const firstElementOf = (root: HtmlNode, tag: string): HtmlElementNode | undefined => {
  const stack: HtmlNode[] = [root];
  for (const node of drainStack(stack)) {
    if (node.kind === "element" && node.tag === tag) return node;
    for (const child of [...childrenOf(node)].reverse()) stack.push(child);
  }
  return undefined;
};

interface Trunk {
  readonly how: "main" | "largest" | "body";
  readonly node: HtmlElementNode | undefined;
  readonly tag: string | undefined;
}

/**
 * "The subtree with the most text" only holds with a single dominant winner: the candidate must have more
 * text than all other candidates combined. Without a dominator it falls back to body — a multi-page slide
 * deck's sibling `<section class="slide">`s are similar in size, and argmax would keep just one page; that
 * "largest" isn't a trunk, just happens to have more text.
 */
const largestOf = (body: HtmlElementNode): HtmlElementNode | undefined => {
  const candidates = body.children.flatMap((child) => {
    if (child.kind !== "element" || CHROME_TAGS.has(child.tag)) return [];
    if (isDroppedNode(child, "import")) return [];
    const textLength = normalizeWhitespace(textContentOf(child)).length;
    return textLength > 0 ? [{ node: child, textLength }] : [];
  });
  let best: { readonly node: HtmlElementNode; readonly textLength: number } | undefined;
  let rest = 0;
  for (const candidate of candidates) {
    if (best === undefined || candidate.textLength > best.textLength) {
      rest += best?.textLength ?? 0;
      best = candidate;
    } else {
      rest += candidate.textLength;
    }
  }
  return best !== undefined && best.textLength > rest ? best.node : undefined;
};

const trunkOf = (root: HtmlNode): Trunk => {
  const main = firstElementOf(root, "main");
  if (main !== undefined) return { how: "main", node: main, tag: "main" };
  const body = firstElementOf(root, "body");
  if (body === undefined) return { how: "body", node: undefined, tag: "body" };
  const largest = largestOf(body);
  if (largest !== undefined) return { how: "largest", node: largest, tag: largest.tag };
  return { how: "body", node: body, tag: "body" };
};

const QUIET_HEAD_TAGS: ReadonlySet<string> = new Set(["title", "meta"]);

/** A `<head>` holding only title/meta is parse-side shell (title counted separately, charset comes with the product); holding anything else counts as dropped. */
const isMeaningfulHead = (node: HtmlElementNode): boolean =>
  node.children.some((child) => child.kind === "element" && !QUIET_HEAD_TAGS.has(child.tag));

/** The trunk plus all its ancestors (the path set): elements off the path are "outside the trunk" — a whole subtree counts as one drop. */
const trunkPathOf = (root: HtmlNode, trunk: HtmlElementNode): ReadonlySet<HtmlNode> => {
  const path = new Set<HtmlNode>([trunk]);
  const walk = (node: HtmlNode): boolean => {
    if (node === trunk) return true;
    if (node.kind !== "element" && node.kind !== "document") return false;
    for (const child of node.children) {
      if (walk(child)) {
        path.add(node);
        return true;
      }
    }
    return false;
  };
  walk(root);
  return path;
};

/**
 * Elements outside the trunk are dropped wholesale: counted once at the outermost level (a `nav` sibling of
 * `<main>`, a resource-carrying `<head>`, etc.), so "how much was stripped" includes document head and page
 * furniture. Nodes on the path only descend — they aren't counted.
 */
const recordOutsideTrunk = (
  node: HtmlNode,
  trunk: HtmlElementNode,
  path: ReadonlySet<HtmlNode>,
  counters: Counters,
): void => {
  // The trunk itself stops immediately: its subtree belongs to the strip/project layers, not "outside".
  if (node === trunk || (node.kind !== "element" && node.kind !== "document")) return;
  if (!path.has(node)) {
    if (node.kind === "element" && (node.tag !== "head" || isMeaningfulHead(node))) {
      dropElement(counters, node.tag, "主干之外（文档头与页面框架）");
    }
    return;
  }
  for (const child of node.children) recordOutsideTrunk(child, trunk, path, counters);
};

/* ---------------------------- Stripping ---------------------------- */

interface Counters {
  removedElements: number;
  strippedAttributes: number;
  readonly discarded: Map<string, ImportDiscard>;
}

const discard = (counters: Counters, what: string, reason: string): void => {
  const key = `${what}${reason}`;
  const entry = counters.discarded.get(key);
  counters.discarded.set(
    key,
    entry === undefined ? { what, reason, count: 1 } : { ...entry, count: entry.count + 1 },
  );
};

/** Wholesale-dropped element: joins the aggregate + counts into `removedElements` (comments/attributes go through `discard`, not counted as elements). */
const dropElement = (counters: Counters, what: string, reason: string): void => {
  counters.removedElements += 1;
  discard(counters, what, reason);
};

const stripAttribute = (counters: Counters, what: string, reason: string): void => {
  counters.strippedAttributes += 1;
  discard(counters, `属性 ${what}`, reason);
};

/** Wholesale-drop reasons grouped by tag; `isDroppedNode`'s judgment set is the single source of truth — this only pairs copy. */
const dropReasonOf = (node: HtmlElementNode): string => {
  const tag = node.tag.toLowerCase();
  if (tag === "script") return "可执行脚本";
  if (["animate", "animatemotion", "animatetransform", "set", "discard", "mpath"].includes(tag)) {
    return "SMIL 动画";
  }
  if (["iframe", "object", "embed", "applet", "frame", "frameset", "foreignobject"].includes(tag)) {
    return "嵌入内容";
  }
  if (["style", "link", "base", "meta"].includes(tag)) return "样式或资源声明";
  if (["video", "audio"].includes(tag)) return "外部媒体";
  if (["form", "button", "input", "select", "textarea"].includes(tag)) return "交互控件";
  if (["template", "noscript", "noembed", "noframes", "xmp", "plaintext"].includes(tag)) {
    return "隐藏或原始文本壳";
  }
  if (["image", "use", "feimage"].includes(tag)) return "SVG 外部资源引用";
  // Reaching here leaves only nodes hit by data-hr-ui / hr-* class names.
  return "hReader UI 残留";
};

const attrBucketOf = (name: string): { readonly what: string; readonly reason: string } => {
  const key = name.toLowerCase();
  if (key.startsWith("on")) return { what: "on*", reason: "事件处理属性" };
  if (key === "style") return { what: "style", reason: "内联样式（长相归主题）" };
  if (key.startsWith("data-hr-")) return { what: "data-hr-*", reason: "hReader 内部命名空间" };
  return { what: key, reason: "交互、隐藏或伪协议属性" };
};

const stripAttributes = (node: HtmlElementNode, counters: Counters): readonly HtmlAttribute[] => {
  const kept = sanitizedAttributesOf(node, "import");
  if (kept.length === node.attrs.length) return kept;
  for (const attribute of node.attrs) {
    if (kept.includes(attribute)) continue;
    const bucket = attrBucketOf(attribute[0]);
    stripAttribute(counters, bucket.what, bucket.reason);
  }
  return kept;
};

const DATA_IMAGE_PREFIX = "data:image/";

/** Relative paths (neither scheme head nor `//` external link) or inline `data:image/`. The product lands in the same directory as the source — relative paths stay valid. */
const isLocalUrl = (value: string): boolean => {
  const normalized = normalizedUrl(value);
  if (normalized.startsWith(DATA_IMAGE_PREFIX)) return true;
  return !normalized.startsWith("//") && !/^[a-z][a-z0-9+.-]*:/u.test(normalized);
};

/**
 * Every `srcset` candidate must localize; one external candidate strips the whole attribute. A whole
 * candidate string (incl. `1x`/`2x` descriptors) goes through `isLocalUrl` directly: normalization eats
 * whitespace, leaving the density character glued to the URL tail — doesn't affect the scheme judgment.
 */
const isLocalSrcset = (value: string): boolean =>
  value.split(",").every((candidate) => candidate.trim() !== "" && isLocalUrl(candidate));

/** An `<img>`'s keep/drop is decided by its post-strip src: a missing src is a broken image; an external image drops the whole node (attribute stripping can't cover `src`'s whole value). */
const scrubImg = (
  node: HtmlElementNode,
  attrs: readonly HtmlAttribute[],
  counters: Counters,
): HtmlElementNode | undefined => {
  const src = attrs.find(([name]) => name.toLowerCase() === "src")?.[1];
  if (src === undefined) {
    dropElement(counters, "img", "缺少 src 的坏图");
    return undefined;
  }
  if (!isLocalUrl(src)) {
    dropElement(counters, "img", "外链图片（只保留 data: 或相对路径）");
    return undefined;
  }
  const cleaned = attrs.filter(([name, value]) => {
    if (name.toLowerCase() === "srcset" && !isLocalSrcset(value)) {
      stripAttribute(counters, "srcset", "外链 srcset");
      return false;
    }
    return true;
  });
  return { kind: "element", tag: node.tag, attrs: cleaned, children: [] };
};

/** The import preset's wholesale-drop + attribute strip; comments don't enter hosted content (foreign comments are the source document's editing residue, not content). */
const scrubbedOf = (node: HtmlNode, counters: Counters): HtmlNode | undefined => {
  if (node.kind !== "element") {
    if (node.kind === "text") return node;
    discard(counters, "注释", "注释不进托管正文");
    return undefined;
  }
  if (isDroppedNode(node, "import")) {
    dropElement(counters, node.tag, dropReasonOf(node));
    return undefined;
  }
  const attrs = stripAttributes(node, counters);
  if (node.tag === "img") return scrubImg(node, attrs, counters);
  const children = node.children.flatMap((child) => {
    const scrubbed = scrubbedOf(child, counters);
    return scrubbed === undefined ? [] : [scrubbed];
  });
  return { kind: "element", tag: node.tag, attrs, children };
};

/* ---------------------------- Semantic projection ---------------------------- */

/** The heading level that opens a new section. */
const SECTION_HEADING_TAGS: ReadonlySet<string> = new Set(["h1", "h2"]);

/** Top-level block keep-set: h3+ stays inside a section as a subheading. */
const KEPT_BLOCK_TAGS: ReadonlySet<string> = new Set([
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "ul",
  "ol",
  "dl",
  "table",
  "figure",
  "blockquote",
  "pre",
  "hr",
  "details",
]);

/** Inline keep-set: appearing at top level, accumulates into a `<p>` run. */
const KEPT_INLINE_TAGS: ReadonlySet<string> = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "br",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "i",
  "img",
  "ins",
  "kbd",
  "mark",
  "q",
  "rp",
  "rt",
  "s",
  "samp",
  "small",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
  "wbr",
]);

/** Structure tags: serve as skeleton only inside kept blocks (ul>li, table>tr); bare at top level they unroll as ordinary containers. */
const KEPT_STRUCT_TAGS: ReadonlySet<string> = new Set([
  "li",
  "dt",
  "dd",
  "caption",
  "colgroup",
  "col",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "figcaption",
  "summary",
]);

const KEPT_TAGS: ReadonlySet<string> = new Set([
  ...KEPT_BLOCK_TAGS,
  ...KEPT_INLINE_TAGS,
  ...KEPT_STRUCT_TAGS,
  "h1",
  "h2",
]);

/** Drawing semantics: the subtree drops whole, not even its text counts as content (text in decorative divs stays, but SVG coordinates aren't text). */
const DROP_SUBTREE_TAGS: ReadonlySet<string> = new Set(["svg", "math", "canvas", "map"]);

const elementOf = (
  tag: string,
  attrs: readonly HtmlAttribute[],
  children: readonly HtmlNode[],
): HtmlElementNode => ({ kind: "element", tag, attrs, children });

/** Whitespace inside inline containers (incl. `pre`) is content; a whitespace-only text node inside a block container is source-document indentation noise. */
const whitespaceContextOf = (tag: string): boolean => KEPT_INLINE_TAGS.has(tag) || tag === "pre";

const projectInner = (
  parentTag: string,
  children: readonly HtmlNode[],
  counters: Counters,
): HtmlNode[] => {
  const keepWhitespace = whitespaceContextOf(parentTag);
  const out: HtmlNode[] = [];
  for (const child of children) {
    if (child.kind === "text") {
      if (keepWhitespace || normalizeWhitespace(child.value) !== "") out.push(child);
      continue;
    }
    // The strip layer only leaves element/text: comment and doctype nodes can't reach here — `child` is always an element.
    /* v8 ignore next */
    if (child.kind !== "element") continue;
    const tag = child.tag;
    if (DROP_SUBTREE_TAGS.has(tag)) {
      dropElement(counters, tag, "绘图语义");
      continue;
    }
    if (KEPT_TAGS.has(tag)) {
      out.push(elementOf(tag, child.attrs, projectInner(tag, child.children, counters)));
      continue;
    }
    // A container outside the keep-set (span/div/font/center…): keep only the subtree; the shell itself has no semantics.
    out.push(...projectInner(tag, child.children, counters));
  }
  return out;
};

/** A run accumulates into `<p>`: splice in a new array — the run keeps accumulating, and `<p>`'s children can't be taken down by the same array being cleared. */
const flushRun = (run: HtmlNode[], out: HtmlNode[]): void => {
  if (run.length > 0) out.push(elementOf("p", [], run.splice(0)));
};

/** Trunk → block flow: containers outside the keep-set (div/section/article…) unroll in place, their children promoting to this level. */
const projectBlocks = (
  children: readonly HtmlNode[],
  out: HtmlNode[],
  counters: Counters,
): void => {
  const run: HtmlNode[] = [];
  for (const child of children) {
    if (child.kind === "text") {
      if (normalizeWhitespace(child.value) !== "") run.push(child);
      continue;
    }
    // Same as above: the strip layer only leaves element/text.
    /* v8 ignore next */
    if (child.kind !== "element") continue;
    const tag = child.tag;
    if (DROP_SUBTREE_TAGS.has(tag) || CHROME_TAGS.has(tag)) {
      dropElement(
        counters,
        tag,
        DROP_SUBTREE_TAGS.has(tag) ? "绘图语义" : "页面框架（导航/页眉/页脚/侧栏）",
      );
      continue;
    }
    if (SECTION_HEADING_TAGS.has(tag) || KEPT_BLOCK_TAGS.has(tag)) {
      flushRun(run, out);
      out.push(elementOf(tag, child.attrs, projectInner(tag, child.children, counters)));
      continue;
    }
    if (KEPT_INLINE_TAGS.has(tag)) {
      run.push(elementOf(tag, child.attrs, projectInner(tag, child.children, counters)));
      continue;
    }
    flushRun(run, out);
    projectBlocks(child.children, out, counters);
  }
  flushRun(run, out);
};

/* ---------------------------- Sectioning & headings ---------------------------- */

interface Draft {
  readonly heading: HtmlElementNode | undefined;
  readonly blocks: readonly HtmlNode[];
}

/** Section headings uniformly demote to `<h2>` (a document-level `<h1>` is unique — the title); text is normalized then rebuilt — nested markup doesn't enter headings. */
const sectionHeadingOf = (node: HtmlElementNode): HtmlElementNode =>
  elementOf("h2", [], [{ kind: "text", value: normalizeWhitespace(textContentOf(node)) }]);

const sectionsOf = (blocks: readonly HtmlNode[]): readonly Draft[] => {
  const drafts: Draft[] = [];
  let heading: HtmlElementNode | undefined;
  let current: HtmlNode[] = [];
  const close = (): void => {
    if (heading === undefined && current.length === 0) return;
    drafts.push({ heading, blocks: current });
    heading = undefined;
    current = [];
  };
  for (const block of blocks) {
    if (block.kind === "element" && SECTION_HEADING_TAGS.has(block.tag)) {
      close();
      heading = sectionHeadingOf(block);
      continue;
    }
    current.push(block);
  }
  close();
  return drafts;
};

const titleFromTag = (root: HtmlNode): string | undefined => {
  const title = firstElementOf(root, "title");
  if (title === undefined) return undefined;
  const text = normalizeWhitespace(textContentOf(title));
  return text === "" ? undefined : text;
};

/* ---------------------------- Assembly ---------------------------- */

const documentOf = (
  kind: DocKind,
  lang: string,
  title: string,
  article: HtmlElementNode,
): ParsedHtml => {
  const head = elementOf(
    "head",
    [],
    [
      elementOf("meta", [["charset", "utf-8"]], []),
      elementOf(
        "meta",
        [
          ["name", "viewport"],
          ["content", "width=device-width, initial-scale=1"],
        ],
        [],
      ),
      elementOf("title", [], [{ kind: "text", value: title }]),
    ],
  );
  const body =
    kind === "slides"
      ? elementOf("body", [], [article])
      : elementOf("body", [], [elementOf("main", [["class", "hr-layout"]], [article])]);
  const root: HtmlNode = {
    kind: "document",
    children: [
      { kind: "doctype", name: "html", publicId: "", systemId: "" },
      elementOf("html", [["lang", lang]], [head, body]),
    ],
  };
  return { root, diagnostics: [] };
};

const langOf = (root: HtmlNode): string => {
  const html = firstElementOf(root, "html");
  const lang = html === undefined ? "" : normalizeWhitespace(attributeOf(html, "lang") ?? "");
  return lang === "" ? "zh" : lang;
};

/**
 * Refuse conversion when the input is already a hosted document (`classifyDocument` says managed):
 * re-importing would rewrite all ids and kill every existing annotation anchor. `normalizable` (has
 * `<article>` but lacks legal ids) is not in this class — a foreign web page happening to contain one
 * `<article>` is normal; that document belongs to import.
 */
export const importForeign = (html: string, options: ImportOptions = {}): ImportResult => {
  const parsed = parseHtml(html);
  if (classifyDocument(parsed).cls === "managed") {
    throw new HrError(
      "invalid_input",
      "文档已是托管文档（<article> 已带合法 data-hr-id），hr import 只用于普通 HTML",
    );
  }
  const counters: Counters = { removedElements: 0, strippedAttributes: 0, discarded: new Map() };
  const trunk = trunkOf(parsed.root);
  if (trunk.node !== undefined) {
    recordOutsideTrunk(parsed.root, trunk.node, trunkPathOf(parsed.root, trunk.node), counters);
  }
  const children = trunk.node === undefined ? [] : trunk.node.children;
  const scrubbed = children.flatMap((child) => {
    const kept = scrubbedOf(child, counters);
    return kept === undefined ? [] : [kept];
  });
  const blocks: HtmlNode[] = [];
  projectBlocks(scrubbed, blocks, counters);

  let title = options.title;
  let titleSource: ImportReport["titleSource"] = "option";
  if (title === undefined) {
    title = titleFromTag(parsed.root);
    titleSource = "title";
  }
  const firstH1 = blocks.find(
    (block): block is HtmlElementNode => block.kind === "element" && block.tag === "h1",
  );
  if (title === undefined) {
    titleSource = "h1";
    title = firstH1 === undefined ? undefined : normalizeWhitespace(textContentOf(firstH1));
  }
  if (title === undefined || title === "") {
    title = "未命名";
    titleSource = "fallback";
  }
  // Eat the first h1 from the block flow when it matches the chosen title text (whoever supplied the title): the document h1 and first section h2 are the same text —
  // a repeat isn't information.
  const flow =
    firstH1 !== undefined && normalizeWhitespace(textContentOf(firstH1)) === title
      ? blocks.filter((block) => block !== firstH1)
      : blocks;
  const drafts = sectionsOf(flow);
  const kind = options.kind ?? DEFAULT_DOC_KIND;

  const article = elementOf(
    "article",
    [
      ["data-hr-id", "root"],
      [KIND_ATTRIBUTE, kind],
    ],
    [
      elementOf("h1", [], [{ kind: "text", value: title }]),
      ...drafts.map((draft) =>
        elementOf(
          "section",
          [],
          draft.heading === undefined ? draft.blocks : [draft.heading, ...draft.blocks],
        ),
      ),
    ],
  );
  const injected = injectNodeIds(documentOf(kind, langOf(parsed.root), title, article));

  // Product self-verification: must be managed with zero error-level diagnostics. Failing it is import's own bug — don't land and don't return a half-product.
  // The structure is hand-assembled by this file (a single article with a legal id, no duplicate ids), so the failure branch is only reachable through a code defect —
  // but it would rather kill by mistake than hand out a defective product, so it stays.
  const classification = classifyDocument(injected.parsed);
  const errors = [
    ...validateDocument(injected.parsed),
    ...checkLayout(injected.parsed.root),
  ].filter((diagnostic) => diagnostic.severity === "error");
  /* v8 ignore start */
  if (classification.cls !== "managed" || errors.length > 0) {
    const detail = errors
      .map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`)
      .join("；");
    throw new HrError(
      "invalid_document",
      `导入产物未通过托管校验（${classification.cls}${detail === "" ? "" : `；${detail}`}）`,
    );
  }
  /* v8 ignore stop */

  return {
    html: serializeHtml(injected.parsed),
    report: {
      kind,
      title,
      titleSource,
      trunk: trunk.how,
      trunkTag: trunk.how === "largest" ? trunk.tag : undefined,
      sections: drafts.length,
      removedElements: counters.removedElements,
      strippedAttributes: counters.strippedAttributes,
      discarded: [...counters.discarded.values()],
    },
  };
};
