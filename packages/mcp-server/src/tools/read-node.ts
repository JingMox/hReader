// This layer: `hr_read_node` — one node's HTML + its annotations by `nodeId` (managed docs)
// or one leaf block by `address` (any HTML); slicing/truncation/address resolution are core's
// `readNode`/`readBlock`.

import { HrError, locateTarget, parseHtml, readBlock, readNode } from "@hreader/core";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { guarded, okResult } from "../errors";
import { FILE_PATH_HINT, documentTargetOf, readInsideWorkspace } from "./target";

export const readNodeShape = {
  filePath: z.string().min(1).describe(FILE_PATH_HINT),
  nodeId: z
    .string()
    .min(1)
    .optional()
    .describe("`hr_outline` 给的节点 id（`data-hr-id`）；与 `address` 二选一"),
  address: z
    .string()
    .min(1)
    .optional()
    .describe(
      "`hr_outline` 的 `blocks` 给的块地址（`css:…@指纹`，普通 HTML 页面/未规范化文档用它）；与 `nodeId` 二选一",
    ),
};

type ReadNodeArgs = z.infer<z.ZodObject<typeof readNodeShape>>;

export const readNodeCall = (args: ReadNodeArgs): Promise<CallToolResult> =>
  guarded("hr_read_node", async () => {
    // Exactly one target spelling per call — decided before touching the file.
    if (args.nodeId !== undefined && args.address !== undefined) {
      throw new HrError("invalid_input", "nodeId 和 address 只能给一个");
    }
    if (args.address !== undefined) {
      const text = await readInsideWorkspace(documentTargetOf(args.filePath, process.cwd()));
      return okResult(readBlock(text, args.address));
    }
    if (args.nodeId === undefined) {
      throw new HrError("invalid_input", "需要 nodeId 或 address");
    }
    const text = await readInsideWorkspace(documentTargetOf(args.filePath, process.cwd()));
    const parsed = parseHtml(text);
    // Same resolution path as CLI `hr read`: selector first, id as fallback, error only after both hops fail —
    // we no longer hand-build `[data-hr-id="…"]` (that would flatten away the whole "input is a selector" layer of meaning).
    return okResult(readNode(parsed, locateTarget(parsed, args.nodeId).selector));
  });
