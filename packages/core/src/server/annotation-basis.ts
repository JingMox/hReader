// This layer: the annotation diff's "where is this block" — block text, pre-order slot, snapshot base version and re-identification.
// Only answers position and base version — no response assembly, no error mapping (responses are in `annotation-replies.ts`).

import { join } from "node:path";

import { decodeUtf8 } from "../io/bytes";
import { latestOf, listSnapshots } from "../io/history";
import { historyDirOf } from "../io/paths";
import type { ResolvedTarget } from "../io/paths";
import { parseHtml } from "../html/parse";
import type { DocumentModel } from "../model/constants";
import { toMarkedModel } from "../model/derive";
import type { MarkedModel } from "../model/derive";
import type { HandlerContext } from "./handlers";

export const markedModelOf = (bytes: Uint8Array, label: string): MarkedModel =>
  toMarkedModel(parseHtml(decodeUtf8(bytes, label)));

export const modelOf = (bytes: Uint8Array, label: string): DocumentModel =>
  markedModelOf(bytes, label).model;

/** A model node + its nesting depth (root = 0). */
interface FlatNode {
  readonly node: DocumentModel;
  readonly depth: number;
}

const flattenWithDepthOf = (model: DocumentModel): readonly FlatNode[] => {
  const nodes: FlatNode[] = [];
  const stack: FlatNode[] = [{ node: model, depth: 0 }];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    nodes.push(item);
    // Pre-order = document order: children push onto the stack in reverse — that's what makes "same position" meaningful (position fallback).
    // `depth` is the other half of the same fallback: comparing only tags would mis-match a "nested li" to "another list's top-level li" (same-type P1).
    const children = item.node.children;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child !== undefined) stack.push({ node: child, depth: item.depth + 1 });
    }
  }
  return nodes;
};

export const flattenOf = (model: DocumentModel): readonly DocumentModel[] =>
  flattenWithDepthOf(model).map((item) => item.node);

/** This block's text in the model; block missing → `undefined` (an empty block and "block gone" must stay distinct). */
const blockTextOf = (model: DocumentModel, nodeId: string): string | undefined => {
  const nodes = flattenOf(model).filter((node) => node.id === nodeId);
  return nodes.length === 0 ? undefined : nodes.map((node) => node.text).join("\n");
};

/** "Same slot" in snapshot vs current document: pre-order position + same tag + same nesting depth (missing any one means "block gone"). */
const sameSlotAs = (previous: FlatNode, slot: FlatNode | undefined): slot is FlatNode =>
  slot?.node.tag === previous.node.tag && slot.depth === previous.depth;

type ReidentifyReason = "block_reidentified" | "block_missing";

interface BlockBasis {
  readonly before: string;
  readonly after: string;
  /**
   * Three semantic tiers. These two fields don't go on the wire — they're **core-internal re-identification
   * criteria** only:
   * - hit: `nodeId` = hit id, `originNodeId` omitted (old == new; supplying it is noise);
   * - re-identified: `nodeId` = the block's real id in the current document (the old id was usually swapped
   *   by patch), `originNodeId` = the old id in the annotation record — internally distinguishes "same
   *   block, new id" from "another block took the slot";
   * - `block_missing`: `nodeId` and `originNodeId` both equal the old id.
   */
  readonly nodeId: string;
  readonly originNodeId?: string;
  /** Not copy — the driving input of `degraded`: whenever it appears, the response must declare degradation. */
  readonly reason?: ReidentifyReason;
  /** Human copy: the frontend displays it verbatim, no code-table translation. */
  readonly degradedReason?: string;
}

/** Direct hit: use the base version when available; without a base in history it's still this annotation's own block — report missing only (`originNodeId` same value). */
const hitBasisOf = (nodeId: string, after: string, before: string | undefined): BlockBasis =>
  before === undefined
    ? {
        before: "",
        after,
        nodeId,
        originNodeId: nodeId,
        reason: "block_missing",
        degradedReason: "历史里找不到该块",
      }
    : { before, after, nodeId };

/**
 * Why "re-identification" is needed: `replace` keeps the **fragment root**'s id, but ids inside the
 * fragment subtree are recomputed by `injectNodeIds` from "tag + sibling ordinal + text prefix + path
 * digest"; an annotation anchored inside the subtree (or hidden in text outside the fragment) may point
 * at an id no longer on disk. Hence three tiers: `nodeId` hit → normal; missed but the same block in the
 * snapshot sits at the same model pre-order position, same tag, same nesting depth → re-identify by
 * position (declare degraded); neither → block is gone (declare degraded). Identity is **not** feigned.
 */
