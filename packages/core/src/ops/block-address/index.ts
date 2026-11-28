// This layer: the block-address facade — pure HTML-string functions for addressing one leaf
// block of any document (`css:<path>@<fingerprint>`), plus the splice that rewrites it,
// the byte-level read, and the outline's non-managed blocks part.

export { listBlocks } from "./blocks";
export { resolveAddress } from "./resolve";
export { applyBlockPatch } from "./apply";
export { readBlock } from "./read";
export type { ReadBlockResult } from "./read";
export { outlineBlocksOf, BLOCKS_OUTLINE_LIMIT } from "./outline";
export type { OutlineBlock, OutlineBlocks } from "./outline";
export { ADDRESS_LIMIT } from "./constants";
export type {
  BlockAction,
  BlockInfo,
  BlockPatchOutcome,
  BlockPatchRequest,
  ResolveResult,
} from "./constants";
