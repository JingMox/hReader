// This layer: `normalizeFile`'s landing orchestration (real fs) — id backfill, `--write`
// gates the write, and a second run is byte-identical.
//
// This must be called **directly inside the test process**: the CLI `hr normalize` cases
// all spawn subprocesses, and v8 only counts lines run in the test process.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { nodePatchDeps } from "../../src/io/node-fs";
import { normalizeFile } from "../../src/ops/normalize-file";
import { withWorkspace, writeTextAt } from "./harness";

const DRAFT = "<article><h1>第一章</h1><p>正文。</p></article>";

const codeOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error: unknown) {
    const code: unknown = Reflect.get(Object(error), "code");
    return typeof code === "string" ? code : "no_code";
  }
  return "no_throw";
};

const normalizeAt = (dir: string, write: boolean): Promise<unknown> =>
  normalizeFile({ workspace: dir, file: "doc.html", write }, nodePatchDeps);

describe("normalizeFile · not a document", () => {
  it("should refuse a file without <article> instead of inventing ids on a fragment", async () => {
    await withWorkspace(async (dir) => {
      await writeTextAt(join(dir, "doc.html"), "<p>随手记一段</p>");

      expect(await codeOf(() => normalizeAt(dir, true))).toBe("invalid_document");
      expect(readFileSync(join(dir, "doc.html"), "utf8")).toBe("<p>随手记一段</p>");
    });
  });
});

describe("normalizeFile · compute without writing", () => {
  it("should report what it would inject and leave the disk untouched", async () => {
    await withWorkspace(async (dir) => {
      await writeTextAt(join(dir, "doc.html"), DRAFT);

      const result = await normalizeAt(dir, false);
      expect(Reflect.get(Object(result), "needsNormalize")).toBe(true);
      expect(Number(Reflect.get(Object(result), "injected"))).toBeGreaterThan(0);
      expect(Reflect.get(Object(result), "changed")).toBe(false);
      expect(String(Reflect.get(Object(result), "html"))).toContain("data-hr-id=");
      // Without `--write`, not a single byte may change.
      expect(readFileSync(join(dir, "doc.html"), "utf8")).toBe(DRAFT);
    });
  });
});

describe("normalizeFile · --write", () => {
  it("should persist the ids, report the post-write state and be a no-op the second time", async () => {
    await withWorkspace(async (dir) => {
      await writeTextAt(join(dir, "doc.html"), DRAFT);

      const first = await normalizeAt(dir, true);
      // `needsNormalize` describes the on-disk state after the write (reporting true would
      // make the user think the write-back did not take effect).
      expect(Reflect.get(Object(first), "needsNormalize")).toBe(false);
      expect(Reflect.get(Object(first), "changed")).toBe(true);
      const written = readFileSync(join(dir, "doc.html"), "utf8");
      expect(written).toContain("data-hr-id=");
      expect(written).toBe(String(Reflect.get(Object(first), "html")));

      const second = await normalizeAt(dir, true);
      expect(Reflect.get(Object(second), "injected")).toBe(0);
      expect(Reflect.get(Object(second), "changed")).toBe(false);
      expect(Reflect.get(Object(second), "needsNormalize")).toBe(false);
      // An already-valid document must be returned byte-for-byte (serializing it again
      // would change the user's quoting/self-closing style).
      expect(readFileSync(join(dir, "doc.html"), "utf8")).toBe(written);
      expect(String(Reflect.get(Object(second), "html"))).toBe(written);
    });
  });
});
