// This layer: directory keys and content digests (sha1 keys for history/locks, sha256 for undo self-verification); no fs.

import { createHash, randomBytes } from "node:crypto";

export const sha1Hex = (text: string): string =>
  // Stryker disable next-line StringLiteral: "utf8"→"" is equivalent — when update's encoding arg is falsy it falls back to utf8, digest unchanged.
  createHash("sha1").update(text, "utf8").digest("hex");

export const sha256Hex = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Random suffix for tmp and non-duplicate use; won't collide within the same millisecond in the same process. */
export const nonce = (): string => randomBytes(6).toString("hex");
