// This layer: annotation/revert handlers; only produces `Reply`/`Written`, doesn't touch sockets.

import { z } from "zod";

import type { ResolvedTarget } from "../io/paths";
import { diffText, resolveAnchor, type Annotation, type TextAnchor } from "../annotations";
import { HrError } from "../hr-error";
import { jsonObject } from "../schema";
import type { DocumentModel } from "../model/constants";
import { addAnnotation, listAnnotations, resolveAnnotation } from "../ops/annotation-ops";
import { revertLast } from "../ops/revert-op";
import { blockBasisOf, flattenOf, markedModelOf, modelOf } from "./annotation-basis";
import { integer, optionalString, parseBody, requiredString } from "./body";
import type { AnnotationDiffBody, Reply } from "./contracts";
import { busy, jsonReply, targetOf, type HandlerContext, type Written } from "./handlers";
import { revisionOf } from "./revision";

const bytesOf = (ctx: HandlerContext, target: ResolvedTarget): Promise<Uint8Array> =>
  ctx.deps.fs.readFile(target.realPath);

/**
 * Anchor resolution's "document side": failure is a value, not an exception — judged **by the annotation's own block**.
 *
 * Text domain (D93): both annotation views share one whitespace-insensitive
 * matching rule — `anchor.exact`/`prefix`/`suffix` and the haystack compare in
 * the collapsed domain where every run of the model's `\s` counts as a single
 * space (`matchAnchorInCollapsed` via `resolveAnchor` here, via `docRelocatorOf`
 * in the sidecar view). The model's `node.text` is already collapsed+trimmed,
 * so running the same matcher over it is literally the same operation. D97:
 * `<br>`/block-enter boundaries are OPTIONAL whitespace — the needle may
 * consume or skip them — and each side learns them its own way: the body
 * domain via `bodyMapOf`'s `breaks`, this view via `boundaryMarks` recorded
 * while the model was derived, so an `exact` spelled either way reads the
 * same on both sides. What stays different is scope: this view still judges
 * only the annotation's own block — an `exact` found elsewhere in the body
 * reads lost here by design.
 */
const lostOf = (
  model: DocumentModel,
  annotations: readonly Annotation[],
  boundaryMarks: ReadonlyMap<DocumentModel, readonly number[]>,
): readonly string[] => {
  const nodes = flattenOf(model);
  const ids = nodes.map((node) => node.id);
  return annotations
    .filter((annotation) => {
      // Block gone → `text` is empty (the natural `join` result), and `resolveAnchor` uses `nodeIds` to judge `orphaned`;
      // block present → match against **only this block's** text — the same sentence appearing elsewhere can't resurrect it.
      // (Duplicate ids join their texts; marks rebase onto the joined offsets.)
      const fragments = nodes.filter((node) => node.id === annotation.nodeId);
      const optional: number[] = [];
      let offset = 0;
      for (const node of fragments) {
        // eslint-disable-next-line @typescript-eslint/non-nullable-type-assertion-style -- `!` is banned repo-wide; `as` is the sanctioned narrowing — `exitDraft` marks every node it freezes.
        for (const mark of boundaryMarks.get(node) as readonly number[]) {
          optional.push(mark + offset);
        }
        offset += node.text.length;
      }
      return !resolveAnchor(annotation, {
        text: fragments.map((node) => node.text).join(""),
        nodeIds: ids,
        optional,
      }).ok;
    })
    .map((annotation) => annotation.id);
};

export const annotationsReply = async (ctx: HandlerContext, docId: string): Promise<Reply> => {
  const target = await targetOf(ctx, docId);
  const bytes = await bytesOf(ctx, target);
  const listed = await listAnnotations({ workspace: ctx.workspace, file: docId }, ctx.deps);
  return jsonReply(200, {
    revision: revisionOf(bytes),
    annotations: listed.annotations,
    lost: (() => {
      const marked = markedModelOf(bytes, target.realPath);
      return lostOf(marked.model, listed.annotations, marked.boundaryMarks);
    })(),
    diagnostics: listed.diagnostics,
  });
};

const anchorBody = z.object({
  exact: requiredString,
  prefix: z.string().catch(""),
  suffix: z.string().catch(""),
  start: integer,
});

const addBody = z.object({ nodeId: requiredString, note: optionalString });

