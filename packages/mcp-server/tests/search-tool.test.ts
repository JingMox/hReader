// This layer covers `hr_search` — the workspace-wide full-text search tool: hits shape,
// bounded output, schema bounds, and the no-absolute-paths rule over the wire.

import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SEARCH_LIMITS, serializeSidecarFile } from "@hreader/core";

import {
  codeOf,
  isErrorResultOf,
  isRecord,
  leaveWorkspace,
  payloadOf,
  sessionOf,
  textOf,
  workspaceIn,
  type Session,
} from "./harness";

const DOC = (title: string, body: string): string =>
  `<!doctype html><html><head><title>${title}</title></head><body><p>${body}</p></body></html>`;

let workspace = "";
let session: Session | undefined;

beforeEach(async () => {
  workspace = await workspaceIn("hreader-mcp-search-");
  process.chdir(workspace);
});

afterEach(async () => {
  await session?.close();
  session = undefined;
  await leaveWorkspace(workspace);
});

const clientOf = async (): Promise<Session["client"]> => {
  session = await sessionOf();
  return session.client;
};

const seedSidecar = async (file: string, note: string): Promise<void> => {
  const dir = join(workspace, ".hreader", "annotations");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${createHash("sha1").update(file).digest("hex")}.json`),
    serializeSidecarFile(file, [
      {
        id: "an-deadbeef",
        selector: "body > p:nth-of-type(1)",
        anchor: { exact: "机油", prefix: "", suffix: "", start: 0 },
        note,
        status: "pending",
        createdAt: "2026-01-01T00:00:00.000Z",
        author: "user",
        replies: [],
      },
    ]),
    "utf8",
  );
};

/** A sidecar whose every record is missing `id` — `parseSidecarFile` emits exactly one diagnostic per record, so `bad` controls the diagnostic count precisely. */
const seedDirtSidecar = async (file: string, bad: number): Promise<void> => {
  const dir = join(workspace, ".hreader", "annotations");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${createHash("sha1").update(file).digest("hex")}.json`),
    JSON.stringify({
      version: 1,
      path: file,
      annotations: Array.from({ length: bad }, (_u, index) => ({ note: `坏 ${String(index)}` })),
    }),
    "utf8",
  );
};

const resultsOf = (result: unknown): readonly Record<string, unknown>[] => {
  const results = payloadOf(result)["results"];
  return Array.isArray(results) ? (results as Record<string, unknown>[]) : [];
};

describe("hr_search", () => {
  it("should find a doc with the bounded wire shape", async () => {
    await writeFile(join(workspace, "a.html"), DOC("维修手册", "摩托车 发动机 保养"), "utf8");
    const client = await clientOf();
    const result = await client.callTool({ name: "hr_search", arguments: { query: "摩托车" } });
    const payload = payloadOf(result);
    const results = resultsOf(result);
    expect(results.length).toBe(1);
    const hit = results[0];
    expect(hit?.["path"]).toBe("a.html");
    expect(hit?.["kind"]).toBe("doc");
    expect(typeof hit?.["snippet"]).toBe("string");
    expect(Array.isArray(hit?.["highlights"])).toBe(true);
    expect(payload["total"]).toBe(1);
    expect(payload["truncated"]).toBe(false);
    expect(payload["combine"]).toBe("and");
    // No absolute host path anywhere in the payload.
    expect(textOf(result).includes(workspace)).toBe(false);
  });

  it("should return annotation hits with the annotation id", async () => {
    await writeFile(join(workspace, "a.html"), DOC("维修手册", "换了机油"), "utf8");
    await seedSidecar("a.html", "下次换全合成机油");
    const client = await clientOf();
    const result = await client.callTool({ name: "hr_search", arguments: { query: "全合成" } });
    const hit = resultsOf(result)[0];
    expect(hit?.["kind"]).toBe("annotation");
    expect(hit?.["annotationId"]).toBe("an-deadbeef");
    expect(hit?.["path"]).toBe("a.html");
  });

  it("should honor the limit argument", async () => {
    for (const name of ["a.html", "b.html", "c.html"]) {
      await writeFile(join(workspace, name), DOC("t", "共享词条 检索词"), "utf8");
    }
    const client = await clientOf();
    const result = await client.callTool({
      name: "hr_search",
      arguments: { query: "检索词", limit: 2 },
    });
    expect(resultsOf(result).length).toBe(2);
  });

  it("should reject out-of-shape arguments before core sees them", async () => {
    const client = await clientOf();
    for (const args of [
      { query: "" },
      { query: "检".repeat(201) },
      { query: "a", limit: 0 },
      { query: "a", limit: 101 },
      { query: "a", limit: 1.5 },
    ]) {
      const result = await client.callTool({ name: "hr_search", arguments: args });
      expect(isErrorResultOf(result)).toBe(true);
    }
  });

  it("should bound the query in code points — 200 astral chars pass, 201 reject", async () => {
    const client = await clientOf();
    // An astral character is one code point but two UTF-16 code units: a
    // `.length` check would read 200 of them as 400 and wrongly reject the cap.
    const at = await client.callTool({
      name: "hr_search",
      arguments: { query: "🙂".repeat(SEARCH_LIMITS.queryChars) },
    });
    expect(isErrorResultOf(at)).toBe(false);
    const over = await client.callTool({
      name: "hr_search",
      arguments: { query: "🙂".repeat(SEARCH_LIMITS.queryChars + 1) },
    });
    expect(isErrorResultOf(over)).toBe(true);
    // The wire schema must reject before core — core's own guard answers
    // `invalid_request` with different wording, so this pins the zod layer.
    expect(textOf(over)).toContain(`查询词最多 ${String(SEARCH_LIMITS.queryChars)} 个码点`);
  });

  it.each([
    [SEARCH_LIMITS.diagnostics - 1, SEARCH_LIMITS.diagnostics - 1],
    [SEARCH_LIMITS.diagnostics, SEARCH_LIMITS.diagnostics],
    [SEARCH_LIMITS.diagnostics + 1, SEARCH_LIMITS.diagnostics],
  ])("should cap wire diagnostics — %i bad records yield %i lines", async (bad, expected) => {
    await writeFile(join(workspace, "a.html"), DOC("t", "正文"), "utf8");
    await seedDirtSidecar("a.html", bad);
    const client = await clientOf();
    const result = await client.callTool({ name: "hr_search", arguments: { query: "正文" } });
    const diagnostics = payloadOf(result)["diagnostics"];
    expect(Array.isArray(diagnostics) ? diagnostics.length : -1).toBe(expected);
  });

  it("should fold a core failure into an error result", async () => {
    const client = await clientOf();
    // Deleting the cwd makes `searchLibrary`'s realpath fail — the tool must answer an
    // isError receipt, not throw out of the SDK handler.
    await rm(workspace, { recursive: true, force: true });
    const result = await client.callTool({ name: "hr_search", arguments: { query: "摩托" } });
    expect(isErrorResultOf(result)).toBe(true);
    // The folded core error, not a swallowed-rejection TypeError → internal.
    expect(codeOf(result)).toBe("not_a_file");
  });

  it("should report a clean answer for an empty workspace", async () => {
    const client = await clientOf();
    const result = await client.callTool({ name: "hr_search", arguments: { query: "摩托" } });
    expect(isRecord(payloadOf(result))).toBe(true);
    expect(resultsOf(result)).toEqual([]);
  });
});
