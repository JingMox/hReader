// This layer owns: reading/writing the `annotations` payload inside `<script id="hr-meta">`;
// pure functions: string in, string out, no IO, no clock. Writing back only **splices source ranges** — not one byte of the body moves.

import { parseHtml } from "../html/parse";
import { spanOf } from "../html/span";
import type { HtmlElementNode, HtmlNode } from "../html/constants";
import { META_SCRIPT_ID } from "../html/constants";
import { attributeOf } from "../model/attrs";
import { jsonArray, jsonObject, parseJson } from "../schema";
import { insertMeta } from "./meta-insert";
import { parseAnnotationOf, unknownFieldsOf, type Annotation } from "./model";

export interface ReadResult {
  readonly annotations: readonly Annotation[];
  /** Each item is a **human-readable** diagnostic: callers display them directly without assembling their own. */
  readonly diagnostics: readonly string[];
}

const isMetaScript = (node: HtmlNode): node is HtmlElementNode =>
  node.kind === "element" && node.tag === "script" && attributeOf(node, "id") === META_SCRIPT_ID;

const childrenOf = (node: HtmlNode): readonly HtmlNode[] =>
  node.kind === "element" || node.kind === "document" ? node.children : [];

const metaScriptOf = (root: HtmlNode): HtmlElementNode | undefined => {
  // Breadth-first: the script is identified by `id` alone (the native HTML attribute), same convention as `html/parse.ts`.
  const queue: HtmlNode[] = [root];
  while (queue.length > 0) {
    // `splice` takes the whole batch at once (no `shift()` + `undefined` checks): only real nodes ever get queued.
    for (const node of queue.splice(0)) {
      if (isMetaScript(node)) return node;
      queue.push(...childrenOf(node));
    }
  }
  return undefined;
};

/** All three dirty-meta fallbacks live here: not JSON / not an object / `annotations` not an array → empty + one diagnostic. */
export const readAnnotations = (html: string): ReadResult => {
  const parsed = parseHtml(html, { locations: true });
  const script = metaScriptOf(parsed.root);
  const scriptSpan = spanOf(script);
  if (scriptSpan === null) return { annotations: [], diagnostics: [] };
  const payload = jsonObject.safeParse(
    parseJson(html.slice(scriptSpan.innerStart, scriptSpan.innerEnd).trim()),
  );
  if (!payload.success) {
    return { annotations: [], diagnostics: ["hr-meta 不是合法 JSON 对象，按空批注处理"] };
  }
  const list = jsonArray.safeParse(payload.data["annotations"]);
  if (!list.success) {
    return { annotations: [], diagnostics: ["hr-meta.annotations 不是数组，按空批注处理"] };
  }
  const raw = list.data;
  const annotations: Annotation[] = [];
  const diagnostics: string[] = [];
  const unknown = new Set<string>();
  raw.forEach((item, index) => {
    for (const key of unknownFieldsOf(item)) unknown.add(key);
    const outcome = parseAnnotationOf(item, index);
    if (typeof outcome === "string") diagnostics.push(outcome);
    else {
      annotations.push(outcome.annotation);
      diagnostics.push(...outcome.diagnostics);
    }
  });
  if (unknown.size > 0) {
    // Report just one line: per-field spam would drown the real errors.
    diagnostics.push(`hr-meta 含未知字段：${[...unknown].join(", ")}（已忽略）`);
  }
  return { annotations, diagnostics };
};

const escapeJsonForScript = (json: string): string => json.replaceAll("</", "<\\/");

const annotationJson = (annotation: Annotation): string =>
  JSON.stringify({
    id: annotation.id,
    nodeId: annotation.nodeId,
    anchor: {
      exact: annotation.anchor.exact,
      prefix: annotation.anchor.prefix,
      suffix: annotation.anchor.suffix,
      start: annotation.anchor.start,
    },
    note: annotation.note,
    status: annotation.status,
    createdAt: annotation.createdAt,
    ...(annotation.resolvedAt === undefined ? {} : { resolvedAt: annotation.resolvedAt }),
    ...(annotation.resolutionNote === undefined
      ? {}
      : { resolutionNote: annotation.resolutionNote }),
  });

/** Fixed field order + no CJK escaping: the same annotation produces the same bytes in two writes (easier diff/audit). */
const payloadOf = (annotations: readonly Annotation[]): string =>
  `{"version":1,"annotations":[${annotations.map(annotationJson).join(",")}]}`;

const scriptOf = (body: string): string =>
  `<script id="${META_SCRIPT_ID}" type="application/json">${escapeJsonForScript(body)}</script>`;

/**
 * Write-back: when a meta script exists only its **content range** is replaced; otherwise it is handed
 * to `insertMeta` (literal text before `</body>` doesn't count as an anchor). All other bytes are
 * preserved — "the body doesn't move" rests entirely on this.
 */
export const writeAnnotations = (html: string, annotations: readonly Annotation[]): string => {
  const parsed = parseHtml(html, { locations: true });
  const script = metaScriptOf(parsed.root);
  const body = payloadOf(annotations);
  const scriptSpan = spanOf(script);
  if (scriptSpan === null || scriptSpan.end <= scriptSpan.start) {
    return insertMeta(html, scriptOf(body));
  }
  return (
    html.slice(0, scriptSpan.innerStart) +
    escapeJsonForScript(body) +
    html.slice(scriptSpan.innerEnd)
  );
};
