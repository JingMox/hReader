// This layer: the agent-facing annotation surface —
// `hr_outline`'s additive sidecar block, `hr_resolve_annotation`'s meta→sidecar fallback, and the
// `hr_list_annotations` merged listing. The outline pin is a byte-differential: a doc without a
// sidecar store must serialize exactly as `buildOutline(parseHtml(text))` did before this feature.

import { createHash } from "node:crypto";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  buildOutline,
  docRelocatorOf,
  nodePatchDeps,
  outlineBlocksOf,
  parseHtml,
  serializeSidecarFile,
  type SidecarAnnotation,
} from "@hreader/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ANNOTATED_DOC,
  codeOf,
  isErrorResultOf,
  isRecord,
  leaveWorkspace,
  payloadOf,
  sessionOf,
  textOf,
  workspaceIn,
} from "./harness";

let workspace = "";
const extraDirs: string[] = [];

beforeEach(async () => {
  workspace = await workspaceIn("hreader-mcp-ann-");
  process.chdir(workspace);
});

afterEach(async () => {
  await leaveWorkspace(workspace);
  await Promise.all(extraDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
  const session = await sessionOf();
  const result: unknown = await session.client.callTool({ name, arguments: args });
  await session.close();
  return result;
};

const outlineOf = (filePath: string) => call("hr_outline", { filePath });
const resolveOf = (args: Record<string, unknown>) => call("hr_resolve_annotation", args);
const listOf = (args: Record<string, unknown>) => call("hr_list_annotations", args);

const storeNameOf = (file: string): string =>
  `${createHash("sha1").update(file, "utf8").digest("hex")}.json`;

/** A valid sidecar record set against `file`, written where `annotationFileOf` looks for it. */
const seedStore = async (
  file: string,
  annotations: readonly SidecarAnnotation[],
): Promise<void> => {
  const dir = join(workspace, ".hreader", "annotations");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, storeNameOf(file)), serializeSidecarFile(file, annotations), "utf8");
};

const writeRaw = async (name: string, content: string): Promise<void> => {
  await writeFile(join(workspace, name), content, "utf8");
};

const sidecarRecord = (patch: Partial<SidecarAnnotation> = {}): SidecarAnnotation => ({
  id: "an-side",
  selector: "body > p:nth-of-type(1)",
  anchor: { exact: "正文", prefix: "", suffix: "", start: 0 },
  note: "侧车批注",
  status: "pending",
  createdAt: "2026-11-27T00:00:00.000Z",
  author: "user",
  replies: [],
  ...patch,
});

const FOREIGN_DOC = "<html><body><p>正文</p></body></html>";

const entriesOf = (payload: Record<string, unknown>): readonly Record<string, unknown>[] => {
  const value = payload["annotations"];
  return Array.isArray(value) ? value.filter(isRecord) : [];
};

describe("hr_outline · byte-identical without a sidecar store", () => {
  it("should serialize a managed doc exactly as buildOutline did before the feature", async () => {
    await writeRaw("doc.html", ANNOTATED_DOC);
    const result = await outlineOf("doc.html");

    expect(isErrorResultOf(result)).toBe(false);
    // The whole text block is the differential: the pre-feature tool printed `asJson(buildOutline(...))`.
    expect(textOf(result)).toBe(JSON.stringify(buildOutline(parseHtml(ANNOTATED_DOC)), null, 2));
    expect(payloadOf(result)["sidecarAnnotations"]).toBeUndefined();
    expect(payloadOf(result)["sidecarDiagnostics"]).toBeUndefined();
  });

  it("should serialize a foreign doc as buildOutline plus the additive blocks block", async () => {
    await writeRaw("foreign.html", FOREIGN_DOC);
    const result = await outlineOf("foreign.html");

    // Foreign pages are exactly the documents the `blocks` surface addresses: the pinned
    // baseline is `buildOutline` plus `outlineBlocksOf`'s additive keys, nothing else.
    expect(textOf(result)).toBe(
      JSON.stringify(
        {
          ...buildOutline(parseHtml(FOREIGN_DOC)),
          ...outlineBlocksOf(parseHtml(FOREIGN_DOC), FOREIGN_DOC),
        },
        null,
        2,
      ),
    );
  });
});

