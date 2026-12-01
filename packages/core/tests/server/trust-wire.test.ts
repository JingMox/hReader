// This layer covers trust's adversarial surface — concurrent grants never lose
// each other, a read-only trust.json 500s without losing old grants, a
// path-keyed grant stays valid after an API write changed the bytes, and
// foreign docs in subdirectories can be granted.

import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { defaultSeed, docPageOf, httpCall, jsonBodyOf, withServer } from "./harness";
import { withPost } from "./wire";

const FOREIGN =
  '<!doctype html><html><body><div class="app"><script>1</script>外来</div></body></html>';

const twoForeignSeed = (workspace: string): void => {
  defaultSeed(workspace);
  writeFileSync(join(workspace, "a.html"), FOREIGN, "utf8");
  writeFileSync(join(workspace, "b.html"), `${FOREIGN}<!-- b -->`, "utf8");
};

const subForeignSeed = (workspace: string): void => {
  defaultSeed(workspace);
  mkdirSync(join(workspace, "sub"));
  writeFileSync(join(workspace, "sub", "deep.html"), FOREIGN, "utf8");
};

const grant = (port: number, token: string, docId: string): Promise<number> =>
  httpCall(port, {
    method: "POST",
    path: `/api/doc/${encodeURIComponent(docId)}/trust`,
    headers: withPost(token),
    body: JSON.stringify({ level: "local" }),
  }).then((response) => response.status);

const cspOf = async (port: number, token: string, docId: string): Promise<string> => {
  const response = await docPageOf(port, token, docId);
  return String(response.headers["content-security-policy"] ?? "");
};

const trustFileOf = (workspace: string): string => join(workspace, ".hreader", "trust.json");

describe("trust · concurrent grants", () => {
  it("should keep both grants when two docs are granted in parallel", async () => {
    await withServer(async (ctx) => {
      const [first, second] = await Promise.all([
        grant(ctx.port, ctx.token, "a.html"),
        grant(ctx.port, ctx.token, "b.html"),
      ]);

      expect([first, second]).toEqual([200, 200]);
      // trust.lock serializes the shared table: both writes land and trust.json is
      // still valid JSON.
      const table: unknown = JSON.parse(readFileSync(trustFileOf(ctx.workspace), "utf8"));
      expect(Object.keys(table as Record<string, unknown>)).toHaveLength(2);
      expect(await cspOf(ctx.port, ctx.token, "a.html")).toContain("sandbox allow-scripts");
      expect(await cspOf(ctx.port, ctx.token, "b.html")).toContain("sandbox allow-scripts");
    }, twoForeignSeed);
  });
});

describe("trust · unwritable store", () => {
  it("should answer 500 and keep old grants when trust.json is read-only", async () => {
    await withServer(async (ctx) => {
      // Grant a.html first so a valid trust.json lands, then make the file itself
      // read-only.
      expect(await grant(ctx.port, ctx.token, "a.html")).toBe(200);
      const before = readFileSync(trustFileOf(ctx.workspace), "utf8");
      chmodSync(trustFileOf(ctx.workspace), 0o444);
      try {
        const denied = await httpCall(ctx.port, {
          method: "POST",
          path: "/api/doc/b.html/trust",
          headers: withPost(ctx.token),
          body: JSON.stringify({ level: "local" }),
        });

        expect(denied.status).toBe(500);
        // The read-only bit stops the write itself: not one byte of the old grants
        // moved, and b.html was not half-written into the table.
        expect(readFileSync(trustFileOf(ctx.workspace), "utf8")).toBe(before);
        expect(await cspOf(ctx.port, ctx.token, "a.html")).toContain("sandbox allow-scripts");
        expect(await cspOf(ctx.port, ctx.token, "b.html")).not.toContain("allow-scripts");
      } finally {
        chmodSync(trustFileOf(ctx.workspace), 0o644);
      }
    }, twoForeignSeed);
  });
});

