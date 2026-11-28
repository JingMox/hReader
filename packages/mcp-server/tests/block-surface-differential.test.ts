// This layer: managed-document outputs must stay byte-identical to origin/main — the
// block-address surface only grows non-managed documents and new parameters.
//
// Approach: a checked-in fixture snapshot. `HR_FIXTURE_GEN=1` regenerates it (run that
// ONLY on origin/main); a normal run replays the same calls on a fresh workspace and
// compares the normalized text byte-for-byte. Two spellings are normalized because they
// legitimately differ per run: the workspace path itself (`<WS>`, both lexical and
// realpath forms) and the history snapshot filename (`<SNAP>`, it embeds a timestamp).
//
// What makes it red:
// - `hr_outline` / `hr_read_node` / `hr_patch_node` payloads gain, drop or reorder keys
//   on a managed document;
// - any human-facing wording or JSON spacing changes under the nodeId/positional path.

import { writeFile } from "node:fs/promises";
import { mkdtempSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { MANAGED_DOCS, type SurfaceDoc } from "../../../tests/fixtures/block-surfaces";
import { leaveWorkspace, sessionOf, textOf, workspaceIn } from "./harness";

const GENERATE = process.env["HR_FIXTURE_GEN"] === "1";
const FIXTURE = fileURLToPath(new URL("./fixtures/block-surface-managed.json", import.meta.url));

interface FixtureCall {
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly text: string;
}

interface FixtureDoc {
  readonly name: string;
  readonly html: string;
  readonly calls: readonly FixtureCall[];
}

interface Fixture {
  readonly docs: readonly FixtureDoc[];
}

const SNAPSHOT_NAME = /[0-9a-f]{16}-\d{4}-\d{2}-\d{2}T[\d:.]+Z-\d+\.html/gu;

/** Fold run-specific spellings — never the payload's own content. */
const normalizeOutput = (text: string, roots: readonly string[]): string =>
  [...roots]
    .sort((left, right) => right.length - left.length)
    .reduce((out, root) => out.split(root).join("<WS>"), text)
    .replace(SNAPSHOT_NAME, "<SNAP>");

const callsOf = (
  doc: SurfaceDoc,
): readonly { tool: string; arguments: Record<string, unknown> }[] => [
  { tool: "hr_outline", arguments: { filePath: "doc.html" } },
  { tool: "hr_read_node", arguments: { filePath: "doc.html", nodeId: doc.readId } },
  {
    tool: "hr_patch_node",
    arguments: {
      filePath: "doc.html",
      nodeId: doc.patchId,
      action: "replace",
      htmlContent: doc.patchHtml,
    },
  },
];

const runCalls = async (
  workspace: string,
  doc: SurfaceDoc,
): Promise<readonly { tool: string; arguments: Record<string, unknown>; text: string }[]> => {
  const roots = [workspace, realpathSync(workspace)];
  const out: { tool: string; arguments: Record<string, unknown>; text: string }[] = [];
  for (const call of callsOf(doc)) {
    // Re-seed before every call: `hr_patch_node` mutates, and each recorded call must see
    // identical input bytes to stay replayable in either order.
    await writeFile(join(workspace, "doc.html"), doc.html, "utf8");
    const session = await sessionOf();
    const result = await session.client.callTool({ name: call.tool, arguments: call.arguments });
    await session.close();
    out.push({ ...call, text: normalizeOutput(textOf(result), roots) });
  }
  return out;
};

describe("managed-doc surface · byte-identical to origin/main", () => {
  it("should record (gen) or replay (verify) identical tool output for every managed doc", async () => {
    if (GENERATE) {
      const docs: FixtureDoc[] = [];
      for (const doc of MANAGED_DOCS) {
        const workspace = mkdtempSync(join(tmpdir(), "hr-gen-mcp-"));
        process.chdir(workspace);
        docs.push({ name: doc.name, html: doc.html, calls: await runCalls(workspace, doc) });
        await leaveWorkspace(workspace);
      }
      writeFileSync(FIXTURE, `${JSON.stringify({ docs }, null, 2)}\n`, "utf8");
      return;
    }

    const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
    expect(fixture.docs.length).toBe(5);
    for (const entry of fixture.docs) {
      const workspace = await workspaceIn("hr-diff-mcp-");
      process.chdir(workspace);
      await writeFile(join(workspace, "doc.html"), entry.html, "utf8");
      const roots = [workspace, realpathSync(workspace)];
      for (const call of entry.calls) {
        await writeFile(join(workspace, "doc.html"), entry.html, "utf8");
        const session = await sessionOf();
        const result = await session.client.callTool({
          name: call.tool,
          arguments: call.arguments,
        });
        await session.close();
        expect(normalizeOutput(textOf(result), roots)).toBe(call.text);
      }
      await leaveWorkspace(workspace);
    }
  }, 60_000);
});