describe("hr_outline · sidecar block", () => {
  it("should include pending sidecar annotations of a foreign doc, tagged sidecar with relocation", async () => {
    await writeRaw("foreign.html", FOREIGN_DOC);
    await seedStore("foreign.html", [sidecarRecord()]);

    const payload = payloadOf(await outlineOf("foreign.html"));
    const block = payload["sidecarAnnotations"];
    expect(Array.isArray(block) && block.length === 1).toBe(true);
    const entry = Array.isArray(block) && isRecord(block[0]) ? block[0] : {};
    expect(entry["id"]).toBe("an-side");
    expect(entry["note"]).toBe("侧车批注");
    expect(entry["source"]).toBe("sidecar");
    expect(entry["status"]).toBe("pending");
    const relocation = isRecord(entry["relocation"]) ? entry["relocation"] : {};
    expect(relocation["ok"]).toBe(true);
  });

  it("should keep resolved sidecar entries out of the block", async () => {
    await writeRaw("foreign.html", FOREIGN_DOC);
    await seedStore("foreign.html", [sidecarRecord({ status: "resolved" })]);

    const payload = payloadOf(await outlineOf("foreign.html"));
    expect(payload["sidecarAnnotations"]).toBeUndefined();
  });

  it("should ignore a sidecar entry whose id hr-meta already has, and say so in diagnostics", async () => {
    await writeRaw("doc.html", ANNOTATED_DOC);
    await seedStore("doc.html", [sidecarRecord({ id: "ann-01", selector: "body > p" })]);

    const payload = payloadOf(await outlineOf("doc.html"));
    expect(payload["sidecarAnnotations"]).toBeUndefined();
    const diagnostics = payload["sidecarDiagnostics"];
    expect(
      Array.isArray(diagnostics) && diagnostics.some((line) => String(line).includes("ann-01")),
    ).toBe(true);
  });

  it("should report an unreadable store directory as an error, not swallow it", async () => {
    // `.hreader` as a regular file: reading `<file>` succeeds, then the sidecar stat dies ENOTDIR.
    await writeRaw("foreign.html", FOREIGN_DOC);
    await writeRaw(".hreader", "not a directory");

    const result = await outlineOf("foreign.html");
    expect(isErrorResultOf(result)).toBe(true);
    expect(codeOf(result)).toBe("io_failure");
  });
});

describe("hr_resolve_annotation", () => {
  it("should resolve a meta id as before and report source meta", async () => {
    await writeRaw("doc.html", ANNOTATED_DOC);
    const result = await resolveOf({ filePath: "doc.html", annotationId: "ann-01" });

    expect(isErrorResultOf(result)).toBe(false);
    const payload = payloadOf(result);
    expect(payload["source"]).toBe("meta");
    const annotation = isRecord(payload["annotation"]) ? payload["annotation"] : {};
    expect(annotation["status"]).toBe("resolved");
  });

  it("should fall back to the sidecar store when meta has no such id", async () => {
    await writeRaw("doc.html", ANNOTATED_DOC);
    await seedStore("doc.html", [sidecarRecord({ id: "an-side" })]);

    const result = await resolveOf({
      filePath: "doc.html",
      annotationId: "an-side",
      resolutionNote: "按批注改过",
    });
    expect(isErrorResultOf(result)).toBe(false);
    const payload = payloadOf(result);
    expect(payload["source"]).toBe("sidecar");
    const annotation = isRecord(payload["annotation"]) ? payload["annotation"] : {};
    expect(annotation["status"]).toBe("resolved");
    expect(annotation["resolutionNote"]).toBe("按批注改过");
  });

  it("should keep the frozen not_found wording for an id in neither store", async () => {
    await writeRaw("doc.html", ANNOTATED_DOC);
    const result = await resolveOf({ filePath: "doc.html", annotationId: "nope" });

    expect(isErrorResultOf(result)).toBe(true);
    expect(codeOf(result)).toBe("not_found");
    expect(textOf(result)).toContain("批注不存在：nope");
  });

  it("should not fall through to the sidecar store for a failure that is not not_found", async () => {
    // Undecodable bytes: the meta read dies `invalid_utf8` before id lookup — the fallback must not swallow it.
    await writeFile(
      join(workspace, "bad.html"),
      Buffer.from([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e, 0xff, 0xfe]),
    );

    const result = await resolveOf({ filePath: "bad.html", annotationId: "ann-01" });
    expect(isErrorResultOf(result)).toBe(true);
    expect(codeOf(result)).toBe("invalid_utf8");
  });
});

