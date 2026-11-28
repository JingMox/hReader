// This layer: `hr patch` (fragment already parsed -> core writes -> text/JSON); no argument checks, no stdin.
// The node-id entry runs the same "document is normalized" preflight as `outline`/`read`: patch consumes `data-hr-id`,
// so a half-normalized document (id on the root, none below) must be stopped here — otherwise the user gets guessing-game `node_not_found` errors.
// `<nodeId|selector>` is interpreted by the same implementation as `read` (core's `locateTarget`): both commands must resolve the same input to the same id.
// `--address` bypasses all of it: the `css:<path>@<fingerprint>` contract carries no `data-hr-id`, so the
// managed-only preflight has nothing to check — `patchBlock` resolves on the bytes inside the lock.

import {
  ADDRESS_LIMIT,
  HrError,
  type BlockAction,
  type PatchAction,
  type PatchRequest,
  nodePatchDeps,
  parseHtml,
  patchBlock,
  patchFile,
  patchTargetIdOf,
} from "@hreader/core";

import {
  assertIsDocument,
  assertNormalized,
  assertUniqueIds,
  withNormalizeAdvice,
} from "../document-normalize";
import { dataBlockPatch, dataPatch, humanBlockPatch, humanPatch, jsonOk } from "../output";

export interface PatchInput {
  readonly path: string;
  /** `data-hr-id` or selector (same resolver as `hr read`): resolution happens inside core's lock; this layer does not read the file first. */
  readonly nodeId: string;
  /** `css:<path>@<fingerprint>` from `hr outline`'s `blocks` — `undefined`/absent for the node-id/selector path. */
  readonly address?: string | undefined;
  readonly action: PatchAction;
  /** Must be `undefined` for `delete`; for other actions it is the fetched fragment text. */
  readonly html: string | undefined;
  readonly workspace: string;
  readonly json: boolean;
  /** Path printed in the receipt (user's view): falls back to the result's real path when not given. */
  readonly displayPath?: string | undefined;
}

/** The CLI keeps `PatchAction` spellings; the address surface follows core's camelCase set. `append` is refused before this table is ever indexed. */
const BLOCK_ACTION_OF = {
  replace: "replace",
  insert_before: "insertBefore",
  insert_after: "insertAfter",
  delete: "delete",
} as const satisfies Record<Exclude<PatchAction, "append">, BlockAction>;

const ADDRESS_HINT = "css:body > p:nth-of-type(1)@ab12cd34";

/** The `--address` branch of `hr patch`: no document-class preflight — the address is the whole contract on ANY html. */
const patchByAddress = async (input: PatchInput, address: string): Promise<string> => {
  if (input.action === "append") {
    // Defensive re-check (the intent layer already refuses): a leaf block has no children.
    throw new HrError("invalid_input", "append 不能配 --address（块是叶子，没有子级可插）");
  }
  if (address.length > ADDRESS_LIMIT) {
    // core's `locateError` echoes the address verbatim — bound it here so an oversized
    // argument cannot come back through `--json` stdout (`bounded()` only caps stderr).
    throw new HrError(
      "invalid_selector",
      `块地址过长（上限 ${String(ADDRESS_LIMIT)} 字符），期望形如 ${ADDRESS_HINT}`,
      { data: { reason: "syntax" } },
    );
  }
  const result = await patchBlock(
    {
      workspace: input.workspace,
      file: input.path,
      address,
      action: BLOCK_ACTION_OF[input.action],
      ...(input.html === undefined ? {} : { html: input.html }),
    },
    nodePatchDeps,
  );
  return input.json
    ? jsonOk(dataBlockPatch(result))
    : humanBlockPatch(result, input.displayPath ?? result.path);
};

/**
 * Judgment and location both run inside core's lock against **the very bytes about to be written** (`request` is
 * passed as a function): if the command layer read the file outside the lock first, it would judge a snapshot the
 * document could have drifted from, and locate a node on a different tree.
 * The order stays "is a document -> duplicate ids -> missing ids -> locate": duplicate ids rank ahead of
 * `needs_normalize` — that one means "ids are missing", this one means "two elements share one id".
 */
const requestOf =
  (input: PatchInput) =>
  (html: string): PatchRequest => {
    const parsed = parseHtml(html);
    assertIsDocument(parsed, input.path);
    assertUniqueIds(parsed, input.path);
    assertNormalized(parsed, input.path);
    const targetId = patchTargetIdOf(parsed, input.nodeId);
    return input.html === undefined
      ? { targetId, action: input.action }
      : { targetId, action: input.action, html: input.html };
  };

export const patchCommand = async (input: PatchInput): Promise<string> => {
  try {
    if (input.address !== undefined) return await patchByAddress(input, input.address);
    const result = await patchFile(
      { workspace: input.workspace, file: input.path, request: requestOf(input) },
      nodePatchDeps,
    );
    return input.json
      ? jsonOk(dataPatch(result))
      : humanPatch(result, input.displayPath ?? result.path);
  } catch (error: unknown) {
    throw withNormalizeAdvice(error, input.path);
  }
};
