// This layer: managed-document CLI output must stay byte-identical to origin/main — the
// block-address surface only grows non-managed documents and the new `--address` flag.
//
// Approach: a checked-in fixture snapshot (the MCP twin is
// `packages/mcp-server/tests/block-surface-differential.test.ts`). `HR_FIXTURE_GEN=1`
// regenerates it — run that ONLY on origin/main. Normal runs replay the same argv on a
// fresh workspace and compare `code` + normalized `stdout`/`stderr` byte-for-byte.
// Normalized spellings: the workspace path (`<WS>`, lexical and realpath) and the
// history snapshot filename (`<SNAP>`, embeds a timestamp).

import { mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { MANAGED_DOCS, type SurfaceDoc } from "../../../tests/fixtures/block-surfaces";
import { runCli, type CliResult } from "./harness";

const GENERATE = process.env["HR_FIXTURE_GEN"] === "1";
const FIXTURE = fileURLToPath(new URL("./fixtures/block-surface-managed.json", import.meta.url));

interface FixtureCall {
  readonly args: readonly string[];
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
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

/** Fold run-specific spellings — never the receipt's own content. */
const normalizeOutput = (text: string, roots: readonly string[]): string =>
  [...roots]
    .sort((left, right) => right.length - left.length)
    .reduce((out, root) => out.split(root).join("<WS>"), text)
    .replace(SNAPSHOT_NAME, "<SNAP>");

const argvOf = (doc: SurfaceDoc): readonly (readonly string[])[] => [
  ["outline", "doc.html"],
  ["outline", "doc.html", "--json"],
  ["read", "doc.html", doc.readId],
  ["read", "doc.html", doc.readId, "--json"],
  ["patch", "doc.html", doc.patchId, "--action", "replace", "--html", doc.patchHtml],
  ["patch", "doc.html", doc.patchId, "--action", "replace", "--html", doc.patchHtml, "--json"],
];

const normalizeResult = (result: CliResult, roots: readonly string[]): FixtureCall => ({
  args: [],
  code: result.code,
  stdout: normalizeOutput(result.stdout, roots),
  stderr: normalizeOutput(result.stderr, roots),
});

const runCalls = async (workspace: string, doc: SurfaceDoc): Promise<readonly FixtureCall[]> => {
  const roots = [workspace, realpathSync(workspace)];
  const out: FixtureCall[] = [];
  for (const args of argvOf(doc)) {
    // Re-seed before every call: `hr patch` mutates, and each recorded call must see
    // identical input bytes to stay replayable in either order.
    writeFileSync(join(workspace, "doc.html"), doc.html, "utf8");
    const result = await runCli([...args], { cwd: workspace });
    out.push({ ...normalizeResult(result, roots), args });
  }
  return out;
};

describe("managed-doc surface · byte-identical to origin/main", () => {
  it("should record (gen) or replay (verify) identical CLI output for every managed doc", async () => {
    if (GENERATE) {
      const docs: FixtureDoc[] = [];
      for (const doc of MANAGED_DOCS) {
        const workspace = mkdtempSync(join(tmpdir(), "hr-gen-cli-"));
        docs.push({ name: doc.name, html: doc.html, calls: await runCalls(workspace, doc) });
        rmSync(workspace, { recursive: true, force: true });
      }
      writeFileSync(FIXTURE, `${JSON.stringify({ docs }, null, 2)}\n`, "utf8");
      return;
    }

    const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
    expect(fixture.docs.length).toBe(5);
    for (const entry of fixture.docs) {
      const workspace = mkdtempSync(join(tmpdir(), "hr-diff-cli-"));
      try {
        const roots = [workspace, realpathSync(workspace)];
        for (const call of entry.calls) {
          writeFileSync(join(workspace, "doc.html"), entry.html, "utf8");
          const result = await runCli([...call.args], { cwd: workspace });
          expect(normalizeResult(result, roots)).toEqual({
            args: [],
            code: call.code,
            stdout: call.stdout,
            stderr: call.stderr,
          });
        }
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    }
  }, 120_000);
});