describe("hr_list_annotations · single file", () => {
  it("should merge meta and sidecar entries, meta winning an id collision", async () => {
    await writeRaw("doc.html", ANNOTATED_DOC);
    await seedStore("doc.html", [
      sidecarRecord({ id: "ann-01", note: "侧车副本" }),
      sidecarRecord({ id: "an-2", selector: "body > p" }),
    ]);

    const payload = payloadOf(await listOf({ filePath: "doc.html" }));
    expect(payload["docsScanned"]).toBe(1);
    expect(payload["truncated"]).toBe(false);
    const entries = entriesOf(payload);
    const byId = new Map(entries.map((entry) => [entry["id"], entry]));
    // Meta's ann-01 won the collision (its widened note is the meta comment, not 侧车副本).
    expect(byId.get("ann-01")?.["source"]).toBe("meta");
    expect(byId.get("an-2")?.["source"]).toBe("sidecar");
    expect(byId.get("an-2")?.["file"]).toBe("doc.html");
  });

  it("should honor the status filter", async () => {
    await writeRaw("doc.html", ANNOTATED_DOC);
    await seedStore("doc.html", [sidecarRecord({ id: "an-done", status: "resolved" })]);

    const resolved = payloadOf(await listOf({ filePath: "doc.html", status: "resolved" }));
    expect(entriesOf(resolved).map((entry) => entry["id"])).toEqual(["an-done"]);

    const pending = payloadOf(await listOf({ filePath: "doc.html", status: "pending" }));
    expect(entriesOf(pending).map((entry) => entry["id"])).toEqual(["ann-01"]);
  });

  it("should report the relocator's own verdict — whitespace spellings of one quote both relocate (D93)", async () => {
    // `hr_list_annotations` and HTTP `lost` share the single collapsed-domain
    // matcher the relocator uses: the normalized and the raw-spaced spelling of
    // "甲  乙" are the same quote, and the wire relocation is byte-identical to
    // what `docRelocatorOf` computes on the same document.
    const doc =
      '<html><body><article data-hr-id="hr-a"><p data-hr-id="p-1">甲  乙</p>' +
      '<script id="hr-meta" type="application/json">{"version":"1.0","annotations":[' +
      '{"id":"ann-01","nodeId":"p-1","anchor":{"exact":"甲 乙","prefix":"","suffix":"","start":0},"note":"n","status":"pending","createdAt":"2026-11-12T14:30:00Z"}' +
      "]}</script></article></body></html>";
    await writeRaw("doc.html", doc);
    await seedStore("doc.html", [
      sidecarRecord({
        id: "an-side",
        nodeId: "p-1",
        anchor: { exact: "甲  乙", prefix: "", suffix: "", start: 0 },
      }),
    ]);

    const payload = payloadOf(await listOf({ filePath: "doc.html" }));
    const byId = new Map(entriesOf(payload).map((entry) => [entry["id"], entry]));
    const relocate = docRelocatorOf(doc);

    for (const [id, source] of [
      ["ann-01", "meta"],
      ["an-side", "sidecar"],
    ] as const) {
      const entry = byId.get(id);
      expect(entry?.["source"]).toBe(source);
      const annotation = sidecarRecord({
        id,
        nodeId: "p-1",
        anchor: {
          exact: id === "ann-01" ? "甲 乙" : "甲  乙",
          prefix: "",
          suffix: "",
          start: 0,
        },
      });
      const expected = relocate(annotation);
      expect(entry?.["relocation"]).toEqual(
        expected.ok
          ? { ok: true, start: expected.start, end: expected.end, via: expected.via }
          : { ok: false, reason: expected.reason },
      );
      // And the verdict itself: both spellings land on the same raw span.
      expect(entry?.["relocation"]).toEqual({ ok: true, start: 0, end: 4, via: "node" });
    }
  });

  it("should report a corrupt store in diagnostics, not as a crash", async () => {
    await writeRaw("doc.html", FOREIGN_DOC);
    const dir = join(workspace, ".hreader", "annotations");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, storeNameOf("doc.html")), "{{{", "utf8");

    const result = await listOf({ filePath: "doc.html" });
    expect(isErrorResultOf(result)).toBe(false);
    const diagnostics = payloadOf(result)["diagnostics"];
    expect(
      Array.isArray(diagnostics) && diagnostics.some((line) => String(line).includes("侧车")),
    ).toBe(true);
  });

  it("should translate a missing document to the frozen not_found wording", async () => {
    const result = await listOf({ filePath: "nope.html" });

    expect(isErrorResultOf(result)).toBe(true);
    expect(codeOf(result)).toBe("not_found");
    expect(textOf(result)).toContain("nope.html");
  });

  it("should cut a fat record's id/nodeId/selector at the wire cap, like note and exact", async () => {
    await writeRaw("fat.html", FOREIGN_DOC);
    const fat = "x".repeat(5000);
    await seedStore("fat.html", [sidecarRecord({ id: fat, nodeId: fat, selector: fat })]);

    const result = await listOf({ filePath: "fat.html" });

    expect(isErrorResultOf(result)).toBe(false);
    const [entry] = entriesOf(payloadOf(result));
    expect(entry?.["id"]).toBe("x".repeat(200));
    expect(entry?.["nodeId"]).toBe("x".repeat(200));
    expect(entry?.["selector"]).toBe("x".repeat(200));
  });

  it("should surface an unreadable store directory as an error", async () => {
    await writeRaw("foreign.html", FOREIGN_DOC);
    await writeRaw(".hreader", "not a directory");

    const result = await listOf({ filePath: "foreign.html" });
    expect(isErrorResultOf(result)).toBe(true);
    expect(codeOf(result)).toBe("io_failure");
  });
});

