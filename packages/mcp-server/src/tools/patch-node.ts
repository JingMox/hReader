// This layer: `hr_patch_node` (the only write tool). By `nodeId` it is unchanged — transform,
// atomic write, and undo snapshots are core's `patchFile`. By `address` the same pipeline runs
// as `patchBlock` on ANY document class, with the tool's snake_case actions mapped to core's
// camelCase block actions.

import { ADDRESS_LIMIT, nodePatchDeps, patchBlock, patchFile } from "@hreader/core";
import { HrError } from "@hreader/core";
import type { BlockAction, PatchAction, PatchRequest } from "@hreader/core";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { guarded, okResult, pathFieldsOf } from "../errors";
import { docIdOf, UI_URI_PREFIX } from "../ui";
import { FILE_PATH_HINT, coreFailureOf, documentTargetOf } from "./target";

/** Same set as core's `PatchAction`; written as `satisfies` so a rename in core turns red at compile time here. */
const ACTIONS = [
  "replace",
  "insert_before",
  "insert_after",
  "append",
  "delete",
] as const satisfies readonly PatchAction[];

export const patchNodeShape = {
  filePath: z.string().min(1).describe(FILE_PATH_HINT),
  nodeId: z
    .string()
    .min(1)
    .optional()
    .describe("目标节点的 `data-hr-id`；要换整篇内容用 `root`；与 `address` 二选一"),
  address: z
    .string()
    .min(1)
    .optional()
    .describe(
      "`hr_outline` 的 `blocks` 给的块地址（`css:…@指纹`，任意 HTML 可写）；与 `nodeId` 二选一，不支持 append",
    ),
  action: z
    .enum(ACTIONS)
    .describe("replace 换掉该节点；insert_before/after 插兄弟；append 插子节点；delete 删该节点"),
  htmlContent: z
    .string()
    .describe("新片段（`delete` 时留空串即可）；片段必须是允许的正文标签，脚本/样式会被拒"),
};

type PatchNodeArgs = z.infer<z.ZodObject<typeof patchNodeShape>>;

/** `delete` must carry no html; the other four must: this fork is delegated to core's types, not re-judged in the adapter. */
const requestOf = (nodeId: string, args: PatchNodeArgs): PatchRequest =>
  args.action === "delete"
    ? { targetId: nodeId, action: args.action }
    : { targetId: nodeId, action: args.action, html: args.htmlContent };

/**
 * MCP keeps the `PatchAction` spellings; the address surface follows core's camelCase set.
 * `append` is excluded by the call site (a leaf block has no children to append into).
 */
const BLOCK_ACTION_OF = {
  replace: "replace",
  insert_before: "insertBefore",
  insert_after: "insertAfter",
  delete: "delete",
} as const satisfies Record<Exclude<PatchAction, "append">, BlockAction>;

/** The block-address branch of `hr_patch_node` — same exactly-one contract as `hr_read_node`. */
const patchByAddress = async (
  args: PatchNodeArgs,
  address: string,
  target: ReturnType<typeof documentTargetOf>,
): Promise<CallToolResult> => {
  if (args.action === "append") {
    throw new HrError("invalid_input", "address 定位的是叶子块，append 需要子级容器；请用 replace");
  }
  if (address.length > ADDRESS_LIMIT) {
    // core's locateError echoes the address verbatim — bound it here so a megabyte-long
    // argument cannot come back in the error body.
    throw new HrError("invalid_selector", `块地址过长（上限 ${String(ADDRESS_LIMIT)} 字符）`, {
      data: { reason: "syntax" },
    });
  }
  const action = args.action;
  const result = await patchBlock(
    {
      workspace: target.workspace,
      file: target.file,
      address,
      action: BLOCK_ACTION_OF[action],
      ...(action === "delete" ? {} : { html: args.htmlContent }),
    },
    nodePatchDeps,
  ).catch((error: unknown) => {
    throw coreFailureOf(error, target);
  });
  // `delete` (or a fragment with no addressable block) leaves no target behind → `null`,
  // so callers can tell "no new address" apart from "the field went missing".
  // Core's contract reports absolute realpaths; the tool surface shows workspace-relative ones.
  return okResult(
    pathFieldsOf({ ...result, address: result.address ?? null }, ["path", "historyPath"]),
    { ui: { resourceUri: `${UI_URI_PREFIX}${docIdOf(target.file)}` } },
  );
};

export const patchNodeCall = (args: PatchNodeArgs): Promise<CallToolResult> =>
  guarded("hr_patch_node", async () => {
    // Exactly one target spelling per call — decided before touching the file.
    if (args.nodeId !== undefined && args.address !== undefined) {
      throw new HrError("invalid_input", "nodeId 和 address 只能给一个");
    }
    const target = documentTargetOf(args.filePath, process.cwd());
    if (args.address !== undefined) return await patchByAddress(args, args.address, target);
    if (args.nodeId === undefined) {
      throw new HrError("invalid_input", "需要 nodeId 或 address");
    }
    const result = await patchFile(
      { workspace: target.workspace, file: target.file, request: requestOf(args.nodeId, args) },
      nodePatchDeps,
    ).catch((error: unknown) => {
      throw coreFailureOf(error, target);
    });
    return okResult(pathFieldsOf(result, ["path", "historyPath"]), {
      ui: { resourceUri: `${UI_URI_PREFIX}${docIdOf(target.file)}` },
    });
  });
