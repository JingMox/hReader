// This layer: the "no host absolute paths in MCP tool results" contract — error text across
// every path-taking tool, plus the `path`/`historyPath`/`restoredFrom` payload fields.
//
// What makes it red (H9): error messages must show workspace-relative POSIX paths inside the
// workspace and `[路径已隐藏]` outside it (the same token HTTP uses); today core leaks resolved
// absolute paths and the patch/undo payloads return them verbatim.

import { realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { assertNoHostPaths } from "../../../tests/adversarial/no-host-paths";
import { HOSTILE_PATHS } from "../../../tests/adversarial/paths";
import {
  ANNOTATED_DOC,
  codeOf,
  leaveWorkspace,
  sessionOf,
  textOf,
  workspaceIn,
} from "./harness";

let workspace = "";
let outside = "";

beforeEach(async () => {
  workspace = await workspaceIn("hreader-mcp-disp-");
  outside = await workspaceIn("hreader-mcp-disp-out-");
  process.chdir(workspace);
});

afterEach(async () => {
  await leaveWorkspace(outside);
  await leaveWorkspace(workspace);
});

const callOf = async (name: string, arguments_: Record<string, unknown>): Promise<unknown> => {
  const session = await sessionOf();
  const result: unknown = await session.client.callTool({ name, arguments: arguments_ });
  await session.close();
  return result;
};

const roots = async (): Promise<readonly string[]> => [workspace, await realpath(workspace)];

const HIDDEN = "[路径已隐藏]";

/** Every tool that consumes a path argument, as an arguments builder. */
const PATH_TOOLS: readonly (readonly [
  name: string,
  args: (path: string) => Record<string, unknown>,
])[] = [
  ["hr_outline", (path) => ({ filePath: path })],
  ["hr_read_node", (path) => ({ filePath: path, nodeId: "hr-a" })],
  [
    "hr_patch_node",
    (path) => ({ filePath: path, nodeId: "hr-a", action: "delete", htmlContent: "" }),
  ],
  ["hr_undo", (path) => ({ filePath: path })],
  ["hr_create_doc", (path) => ({ filePath: path, title: "标题" })],
  ["hr_import_doc", (path) => ({ filePath: path })],
  ["hr_get_meta", (path) => ({ filePath: path })],
  ["hr_set_meta", (path) => ({ filePath: path, tags: ["x"] })],
  ["hr_list_annotations", (path) => ({ filePath: path })],
  ["hr_resolve_annotation", (path) => ({ filePath: path, annotationId: "ann-1" })],
  ["hr_apply_style", (path) => ({ filePath: path, visualId: "atelier-editorial" })],
  ["hr_create_from_template", (path) => ({ target: path })],
  ["hr_save_template", (path) => ({ file: path, id: "t-x" })],
];

describe("MCP tool errors · no host absolute paths on hostile file paths", () => {
  it.each(PATH_TOOLS)("should never print a host path via %s", async (name, args) => {
    const extra = await roots();
    for (const hostile of HOSTILE_PATHS) {
      const result = await callOf(name, args(hostile.path));
      try {
        assertNoHostPaths(textOf(result), extra);
      } catch (error) {
        throw new Error(
          `${name} ${JSON.stringify(hostile.path)} leaked: ${String(error)} — ${textOf(result).slice(0, 200)}`,
        );
      }
    }
  });
});

describe("MCP tool errors · the display spelling follows the decided rule", () => {
  it("should show a workspace-relative path for a missing file inside the workspace", async () => {
    const result = await callOf("hr_outline", { filePath: "sub/missing.html" });

    expect(codeOf(result)).toBe("not_found");
    expect(textOf(result)).toContain("文档不存在：sub/missing.html");
    expect(textOf(result)).not.toContain(workspace);
  });

  it("should hide the target when the typed relative path escapes the workspace", async () => {
    const result = await callOf("hr_outline", { filePath: "../x.html" });

    expect(codeOf(result)).toBe("path_outside_workspace");
    expect(textOf(result)).toContain(HIDDEN);
    expect(textOf(result)).not.toContain("../");
  });

  it("should hide an out-of-workspace absolute path rather than echo it", async () => {
    const result = await callOf("hr_create_doc", {
      filePath: join(outside, "x.html"),
      title: "标题",
    });

    expect(codeOf(result)).toBe("path_outside_workspace");
    expect(textOf(result)).toContain(HIDDEN);
    expect(textOf(result)).not.toContain(outside);
  });

  it("should hide the resolved path when a workspace symlink points outside", async () => {
    await writeFile(join(outside, "secret.html"), ANNOTATED_DOC, "utf8");
    await symlink(outside, join(workspace, "escape"), "dir");

    const result = await callOf("hr_outline", { filePath: "escape/secret.html" });

    expect(codeOf(result)).toBe("path_outside_workspace");
    expect(textOf(result)).toContain(HIDDEN);
    expect(textOf(result)).not.toContain(outside);
  });

  it("should hide the escaping real path when core reports a workspace escape", async () => {
    const result = await callOf("hr_patch_node", {
      filePath: "../x.html",
      nodeId: "hr-a",
      action: "delete",
      htmlContent: "",
    });

    expect(codeOf(result)).toBe("path_outside_workspace");
    assertNoHostPaths(textOf(result), await roots());
  });
});