describe("hr_list_annotations · workspace scan", () => {
  it("should find sidecar annotations across docs without a filePath", async () => {
    await writeRaw("a.html", FOREIGN_DOC);
    await writeRaw("b.html", ANNOTATED_DOC);
    await seedStore("a.html", [sidecarRecord({ id: "an-a" })]);

    const payload = payloadOf(await listOf({}));
    expect(payload["docsScanned"]).toBe(2);
    const files = entriesOf(payload).map((entry) => entry["file"]);
    expect(files).toContain("a.html");
    expect(files).toContain("b.html");
  });

  it("should diagnose a store record pointing at a missing doc without dropping the good ones", async () => {
    await writeRaw("a.html", FOREIGN_DOC);
    const dir = join(workspace, ".hreader", "annotations");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, storeNameOf("gone.html")),
      serializeSidecarFile("gone.html", [sidecarRecord()]),
      "utf8",
    );
    await seedStore("a.html", [sidecarRecord({ id: "an-ok" })]);

    const payload = payloadOf(await listOf({}));
    expect(entriesOf(payload).map((entry) => entry["id"])).toEqual(["an-ok"]);
    const diagnostics = payload["diagnostics"];
    expect(
      Array.isArray(diagnostics) && diagnostics.some((line) => String(line).includes("gone.html")),
    ).toBe(true);
  });

  it("should flag truncation when the workspace holds more docs than the scan cap", async () => {
    // The cap is core's WORKSPACE_SCAN_LIMITS.docs (500); seeding 501 docs is cheaper than faking fs.
    for (let index = 0; index < 501; index += 1) {
      await writeRaw(`d-${String(index)}.html`, FOREIGN_DOC);
    }
    const payload = payloadOf(await listOf({}));
    expect(payload["docsScanned"]).toBe(500);
    expect(payload["truncated"]).toBe(true);
  });
});

