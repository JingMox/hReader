// This layer: truncating serialized output at element boundaries by a byte cap (closing tags re-supplied, cut by code point); doesn't modify the tree, doesn't judge visibility.

import { HrError } from "../../hr-error";
import { type HtmlElementNode, type HtmlNode, VOID_TAGS } from "../../html/constants";
import { serializeHtml } from "../../html/serialize";

const encoder = new TextEncoder();

/** Serialize once, measure once: cost is on the order of output bytes — no "re-measure the whole string repeatedly". */
const utf8Length = (text: string): number => encoder.encode(text).length;

interface Fitted {
  readonly html: string;
  readonly truncated: boolean;
  /** Number of nodes that entered the output whole (a text node whose content is cut in half counts too). */
  readonly keptNodes: number;
  /** Byte count of full serialization; independent of output, diagnostics only. */
  readonly originalBytes: number;
}

const serializeNode = (node: HtmlNode): string => serializeHtml({ root: node, diagnostics: [] });

const shallowOf = (node: HtmlElementNode): HtmlElementNode => ({
  kind: "element",
  tag: node.tag,
  attrs: node.attrs,
  children: [],
});

/** The open tag reuses the serializer (there's only one copy of the escaping rules): an empty-subtree result minus its close tag is the open tag. */
const startTagOf = (node: HtmlElementNode): string => {
  const text = serializeNode(shallowOf(node));
  return VOID_TAGS.has(node.tag) ? text : text.slice(0, text.length - (node.tag.length + 3));
};

type Task =
  | { readonly kind: "open"; readonly node: HtmlElementNode }
  | { readonly kind: "close"; readonly text: string }
  | { readonly kind: "leaf"; readonly node: HtmlNode };

interface Emitter {
  readonly chunks: string[];
  used: number;
  /** Bytes of close tags already queued but not yet written: reserve room for them so they don't push output over the cap. */
  reserved: number;
}

const fits = (emitter: Emitter, text: string, limit: number): boolean => {
  const size = utf8Length(text);
  if (emitter.used + size + emitter.reserved > limit) {
    return false;
  }
  emitter.chunks.push(text);
  emitter.used += size;
  return true;
};

/** When text doesn't fit, take a code-point prefix: binary probe that never splits surrogate pairs or combining sequences; returns the byte count too. */
const prefixThatFits = (value: string, budget: number): { text: string; bytes: number } => {
  const units = Array.from(value);
  let low = 0;
  let high = units.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = serializeNode({ kind: "text", value: units.slice(0, middle).join("") });
    if (utf8Length(candidate) <= budget) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  const serialized = serializeNode({ kind: "text", value: units.slice(0, low).join("") });
  return { text: serialized, bytes: utf8Length(serialized) };
};

/** An element's children must be sub-divisible: squashing to a leaf would get a large subtree judged "doesn't fit" wholesale and dropped. */
const loadChildren = (source: readonly HtmlNode[], tasks: Task[]): void => {
  for (const child of [...source].reverse()) {
    tasks.push(
      child.kind === "element" ? { kind: "open", node: child } : { kind: "leaf", node: child },
    );
  }
};

/** An element's close tag is queued before being written: its bytes are deducted from the budget up front. */
const queueClose = (node: HtmlElementNode, emitter: Emitter, tasks: Task[]): void => {
  const text = `</${node.tag}>`;
  emitter.reserved += utf8Length(text);
  tasks.push({ kind: "close", text });
};

const openElement = (
  node: HtmlElementNode,
  emitter: Emitter,
  tasks: Task[],
  limit: number,
): boolean => {
  if (!fits(emitter, startTagOf(node), limit)) {
    return false;
  }
  if (!VOID_TAGS.has(node.tag)) {
    queueClose(node, emitter, tasks);
    loadChildren(node.children, tasks);
  }
  return true;
};

/** Text may take a prefix only (`partial` still counts as truncated); comments/doctype are atomic units — dropped whole when they don't fit. */
type LeafOutcome = "full" | "partial" | "none";

const openLeaf = (node: HtmlNode, emitter: Emitter, limit: number): LeafOutcome => {
  if (fits(emitter, serializeNode(node), limit)) {
    return "full";
  }
  if (node.kind !== "text") {
    return "none";
  }
  const budget = limit - emitter.used - emitter.reserved;
  const prefix = budget > 0 ? prefixThatFits(node.value, budget) : { text: "", bytes: 0 };
  if (prefix.text === "") {
    return "none";
  }
  emitter.chunks.push(prefix.text);
  emitter.used += prefix.bytes;
  return "partial";
};

const flushClose = (text: string, emitter: Emitter): void => {
  const size = utf8Length(text);
  emitter.reserved -= size;
  emitter.chunks.push(text);
  emitter.used += size;
};

/** The target's own minimum viable bytes: open tag + close tag (a void element has only the open tag). */
const minimumBytes = (node: HtmlElementNode): number =>
  VOID_TAGS.has(node.tag)
    ? utf8Length(startTagOf(node))
    : utf8Length(startTagOf(node)) + utf8Length(`</${node.tag}>`);

const assertMinimum = (node: HtmlElementNode, limit: number): void => {
  const minimum = minimumBytes(node);
  if (limit < minimum) {
    throw new HrError(
      "invalid_max_bytes",
      `maxBytes 过小：<${node.tag}> 至少需要 ${String(minimum)} 字节，收到 ${String(limit)}`,
    );
  }
};

export const fitSubtree = (node: HtmlElementNode, limit: number): Fitted => {
  assertMinimum(node, limit);
  const originalBytes = utf8Length(serializeNode(node));
  const emitter: Emitter = { chunks: [], used: 0, reserved: 0 };
  const tasks: Task[] = [{ kind: "open", node }];
  let keptNodes = 0;
  let truncated = false;
  for (;;) {
    const task = tasks.pop();
    if (task === undefined) {
      break;
    }
    if (task.kind === "close") {
      flushClose(task.text, emitter);
      continue;
    }
    if (truncated) {
      continue;
    }
    if (task.kind === "open") {
      if (!openElement(task.node, emitter, tasks, limit)) {
        truncated = true;
        continue;
      }
      keptNodes += 1;
      continue;
    }
    const outcome = openLeaf(task.node, emitter, limit);
    if (outcome === "none") {
      truncated = true;
      continue;
    }
    keptNodes += 1;
    if (outcome === "partial") {
      truncated = true;
    }
  }
  return { html: emitter.chunks.join(""), truncated, keptNodes, originalBytes };
};
