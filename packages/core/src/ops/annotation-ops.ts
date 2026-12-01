// This layer: annotation-landing orchestration (read → modify meta → snapshot → atomic write → prune); doesn't parse HTML, no validation.
// All write paths share patch's same undo snapshot chain, with a single `writeAtomic` site.

import {
  readAnnotations,
  writeAnnotations,
  type Annotation,
  type TextAnchor,
} from "../annotations";
import { annotationIdOf, NOTE_LIMIT, normalizeAnchor } from "../annotations/model";
import { HrError } from "../hr-error";
import { writeAtomic } from "../io/atomic";
import { decodeUtf8, encodeUtf8, readBytes } from "../io/bytes";
import type { PatchOptions, PatchTargetInput } from "../io/contracts";
import { sha256Hex } from "../io/digest";
import { pruneSnapshots, writeSnapshot } from "../io/history";
import { runLocked } from "../io/lock";
import { historyDirOf, resolveTarget, type ResolvedTarget } from "../io/paths";
import type { PatchDeps } from "../io/ports";
import { REVISION_CHARS } from "../server/revision";

export interface AddAnnotationInput extends PatchTargetInput {
  readonly nodeId: string;
  readonly anchor: TextAnchor;
  readonly note: string;
}

export interface AnnotationWriteResult {
  readonly annotation: Annotation;
  readonly revision: string;
  readonly historyPath: string;
  changed: true;
}

function fail(message: string): never {
  throw new HrError("invalid_payload", message);
}

const newAnnotationOf = (
  input: AddAnnotationInput,
  now: string,
  current: readonly Annotation[],
): Annotation => {
  const normalized = normalizeAnchor(input.anchor);
  if (normalized === undefined) fail("anchor.exact 缺失");
  const anchor = normalized.anchor;
  if (input.nodeId === "") fail("nodeId 不能为空");
  if (anchor.exact === "") fail("anchor.exact 不能为空");
  // The length cap is truncated by `normalizeAnchor` (`clipped`); not re-judged here.
  if (input.note.length > NOTE_LIMIT) fail(`note 超过 ${String(NOTE_LIMIT)} 字符`);
  // Seed = note + the block's existing annotation count + the document's total count (all pure inputs): two annotations in the same millisecond with the same text still reliably get two ids.
  const salt = [
    input.note,
    String(current.filter((item) => item.nodeId === input.nodeId).length),
    String(current.length),
  ].join("\u0000");
  return {
    id: annotationIdOf({ nodeId: input.nodeId, anchor, createdAt: now, salt }),
    nodeId: input.nodeId,
    anchor,
    note: input.note,
    status: "pending",
    createdAt: now,
  };
};

const rewriteOf = (html: string, next: readonly Annotation[]): string =>
  writeAnnotations(html, next);

/** The single read → modify → write-back template; a `mutate` throw means "unchanged, don't land". */
const writeWith = async (
  target: ResolvedTarget,
  deps: PatchDeps,
  mutate: (html: string) => { readonly next: readonly Annotation[]; readonly added: Annotation },
): Promise<AnnotationWriteResult> => {
  const before = await readBytes(deps.fs, target.realPath);
  const html = decodeUtf8(before, target.realPath);
  const { next, added } = mutate(html);
  const historyPath = await writeSnapshot(
    { dir: historyDirOf(target), workspace: target.workspace, data: before },
    deps,
  );
  const bytes = encodeUtf8(rewriteOf(html, next));
  await writeAtomic({ path: target.realPath, workspace: target.workspace, data: bytes }, deps);
  await pruneSnapshots(deps, historyDirOf(target));
  return {
    annotation: added,
    revision: sha256Hex(bytes).slice(0, REVISION_CHARS),
    historyPath,
    changed: true,
  };
};

/** Add one annotation: one atomic write + one snapshot. */
export const addAnnotation = async (
  input: AddAnnotationInput,
  deps: PatchDeps,
  options: PatchOptions = {},
): Promise<AnnotationWriteResult> => {
  const target = await resolveTarget({ workspace: input.workspace, file: input.file }, deps.fs);
  return runLocked(target, deps, options, async () => {
    const result = await writeWith(target, deps, (html) => {
      const current = readAnnotations(html).annotations;
      const added = newAnnotationOf(input, deps.clock.now().toISOString(), current);
      return { next: [...current, added], added };
    });
    return result;
  });
};

const replacedOf = (
  current: readonly Annotation[],
  id: string,
  patch: (item: Annotation) => Annotation,
): { readonly next: readonly Annotation[]; readonly added: Annotation } => {
  const hit = current.find((item) => item.id === id);
  if (hit === undefined) throw new HrError("not_found", `批注不存在：${id}`);
  const added = patch(hit);
  return { next: current.map((item) => (item.id === id ? added : item)), added };
};

export interface ResolveInput extends PatchTargetInput {
  readonly id: string;
  readonly resolutionNote?: string;
}

const resolvedPatch =
  (now: string, resolutionNote: string | undefined) =>
  (item: Annotation): Annotation => ({
    ...item,
    status: "resolved",
    resolvedAt: now,
    ...(resolutionNote === undefined ? {} : { resolutionNote }),
  });

export const resolveAnnotation = async (
  input: ResolveInput,
  deps: PatchDeps,
  options: PatchOptions = {},
): Promise<AnnotationWriteResult> => {
  const target = await resolveTarget({ workspace: input.workspace, file: input.file }, deps.fs);
  return runLocked(target, deps, options, async () => {
    const patch = resolvedPatch(deps.clock.now().toISOString(), input.resolutionNote);
    return await writeWith(target, deps, (html) =>
      replacedOf(readAnnotations(html).annotations, input.id, patch),
    );
  });
};

export const reopenAnnotation = async (
  input: Omit<ResolveInput, "resolutionNote">,
  deps: PatchDeps,
  options: PatchOptions = {},
): Promise<AnnotationWriteResult> => {
  const target = await resolveTarget({ workspace: input.workspace, file: input.file }, deps.fs);
  return runLocked(target, deps, options, async () =>
    writeWith(target, deps, (html) =>
      replacedOf(readAnnotations(html).annotations, input.id, (item) => ({
        ...item,
        status: "pending",
      })),
    ),
  );
};

export interface ListResult {
  readonly annotations: readonly Annotation[];
  readonly diagnostics: readonly string[];
}

export const listAnnotations = async (
  input: PatchTargetInput,
  deps: PatchDeps,
): Promise<ListResult> => {
  const target = await resolveTarget(input, deps.fs);
  const html = decodeUtf8(await readBytes(deps.fs, target.realPath), target.realPath);
  const read = readAnnotations(html);
  return { annotations: read.annotations, diagnostics: read.diagnostics };
};