describe("hr_list_annotations · schema boundary", () => {
  it("should reject an empty filePath and an unknown status before any IO", async () => {
    const empty = await listOf({ filePath: "" });
    expect(isErrorResultOf(empty)).toBe(true);

    const bad = await listOf({ status: "wat" });
    expect(isErrorResultOf(bad)).toBe(true);
  });
});

// The path-error contract is frozen on main: `hr_resolve_annotation`'s `filePath` must reach
// core's lexical gate verbatim (code + text + JSON-RPC mapping — `path_outside_workspace` is
// -32602, never -32002), and `hr_outline`'s read gate must keep `目标不在工作区内：<input>` with
// the input echoed, never the resolved absolute path. `hr_list_annotations` is new and follows
// the read-side contract.
describe("path errors · frozen verdicts and wording", () => {
  const seedEscape = async (): Promise<void> => {
    const outside = join(
      workspace,
      "..",
      `escape-outside-${createHash("sha1").update(workspace).digest("hex").slice(0, 8)}`,
    );
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "hosts"), FOREIGN_DOC, "utf8");
    await symlink(outside, join(workspace, "escape"));
    extraDirs.push(outside);
  };

  // Expected texts are thunks: they must be computed after `beforeEach` chdir'd into the
  // workspace — `process.cwd()` is the realpath'd workspace, which is what core echoes.
  // Outside paths show the shared hidden-path token — the host spelling (absolute or `..`-laden)
  // never reaches the model; a relative in-message spelling like `escape/hosts` stays verbatim.
  const HIDDEN = "[路径已隐藏]";
  const ESCAPED =
    `\`file\` 逃出了 workspace：${HIDDEN}` +
    `（workspace 是 ${HIDDEN}；先 cd 到文档所在目录，或用 --workspace <dir>）`;

  const cases = [
    {
      name: "a relative path that escapes",
      filePath: "../missing.html",
      resolveText: () => ESCAPED,
      readText: `目标不在工作区内：${HIDDEN}`,
    },
    {
      name: "an absolute path that misses",
      filePath: "/definitely/not/here.html",
      resolveText: () => ESCAPED,
      readText: `目标不在工作区内：${HIDDEN}`,
    },
    {
      name: "a symlinked dir pointing out of bounds",
      filePath: "escape/hosts",
      resolveText: () => "真实路径落在 workspace 外：escape/hosts",
      readText: `目标不在工作区内：${HIDDEN}`,
    },
    {
      name: "an absolute system path",
      filePath: "/etc/passwd",
      resolveText: () => ESCAPED,
      readText: `目标不在工作区内：${HIDDEN}`,
    },
  ] as const;

  it.each(cases)(
    "should answer path_outside_workspace on hr_resolve_annotation · $name",
    async ({ filePath, resolveText }) => {
      await seedEscape();
      const result = await resolveOf({ filePath, annotationId: "ann-01" });

      expect(isErrorResultOf(result)).toBe(true);
      expect(codeOf(result)).toBe("path_outside_workspace");
      expect(textOf(result)).toBe(`[path_outside_workspace] ${resolveText()}`);
    },
  );

  it.each(cases)(
    "should answer path_outside_workspace on hr_outline · $name",
    async ({ filePath, readText }) => {
      await seedEscape();
      const result = await outlineOf(filePath);

      expect(isErrorResultOf(result)).toBe(true);
      expect(codeOf(result)).toBe("path_outside_workspace");
      expect(textOf(result)).toBe(`[path_outside_workspace] ${readText}`);
    },
  );

  it.each(cases)(
    "should answer path_outside_workspace on hr_list_annotations · $name",
    async ({ filePath, readText }) => {
      await seedEscape();
      const result = await listOf({ filePath });

      expect(isErrorResultOf(result)).toBe(true);
      expect(codeOf(result)).toBe("path_outside_workspace");
      expect(textOf(result)).toBe(`[path_outside_workspace] ${readText}`);
    },
  );
});

