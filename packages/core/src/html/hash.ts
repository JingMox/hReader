// This layer owns: mapping any string to a numeric digest / 8-hex-char ID; no collision guarantee, only cross-process stability.

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** Chaining entry point: `mixHex(piece, previousResult)` chains multiple input pieces together (used for ancestor-path digests). */
export const HASH_SEED = FNV_OFFSET_BASIS;

/**
 * FNV-1a 32-bit, iterated over UTF-16 units rather than code points: both units of a surrogate
 * pair take part in mixing, otherwise characters sharing the same high unit like 😀 / 😁 would collide into one ID.
 */
export const mixHex = (input: string, seed: number): number => {
  let hash = seed;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash;
};

/** Self-contained implementation (no `node:crypto`): the ID must be recomputable in the browser. */
export const stableHex8 = (input: string): string =>
  mixHex(input, FNV_OFFSET_BASIS).toString(16).padStart(8, "0");
