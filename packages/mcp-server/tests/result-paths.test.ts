// This layer: the "no host absolute paths in MCP tool payloads" contract — success-result fields
// that name files (`path`, `historyPath`, `restoredFrom`) must be workspace-relative POSIX.
//
// What makes it red (H9 item 2): core reports `PatchResult.path`/`historyPath` and
// `UndoResult.path`/`restoredFrom` as absolute realpaths, and `okResult` serialises them verbatim.

import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { assertNoHostPaths } from "../../../tests/adversarial/no-host-paths";
import {
  ANNOTATED_DOC,
  leaveWorkspace,
  payloadOf,
  sessionOf,
  textOf,
  workspaceIn,
} from "./harness";

let workspace = "";

beforeEach(async () => {
  workspace = await workspaceIn("hreader-mcp-result-");
  process.chdir(workspace);
  await writeFile(join(workspace, "doc.html"), ANNOTATED_DOC, "utf8");
});

afterEach(async () => {
  await leaveWorkspace(workspace);
});

const roots = async (): Promise<readonly string[]> => [workspace, await realpath(workspace)];

const callOf = async (
  session: Awaited<ReturnType<typeof sessionOf>>,
  name: string,
  arguments_: Record<string, unknown>,
): Promise<unknown> => session.client.callTool({ name, arguments: arguments_ });

const patchDoc = async (session: Awaited<ReturnType<typeof sessionOf>>): Promise<unknown> =>
  callOf(session, "hr_patch_node", {
    filePath: "doc.html",
    nodeId: "p-1",
    action: "replace",
    htmlContent: "<p>新内容</p>",
  });

describe("MCP tool payloads · path fields stay workspace-relative", () => {
  it("should report patch path and historyPath as workspace-relative POSIX", async () => {
    const session = await sessionOf();
    const result = await patchDoc(session);
    await session.close();

    const payload = payloadOf(result);
    expect(payload["path"]).toBe("doc.html");
    expect(payload["historyPath"]).toBeTypeOf("string");
    expect(String(payload["historyPath"])).not.toMatch(/^\//u);
    expect(String(payload["historyPath"])).not.toContain("\\");
    expect(textOf(result)).not.toContain(workspace);
    assertNoHostPaths(textOf(result), await roots());
  });

  it("should report undo path and restoredFrom as workspace-relative POSIX", async () => {
    const session = await sessionOf();
    await patchDoc(session);
    const result = await callOf(session, "hr_undo", { filePath: "doc.html" });
    await session.close();

    const payload = payloadOf(result);
    expect(payload["path"]).toBe("doc.html");
    expect(payload["restoredFrom"]).toBeTypeOf("string");
    expect(String(payload["restoredFrom"])).not.toMatch(/^\//u);
    expect(String(payload["restoredFrom"])).not.toContain("\\");
    expect(textOf(result)).not.toContain(workspace);
    assertNoHostPaths(textOf(result), await roots());
  });

  it("should keep the block-address patch's path fields workspace-relative too", async () => {
    // Block addresses only exist on non-managed documents (managed payloads stay byte-identical).
    await writeFile(
      join(workspace, "foreign.html"),
      "<!doctype html><html><body><article><h1>t</h1><p>x</p></article></body></html>",
      "utf8",
    );
    const session = await sessionOf();
    const outline = await callOf(session, "hr_outline", { filePath: "foreign.html" });
    const blocks = payloadOf(outline)["blocks"];
    const first =
      Array.isArray(blocks) && blocks.length > 0
        ? (blocks[0] as Record<string, unknown>)["address"]
        : undefined;
    if (typeof first !== "string") {
      await session.close();
      throw new Error("outline returned no block addresses to patch by");
    }
    const result = await callOf(session, "hr_patch_node", {
      filePath: "foreign.html",
      address: first,
      action: "delete",
      htmlContent: "",
    });
    await session.close();

    const payload = payloadOf(result);
    expect(String(payload["path"])).toBe("foreign.html");
    const historyPath = payload["historyPath"];
    if (historyPath !== null) {
      expect(typeof historyPath).toBe("string");
      if (typeof historyPath === "string") expect(historyPath).not.toMatch(/^\//u);
    }
    assertNoHostPaths(textOf(result), await roots());
  });

  it("should keep create-doc's path relative", async () => {
    const session = await sessionOf();
    const result = await callOf(session, "hr_create_doc", {
      filePath: "new-doc.html",
      title: "标题",
    });
    await session.close();

    expect(payloadOf(result)["path"]).toBe("new-doc.html");
    assertNoHostPaths(textOf(result), await roots());
  });

  it("should keep create-from-template's path relative", async () => {
    const session = await sessionOf();
    const result = await callOf(session, "hr_create_from_template", {
      target: "from-template.html",
      title: "标题",
    });
    await session.close();

    expect(payloadOf(result)["path"]).toBe("from-template.html");
    assertNoHostPaths(textOf(result), await roots());
  });

  it("should keep import-doc's path relative", async () => {
    await writeFile(
      join(workspace, "foreign.html"),
      "<!doctype html><html><head><title>t</title></head><body><article><p>x</p></article></body></html>",
      "utf8",
    );
    const session = await sessionOf();
    const result = await callOf(session, "hr_import_doc", { filePath: "foreign.html" });
    await session.close();

    expect(payloadOf(result)["path"]).toBe("foreign.hr.html");
    assertNoHostPaths(textOf(result), await roots());
  });

  it("should keep apply-style's visual.path workspace-relative POSIX", async () => {
    const session = await sessionOf();
    const result = await callOf(session, "hr_apply_style", {
      filePath: "doc.html",
      visualId: "atelier-editorial",
    });
    await session.close();

    const payload = payloadOf(result);
    const visual = payload["visual"];
    expect(typeof visual).toBe("object");
    const path = (visual as Record<string, unknown>)["path"];
    expect(path).toBe("doc.html");
    expect(textOf(result)).not.toContain(workspace);
    assertNoHostPaths(textOf(result), await roots());
  });
});