// `.hreader/**` docs are hreader's own store files — no sidecar can exist for them, so
// `hr_outline` must skip the sidecar lookup rather than trip `resolveTarget`'s store gate.
describe("hr_outline · .hreader/** docs", () => {
  it("should outline a history snapshot like any readable doc", async () => {
    await mkdir(join(workspace, ".hreader", "history", "deadbeef"), { recursive: true });
    await writeFile(
      join(workspace, ".hreader", "history", "deadbeef", "snap.html"),
      FOREIGN_DOC,
      "utf8",
    );

    const result = await outlineOf(".hreader/history/deadbeef/snap.html");

    expect(isErrorResultOf(result)).toBe(false);
    expect(textOf(result)).toBe(
      JSON.stringify(
        {
          ...buildOutline(parseHtml(FOREIGN_DOC)),
          ...outlineBlocksOf(parseHtml(FOREIGN_DOC), FOREIGN_DOC),
        },
        null,
        2,
      ),
    );
    expect(payloadOf(result)["sidecarAnnotations"]).toBeUndefined();
  });

  it("should outline a template doc under .hreader/templates", async () => {
    await mkdir(join(workspace, ".hreader", "templates", "base"), { recursive: true });
    await writeFile(
      join(workspace, ".hreader", "templates", "base", "index.html"),
      FOREIGN_DOC,
      "utf8",
    );

    const result = await outlineOf(".hreader/templates/base/index.html");

    expect(isErrorResultOf(result)).toBe(false);
    expect(textOf(result)).toBe(
      JSON.stringify(
        {
          ...buildOutline(parseHtml(FOREIGN_DOC)),
          ...outlineBlocksOf(parseHtml(FOREIGN_DOC), FOREIGN_DOC),
        },
        null,
        2,
      ),
    );
  });

  it("should fold a realpath failure inside the sidecar lookup into the error path", async () => {
    await writeRaw("doc.html", ANNOTATED_DOC);
    const spy = vi
      .spyOn(nodePatchDeps.fs, "realpath")
      .mockRejectedValueOnce(Object.assign(new Error("EACCES"), { code: "EACCES" }));
    try {
      const result = await outlineOf("doc.html");

      expect(isErrorResultOf(result)).toBe(true);
      expect(codeOf(result)).toBe("io_failure");
    } finally {
      spy.mockRestore();
    }
  });

  it("should fold a resolveTarget failure inside the sidecar lookup into the error path", async () => {
    await writeRaw("doc.html", ANNOTATED_DOC);
    const spy = vi
      .spyOn(nodePatchDeps.fs, "lstat")
      .mockRejectedValueOnce(Object.assign(new Error("EACCES"), { code: "EACCES" }));
    try {
      const result = await outlineOf("doc.html");

      expect(isErrorResultOf(result)).toBe(true);
      expect(codeOf(result)).toBe("io_failure");
    } finally {
      spy.mockRestore();
    }
  });

  it("should fold a realpath failure inside hr_list_annotations' sidecar lookup too", async () => {
    await writeRaw("doc.html", ANNOTATED_DOC);
    const spy = vi
      .spyOn(nodePatchDeps.fs, "realpath")
      .mockRejectedValueOnce(Object.assign(new Error("EACCES"), { code: "EACCES" }));
    try {
      const result = await listOf({ filePath: "doc.html" });

      expect(isErrorResultOf(result)).toBe(true);
      expect(codeOf(result)).toBe("io_failure");
    } finally {
      spy.mockRestore();
    }
  });
});

