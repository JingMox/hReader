// This layer: the "no host absolute paths in MCP tool output" sweep — every registered tool
// is driven through a missing-file and an outside-path failure in a temp workspace; all text
// the model could see is checked against the shared adversarial checker.

import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { assertNoHostPaths } from "../../../tests/adversarial/no-host-paths";
import { codeOf, isErrorResultOf, leaveWorkspace, sessionOf, textOf, workspaceIn } from "./harness";

let workspace = "";

beforeEach(async () => {
  workspace = await workspaceIn("hreader-mcp-sweep-");
  process.chdir(workspace);
  await writeFile(join(workspace, "doc.html"), ANNOTATED_DOC, "utf8");
});

afterEach(async () => {
  await leaveWorkspace(workspace);
});

const roots = async (): Promise<readonly string[]> => [workspace, await realpath(workspace)];

type Session = Awaited<ReturnType<typeof sessionOf>>;

const call = async (
  session: Session,
  name: string,
  arguments_: Record<string, unknown>,
): Promise<void> => {
  const result = await session.client.callTool({ name, arguments: arguments_ });
  const text = textOf(result);
  try {
    assertNoHostPaths(text, await roots());
    expect(text).not.toContain(workspace);
  } catch (error) {
    throw new Error(
      `${name} ${JSON.stringify(arguments_)} leaked: ${String(error)}\n--- output ---\n${text}`,
    );
  }
};

const ANNOTATED_DOC = `<!doctype html>
<html><head><title>草案</title></head><body>
<article data-hr-id="post"><h1 data-hr-id="h1">标题</h1><p data-hr-id="p-1">正文</p></article>
</body></html>
`;

describe("MCP sweep · every tool under missing-file and outside-path failures", () => {
  it("should keep host paths out of hr_outline", async () => {
    const session = await sessionOf();
    await call(session, "hr_outline", { filePath: "missing.html" });
    await call(session, "hr_outline", { filePath: "../missing.html" });
    await session.close();
  });

  it("should keep host paths out of hr_read_node", async () => {
    const session = await sessionOf();
    await call(session, "hr_read_node", { filePath: "missing.html", nodeId: "p-1" });
    await call(session, "hr_read_node", { filePath: "../missing.html", nodeId: "p-1" });
    await session.close();
  });

  it("should keep host paths out of hr_create_doc", async () => {
    const session = await sessionOf();
    await call(session, "hr_create_doc", { filePath: "doc.html" }); // taken → file_exists
    await call(session, "hr_create_doc", { filePath: "../outside.html" });
    await session.close();
  });

  it("should keep host paths out of hr_import_doc", async () => {
    const session = await sessionOf();
    await call(session, "hr_import_doc", { filePath: "missing.html" });
    await call(session, "hr_import_doc", { filePath: "../missing.html" });
    await session.close();
  });

  it("should keep host paths out of hr_search", async () => {
    const session = await sessionOf();
    await call(session, "hr_search", { query: "qqq" });
    await session.close();
  });

  it("should keep host paths out of hr_patch_node", async () => {
    const session = await sessionOf();
    await call(session, "hr_patch_node", {
      filePath: "missing.html",
      nodeId: "p-1",
      action: "delete",
    });
    await call(session, "hr_patch_node", {
      filePath: "../missing.html",
      nodeId: "p-1",
      action: "delete",
    });
    await session.close();
  });

  it("should keep host paths out of hr_apply_style", async () => {
    const session = await sessionOf();
    await call(session, "hr_apply_style", { filePath: "missing.html", toneId: "x" });
    await call(session, "hr_apply_style", { filePath: "../missing.html", toneId: "x" });
    await session.close();
  });

  it("should keep host paths out of hr_list_annotations", async () => {
    const session = await sessionOf();
    await call(session, "hr_list_annotations", { filePath: "missing.html" });
    await call(session, "hr_list_annotations", { filePath: "../missing.html" });
    await session.close();
  });

  it("should keep host paths out of hr_resolve_annotation", async () => {
    const session = await sessionOf();
    await call(session, "hr_resolve_annotation", {
      filePath: "missing.html",
      annotationId: "a-1",
    });
    await call(session, "hr_resolve_annotation", {
      filePath: "../missing.html",
      annotationId: "a-1",
    });
    await session.close();
  });

  it("should keep host paths out of hr_get_meta and hr_set_meta", async () => {
    const session = await sessionOf();
    await call(session, "hr_get_meta", { filePath: "missing.html" });
    await call(session, "hr_get_meta", { filePath: "../missing.html" });
    await call(session, "hr_set_meta", { filePath: "missing.html", tags: ["x"] });
    await call(session, "hr_set_meta", { filePath: "../missing.html", tags: ["x"] });
    await session.close();
  });

  it("should keep host paths out of hr_get_template / hr_create_from_template / hr_save_template / hr_undo", async () => {
    const session = await sessionOf();
    await call(session, "hr_get_template", { id: "ghost-template" });
    await call(session, "hr_create_from_template", {
      target: "sub/ghost-x.html",
      id: "blank-html",
    });
    await call(session, "hr_create_from_template", { target: "../x.html", id: "blank-html" });
    await call(session, "hr_save_template", { file: "missing.html", id: "x-t" });
    await call(session, "hr_save_template", { file: "../missing.html", id: "x-t" });
    await call(session, "hr_undo", { filePath: "missing.html" });
    await call(session, "hr_undo", { filePath: "../missing.html" });
    await session.close();
  });
});

describe("MCP sweep · broken template diagnostics follow the decided rule", () => {
  it("should show a workspace-tier broken template dir as workspace-relative", async () => {
    await mkdir(join(workspace, ".hreader", "templates", "broken-x"), { recursive: true });
    const session = await sessionOf();
    const result = await session.client.callTool({
      name: "hr_get_template",
      arguments: { id: "broken-x" },
    });
    const text = textOf(result);

    expect(isErrorResultOf(result)).toBe(true);
    expect(text).toContain(".hreader/templates/broken-x");
    assertNoHostPaths(text, await roots());
    await session.close();
  });

  it("should report diagnostics with workspace-relative paths in hr_list_templates", async () => {
    await mkdir(join(workspace, ".hreader", "templates", "broken-y"), { recursive: true });
    const session = await sessionOf();
    const result = await session.client.callTool({ name: "hr_list_templates", arguments: {} });
    const text = textOf(result);

    expect(text).toContain("broken-y");
    expect(text).toContain(".hreader/templates/broken-y");
    assertNoHostPaths(text, await roots());
    await session.close();
  });

  it("should hide a user-tier broken template dir (a discovered path)", async () => {
    const home = await workspaceIn("hreader-mcp-home-");
    await mkdir(join(home, ".hreader", "templates", "broken-u"), { recursive: true });
    const previous = process.env["HREADER_HOME"];
    process.env["HREADER_HOME"] = home;
    try {
      const session = await sessionOf();
      const result = await session.client.callTool({
        name: "hr_get_template",
        arguments: { id: "broken-u" },
      });
      const text = textOf(result);

      expect(codeOf(result)).toBe("invalid_template");
      expect(text).toContain("[路径已隐藏]");
      expect(text).not.toContain(home);
      assertNoHostPaths(text, [...(await roots()), home]);
      await session.close();
    } finally {
      if (previous === undefined) delete process.env["HREADER_HOME"];
      else process.env["HREADER_HOME"] = previous;
      await leaveWorkspace(home);
    }
  });
});