export const blockBasisOf = async (
  ctx: HandlerContext,
  target: ResolvedTarget,
  current: DocumentModel,
  nodeId: string,
): Promise<BlockBasis> => {
  const direct = blockTextOf(current, nodeId);
  const dir = historyDirOf(target);
  const snapshots = await listSnapshots(ctx.deps, dir);
  const latest = latestOf(snapshots);
  if (latest === undefined) {
    // No snapshot in the workspace yet: the block still exists in the current document → no base to compare — count the whole block as new (not degraded);
    // if the block is gone too → both texts are empty strings, but **not "no change"**: `degraded:false` would read as
    // "character-level compare, two versions identical", while the truth is the block was lost (see annotations-diff-basis.test.ts).
    return direct === undefined
      ? {
          before: "",
          after: "",
          nodeId,
          originNodeId: nodeId,
          reason: "block_missing",
          degradedReason: "历史与当前文档都找不到该块",
        }
      : { before: "", after: direct, nodeId };
  }
  const latestModel = modelOf(
    await ctx.deps.fs.readFile(join(dir, latest.name)),
    `${target.realPath}#${latest.name}`,
  );
  if (direct === undefined) {
    return await reidentifyOf(ctx, target, { current, latestModel, nodeId, snapshots });
  }
  return hitBasisOf(nodeId, direct, blockTextOf(latestModel, nodeId));
};

/** When the ID was rebuilt, find "the same block" by pre-order slot (position + tag + depth); if no same-slot substitute exists, honestly report missing. */
interface ReidentifyArgs {
  readonly current: DocumentModel;
  readonly latestModel: DocumentModel;
  readonly nodeId: string;
  readonly snapshots: Awaited<ReturnType<typeof listSnapshots>>;
}

/** This block's base text in the snapshot: if it was modified in place use the snapshot's new text, otherwise the old. */
const beforeOfSlot = (previous: FlatNode, latestSlot: FlatNode | undefined): string =>
  sameSlotAs(previous, latestSlot) ? latestSlot.node.text : previous.node.text;

/** Two tiers for a same-slot candidate: same position + same tag + same depth in the current document → re-identified; otherwise the block is gone. */
const slotBasisOf = (
  previous: FlatNode,
  latestSlot: FlatNode | undefined,
  replacement: FlatNode | undefined,
  originNodeId: string,
): BlockBasis =>
  sameSlotAs(previous, replacement)
    ? {
        before: beforeOfSlot(previous, latestSlot),
        after: replacement.node.text,
        // The ID changed after re-identification: `nodeId` gets the real id in the current document; the old id can only serve as `originNodeId`.
        nodeId: replacement.node.id,
        originNodeId,
        reason: "block_reidentified",
        degradedReason: "该块 ID 已随内容变化重建，按位置重新识别",
      }
    : {
        before: beforeOfSlot(previous, latestSlot),
        after: "",
        nodeId: originNodeId,
        originNodeId,
        reason: "block_missing",
        degradedReason: "当前文档里找不到该块",
      };

const reidentifyOf = async (
  ctx: HandlerContext,
  target: ResolvedTarget,
  { current, latestModel, nodeId, snapshots }: ReidentifyArgs,
): Promise<BlockBasis> => {
  const dir = historyDirOf(target);
  const currentFlat = flattenWithDepthOf(current);
  for (const snapshot of snapshots.toReversed()) {
    const model = modelOf(
      await ctx.deps.fs.readFile(join(dir, snapshot.name)),
      `${target.realPath}#${snapshot.name}`,
    );
    const previousFlat = flattenWithDepthOf(model);
    const index = previousFlat.findIndex((item) => item.node.id === nodeId);
    const previous = previousFlat[index];
    if (previous === undefined) continue;
    const latestSlot = flattenWithDepthOf(latestModel)[index];
    return slotBasisOf(previous, latestSlot, currentFlat[index], nodeId);
  }
  return {
    before: "",
    after: "",
    nodeId,
    originNodeId: nodeId,
    reason: "block_missing",
    degradedReason: "历史里找不到该块",
  };
};