describe("trust · write entries", () => {
  const shaOf = (workspace: string, docId: string): string =>
    createHash("sha256")
      .update(readFileSync(join(workspace, docId)))
      .digest("hex");

  it("should refuse patch to foreign docs before touching the file, while style remains allowed", async () => {
    await withServer(async (ctx) => {
      expect(await grant(ctx.port, ctx.token, "a.html")).toBe(200);
      const shaBefore = shaOf(ctx.workspace, "a.html");
      const patch = await httpCall(ctx.port, {
        method: "POST",
        path: "/api/patch",
        headers: withPost(ctx.token),
        body: JSON.stringify({
          docId: "a.html",
          action: "append",
          targetId: "hr-d",
          fragment: "<b>x</b>",
        }),
      });

      // Foreign docs still have no content-write entry: derive finds no <article> →
      // 422, and the rejection happens before writeAtomic.
      expect(patch.status).toBe(422);
      expect(jsonBodyOf(patch)).toMatchObject({ code: "invalid_document" });
      expect(shaOf(ctx.workspace, "a.html")).toBe(shaBefore);
      expect(await cspOf(ctx.port, ctx.token, "a.html")).toContain("sandbox allow-scripts");

      // Theme switching is the sanctioned exception: it only writes inside the
      // `<style id="hr-theme">` region and returns 200. It changes bytes but not
      // the path — the path-keyed grant must survive, and the CSP still contains
      // allow-scripts.
      const style = await httpCall(ctx.port, {
        method: "POST",
        path: "/api/style",
        headers: withPost(ctx.token),
        body: JSON.stringify({ docId: "a.html", visualId: "atelier-editorial" }),
      });
      expect(style.status).toBe(200);
      expect(jsonBodyOf(style)).toMatchObject({ changed: true, changedNodes: [] });
      expect(shaOf(ctx.workspace, "a.html")).not.toBe(shaBefore);
      expect(await cspOf(ctx.port, ctx.token, "a.html")).toContain("sandbox allow-scripts");
    }, twoForeignSeed);
  });

  it("should still refuse patch and annotation-add when the foreign doc carries a stray data-hr-id", async () => {
    await withServer(async (ctx) => {
      writeFileSync(
        join(ctx.workspace, "c.html"),
        '<!doctype html><html><body><div data-hr-id="hr-d"><script>1</script>x</div></body></html>',
        "utf8",
      );
      expect(await grant(ctx.port, ctx.token, "c.html")).toBe(200);
      const shaBefore = shaOf(ctx.workspace, "c.html");
      const patch = await httpCall(ctx.port, {
        method: "POST",
        path: "/api/patch",
        headers: withPost(ctx.token),
        body: JSON.stringify({
          docId: "c.html",
          action: "append",
          targetId: "hr-d",
          fragment: "<b>x</b>",
        }),
      });
      const add = await httpCall(ctx.port, {
        method: "POST",
        path: "/api/doc/c.html/annotations",
        headers: withPost(ctx.token),
        body: JSON.stringify({ nodeId: "hr-d", anchor: { exact: "x", start: 0 }, note: "n" }),
      });

      // An hr-id can fool location but not derivation: no <article> → 422. Not even
      // an annotation (hr-meta) may be written into a foreign doc.
      expect(patch.status).toBe(422);
      expect(jsonBodyOf(patch)).toMatchObject({ code: "invalid_document" });
      expect(add.status).toBe(422);
      expect(jsonBodyOf(add)).toMatchObject({ code: "invalid_document" });
      expect(shaOf(ctx.workspace, "c.html")).toBe(shaBefore);
      expect(await cspOf(ctx.port, ctx.token, "c.html")).toContain("sandbox allow-scripts");
    }, twoForeignSeed);
  });

  it("should refuse the fragment-annotation entry on a foreign doc without writing", async () => {
    await withServer(async (ctx) => {
      expect(await grant(ctx.port, ctx.token, "a.html")).toBe(200);
      const shaBefore = shaOf(ctx.workspace, "a.html");
      const response = await httpCall(ctx.port, {
        method: "POST",
        path: "/api/annotation",
        headers: withPost(ctx.token),
        body: JSON.stringify({ docId: "a.html", start: 0, end: 3, text: "外来" }),
      });

      // A fragment annotation would stuff hr-meta into the foreign doc, then 422
      // (derive runs after the write): post-gate rejection comes first and the
      // bytes stay unchanged.
      expect(response.status).toBe(422);
      expect(jsonBodyOf(response)).toMatchObject({ code: "invalid_document" });
      expect(shaOf(ctx.workspace, "a.html")).toBe(shaBefore);
      expect(await cspOf(ctx.port, ctx.token, "a.html")).toContain("sandbox allow-scripts");
    }, twoForeignSeed);
  });
});

describe("trust · subdirectories", () => {
  it("should grant trust for a subdirectory foreign doc", async () => {
    await withServer(async (ctx) => {
      expect(await grant(ctx.port, ctx.token, "sub/deep.html")).toBe(200);
      expect(await cspOf(ctx.port, ctx.token, "sub/deep.html")).toContain("sandbox allow-scripts");
    }, subForeignSeed);
  });
});
