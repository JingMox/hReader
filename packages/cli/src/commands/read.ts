// This layer: `hr read` (read file -> read node/block -> HTML/JSON); no argument checks.
// No ad-hoc id injection here: computed ids are not on disk and feeding one back to `patch` fails (missing ids are written by `hr normalize`).
// The second positional's interpretation (selector first, then node id) lives in core's `locateTarget`, shared with `patch`.
// `--address` is a different contract entirely: a `css:<path>@<fingerprint>` block address resolves on ANY
// document class, so the managed-only preflight does not run on that branch.

import { type ParsedHtml, locateTarget, parseHtml, readBlock, readNode } from "@hreader/core";

import { assertIsDocument, assertNormalized, assertUniqueIds } from "../document-normalize";
import { readTextFile } from "../input";
import { dataBlockRead, dataRead, humanRead, jsonOk } from "../output";

export interface ReadInput {
  readonly path: string;
  readonly target: string;
  /** `css:<path>@<fingerprint>` from `hr outline`'s `blocks` — `undefined`/absent for the node-id/selector path. */
  readonly address?: string | undefined;
  readonly maxBytes: number | undefined;
  readonly json: boolean;
}

const ATTRIBUTE_ID = /data-hr-id="([^"]+)"/gu;

/** `ids` lists only ids actually present in the returned `html`: ids of other nodes in the document's injection table are dangling references for the caller. */
const idsOf = (html: string): readonly string[] =>
  [...html.matchAll(ATTRIBUTE_ID)].map((match) => String(match[1]));

/** The default cap comes from core: this layer only forwards the value when given. */
const readOnce = (
  parsed: ParsedHtml,
  selector: string,
  maxBytes: number | undefined,
): ReturnType<typeof readNode> =>
  maxBytes === undefined ? readNode(parsed, selector) : readNode(parsed, selector, maxBytes);

export const readCommand = async (input: ReadInput): Promise<string> => {
  const text = await readTextFile(input.path);
  if (input.address !== undefined) {
    const result =
      input.maxBytes === undefined
        ? readBlock(text, input.address)
        : readBlock(text, input.address, input.maxBytes);
    return input.json ? jsonOk(dataBlockRead(result, idsOf(result.html))) : humanRead(result);
  }
  const parsed = parseHtml(text);
  // A document missing ids cannot be papered over by ad-hoc injection: computed ids are not on disk and feeding one back to patch fails.
  assertIsDocument(parsed, input.path);
  // Duplicate ids rank ahead of `needs_normalize`: that one means "ids are missing", this one means "two elements share one id".
  assertUniqueIds(parsed, input.path);
  assertNormalized(parsed, input.path);
  // The miss code comes from `locateTarget`; `readNode` only reads after a hit — resolving the same string twice is a cost, not semantics.
  const result = readOnce(parsed, locateTarget(parsed, input.target).selector, input.maxBytes);
  return input.json ? jsonOk(dataRead(result, idsOf(result.html))) : humanRead(result);
};
