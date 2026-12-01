// This layer: the `ops` sub-module facade; carries no implementation, doesn't read IO.

export { buildOutline } from "./outline";
export type { Outline, OutlineNode, PendingAnnotation } from "./outline";
export { readNode } from "./read-node";
export type { ReadNodeResult } from "./read-node";
export { locateTarget, patchTargetIdOf } from "./locate";
export type { LocatedTarget } from "./locate";
export { applyPatch, parseFragment } from "./patch-node";
export type { PatchAction, PatchOutcome, PatchRequest } from "./patch-node";
export {
  ADDRESS_LIMIT,
  applyBlockPatch,
  BLOCKS_OUTLINE_LIMIT,
  listBlocks,
  outlineBlocksOf,
  readBlock,
  resolveAddress,
} from "./block-address";
export type {
  BlockAction,
  BlockInfo,
  BlockPatchOutcome,
  BlockPatchRequest,
  OutlineBlock,
  OutlineBlocks,
  ReadBlockResult,
  ResolveResult,
} from "./block-address";
export { patchBlock } from "./patch-block";
export type { PatchBlockInput, PatchBlockResult } from "./patch-block";
export { importForeign } from "./import";
export type { ImportDiscard, ImportOptions, ImportReport, ImportResult } from "./import";