/** A missing `anchor` is a payload-shape error (`invalid_payload`); a wrong field inside `anchor` is the request error. */
const anchorOf = (raw: unknown): TextAnchor => {
  if (!jsonObject.safeParse(raw).success) throw new HrError("invalid_payload", "anchor 缺失");
  return parseBody(anchorBody, raw);
};

export const annotationAddReply = async (
  ctx: HandlerContext,
  docId: string,
  body: Readonly<Record<string, unknown>>,
  lockMs: number,
): Promise<Written> => {
  const target = await targetOf(ctx, docId);
  const { nodeId, note } = parseBody(addBody, body);
  const anchor = anchorOf(body["anchor"]);
  // Same gate as patch/style: foreign/non-derivable documents are refused before lock and write —
  // `addAnnotation` itself doesn't judge classification and would write hr-meta into a foreign document with a 201.
  modelOf(await bytesOf(ctx, target), target.realPath);
  const result = await busy(() =>
    addAnnotation(
      { workspace: ctx.workspace, file: docId, nodeId, anchor, note: note ?? "" },
      ctx.deps,
      { lockTimeoutMs: lockMs },
    ),
  );
  return {
    reply: jsonReply(201, { id: result.annotation.id, revision: result.revision }),
    target,
    revision: result.revision,
    changed: true,
    changedNodes: [],
  };
};

/** One route segment + one body suffice: `anId` and `docId` are bundled to avoid 5 positional params (max-params: 4). */
export interface DocAnId {
  readonly docId: string;
  readonly anId: string;
}

const resolveBody = z.object({ resolutionNote: optionalString });

export const annotationResolveReply = async (
  ctx: HandlerContext,
  ids: DocAnId,
  body: Readonly<Record<string, unknown>>,
  lockMs: number,
): Promise<Written> => {
  const target = await targetOf(ctx, ids.docId);
  const { resolutionNote } = parseBody(resolveBody, body);
  const result = await busy(() =>
    resolveAnnotation(
      {
        workspace: ctx.workspace,
        file: ids.docId,
        id: ids.anId,
        ...(resolutionNote === undefined ? {} : { resolutionNote }),
      },
      ctx.deps,
      { lockTimeoutMs: lockMs },
    ),
  );
  return {
    reply: jsonReply(200, { revision: result.revision }),
    target,
    revision: result.revision,
    changed: true,
    changedNodes: [],
  };
};

export const undoReply = async (
  ctx: HandlerContext,
  docId: string,
  lockMs: number,
): Promise<Written> => {
  const target = await targetOf(ctx, docId);
  // The error-code mapping (`undo_unavailable` → `nothing_to_undo`) is defined once, inside `revertLast`.
  await busy(() =>
    revertLast({ workspace: ctx.workspace, file: docId }, ctx.deps, { lockTimeoutMs: lockMs }),
  );
  const after = await bytesOf(ctx, target);
  return {
    reply: jsonReply(200, { revision: revisionOf(after) }),
    target,
    revision: revisionOf(after),
    changed: true,
    changedNodes: [],
  };
};

/** `GET /api/doc/<docId>/notes/<anId>/diff`: the diff is computed server-side; the browser only renders chunks. */
export const annotationDiffReply = async (ctx: HandlerContext, ids: DocAnId): Promise<Reply> => {
  const target = await targetOf(ctx, ids.docId);
  const bytes = await bytesOf(ctx, target);
  const listed = await listAnnotations({ workspace: ctx.workspace, file: ids.docId }, ctx.deps);
  const annotation = listed.annotations.find((item) => item.id === ids.anId);
  if (annotation === undefined) throw new HrError("not_found", `批注不存在：${ids.anId}`);
  // Diff granularity is **the annotation's own block**, not the whole document (whole-document would give two annotations the same result).
  const model = modelOf(bytes, target.realPath);
  const basis = await blockBasisOf(ctx, target, model, annotation.nodeId);
  const diff = diffText(basis.before, basis.after);
  const body: AnnotationDiffBody = {
    revision: revisionOf(bytes),
    // After re-identification the response's `nodeId` must be the real id in the current document (otherwise the frontend can't mark the block).
    nodeId: basis.nodeId,
    before: basis.before,
    after: basis.after,
    chunks: diff.chunks,
    degraded: diff.degraded || basis.reason !== undefined,
    ...(basis.degradedReason === undefined ? {} : { degradedReason: basis.degradedReason }),
  };
  return jsonReply(200, body);
};
