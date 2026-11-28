// This layer: `hr outline` (read file -> preflight -> parse -> outline -> text/JSON); no argument checks, no exit codes.
// Diagnostics are visible in both modes: inside the envelope under `--json`, via `warn` in human mode (SKILL.md: headings without ids appear as warnings on stderr).
// The managed-document path is frozen byte-identical; non-managed documents skip the id preflight
// (their contract is the block address, not `data-hr-id`) and gain the `blocks`/`blocksHint` tail.

import { buildOutline, classifyDocument, outlineBlocksOf, parseHtml } from "@hreader/core";

import { assertIsDocument, assertNormalized, assertUniqueIds } from "../document-normalize";
import { readTextFile } from "../input";
import {
  dataOutline,
  dataOutlineBlocks,
  humanBlocks,
  humanDiagnostic,
  humanOutline,
  jsonOk,
} from "../output";

export interface OutlineInput {
  readonly path: string;
  readonly json: boolean;
  /** Path printed in the empty-outline note (user's view); default = `path`. */
  readonly displayPath?: string | undefined;
  /** Diagnostics outlet (human mode); default = discard (when a unit test only needs the returned string). */
  readonly warn?: (message: string) => void;
}

export const outlineCommand = async (input: OutlineInput): Promise<string> => {
  const text = await readTextFile(input.path);
  const parsed = parseHtml(text);
  if (classifyDocument(parsed).cls !== "managed") {
    const outline = buildOutline(parsed);
    const part = outlineBlocksOf(parsed, text);
    if (input.json) return jsonOk(dataOutlineBlocks(outline, part));
    for (const diagnostic of outline.diagnostics) input.warn?.(humanDiagnostic(diagnostic));
    return `${humanOutline(outline, input.displayPath ?? input.path, "--address <块地址>")}${humanBlocks(part)}`;
  }
  assertIsDocument(parsed, input.path);
  assertUniqueIds(parsed, input.path);
  assertNormalized(parsed, input.path);
  const outline = buildOutline(parsed);
  if (input.json) return jsonOk(dataOutline(outline));
  for (const diagnostic of outline.diagnostics) input.warn?.(humanDiagnostic(diagnostic));
  return humanOutline(outline, input.displayPath ?? input.path);
};
