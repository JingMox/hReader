// This layer: the `revision` algorithm (first 16 of the content hash); no comparison, no IO.

import { sha256Hex } from "../io/digest";

/** 16 hex digits = 64 bit: enough for local single-machine dedup, and fits whole into `Last-Event-ID` and URLs. */
export const REVISION_CHARS = 16;

export const revisionOf = (bytes: Uint8Array): string => sha256Hex(bytes).slice(0, REVISION_CHARS);