// `.hreader/**` docs can't own a sidecar — same skip `hr_outline` got: an empty list, no error,
// and certainly no write-domain `不可 patch` wording leaking through `resolveTarget`.
describe("hr_list_annotations · .hreader/** docs", () => {
  it("should answer an empty list for a doc under .hreader", async () => {
    await mkdir(join(workspace, ".hreader"), { recursive: true });
    await writeFile(join(workspace, ".hreader", "x.html"), FOREIGN_DOC, "utf8");

    const result = await listOf({ filePath: ".hreader/x.html" });

    expect(isErrorResultOf(result)).toBe(false);
    const payload = payloadOf(result);
    expect(payload["annotations"]).toEqual([]);
    expect(payload["docsScanned"]).toBe(0);
    expect(payload["truncated"]).toBe(false);
  });
});

// The whole hostile-store fixture a reviewer seeds by hand: corrupt JSON, an escaping claim, an
// absolute claim, a symlink-out claim, a mis-keyed record, a 6 MB record and a missing doc — plus
// the good doc reached through a lexically-spelled absolute path on a symlinked TMPDIR. None of
// the surfaces may leak a host path: diagnostics carry codes and relative names only.
describe("hr_list_annotations · hostile store leaves no host path", () => {
  it("should keep every emitted surface free of absolute paths", async () => {
    await writeRaw("doc.html", FOREIGN_DOC);
    const dir = join(workspace, ".hreader", "annotations");
    await mkdir(dir, { recursive: true });
    const record = (file: string) => serializeSidecarFile(file, [sidecarRecord()]);
    const outside = join(
      workspace,
      "..",
      `hostile-outside-${createHash("sha1").update(workspace).digest("hex").slice(0, 8)}`,
    );
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "hosts"), FOREIGN_DOC, "utf8");
    await symlink(outside, join(workspace, "escape"));
    extraDirs.push(outside);
    await writeFile(join(dir, "corrupt.json"), "{{{", "utf8");
    await writeFile(join(dir, "escape01.json"), record("../../etc/passwd"), "utf8");
    await writeFile(join(dir, "abs01.json"), record("/etc/passwd"), "utf8");
    await writeFile(join(dir, "link01.json"), record("escape/hosts"), "utf8");
    await writeFile(join(dir, storeNameOf("gone.html")), record("gone.html"), "utf8");
    await writeFile(join(dir, "misnamed.json"), record("doc.html"), "utf8");
    const fat = JSON.stringify({
      version: 1,
      path: "gone2.html",
      annotations: [],
      pad: "x".repeat(6 * 1024 * 1024),
    });
    await writeFile(join(dir, "fat.json"), fat, "utf8");
    await writeFile(join(workspace, ".hreader", "x.html"), FOREIGN_DOC, "utf8");
    await seedStore("doc.html", [sidecarRecord()]);

    const surfaces = await Promise.all([
      listOf({}),
      listOf({ filePath: join(workspace, "doc.html") }),
      listOf({ filePath: ".hreader/x.html" }),
      outlineOf("doc.html"),
      outlineOf(".hreader/x.html"),
    ]);
    const blob = surfaces
      .map((result) => `${JSON.stringify(result)}\n${textOf(result)}`)
      .join("\n");

    const lexical = workspace;
    const real = process.cwd();
    for (const banned of ["/Users", "/private", "/tmp", "/var", lexical, real, outside]) {
      expect(blob).not.toContain(banned);
    }
    const scanPayload = payloadOf(surfaces[0] ?? {});
    expect(entriesOf(scanPayload).map((entry) => entry["id"])).toEqual(["an-side"]);
    const diagnostics = scanPayload["diagnostics"];
    expect(
      Array.isArray(diagnostics) &&
        diagnostics.some((line) =>
          String(line).includes("指向不可达文档 ../../etc/passwd（path_outside_workspace）"),
        ),
    ).toBe(true);
  });
});
