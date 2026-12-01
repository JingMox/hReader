// This layer: `hr_list_templates` (three-tier merged list + per-template diagnostics); no arguments.

import { listTemplates, substituteErrorPaths } from "@hreader/core";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { guarded, okResult, pathDisplayOf } from "../errors";
import { templateDepsOf } from "./template-deps";

export const listTemplatesShape = {};

export const listTemplatesCall = (): Promise<CallToolResult> =>
  guarded("hr_list_templates", async () => {
    const list = await listTemplates({ workspace: process.cwd() }, templateDepsOf());
    return okResult({
      templates: list.templates,
      // Diagnostic messages embed the absolute dir the error declared: display it by the shared rule
      // (workspace-relative inside, the hidden-path token for user-tier locations the model never typed).
      diagnostics: list.diagnostics.map((diagnostic) => ({
        id: diagnostic.id,
        source: diagnostic.source,
        message: substituteErrorPaths(diagnostic.message, diagnostic.paths ?? [], pathDisplayOf),
      })),
    });
  });
