// This layer covers annotation payload boundaries (NUL/oversize), the `lost`
// verdict, anchor structure validation, and resolve's optional fields. Split out
// of `annotations-routes.test.ts` (which hit the 300-line cap); assertion
// conventions are identical.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readAnnotations } from "../../src/annotations";
import { sha256Of } from "../io/harness";
import { cookieOf, httpCall, jsonBodyOf, withServer, type TestServer } from "./harness";
import { withPost } from "./wire";

const ANNOTATION = {
  nodeId: "hr-c",
  anchor: { exact: "正文一", prefix: "", suffix: "", start: 0 },
  note: "批注",
};

const fieldOf = (body: unknown, key: string): unknown =>
  typeof body === "object" && body !== null ? Reflect.get(body, key) : undefined;

const postTo = async (
  ctx: TestServer,
  path: string,
  body: Readonly<Record<string, unknown>>,
): Promise<ReturnType<typeof httpCall>> =>
  httpCall(ctx.port, {
    method: "POST",
    path,
    headers: withPost(ctx.token),
    body: JSON.stringify({ docId: ctx.docId, ...ANNOTATION, ...body }),
  });

const addOne = async (ctx: TestServer): Promise<string> => {
  const response = await postTo(ctx, `/api/doc/${ctx.docId}/annotations`, ANNOTATION);
  const id = fieldOf(jsonBodyOf(response), "id");
  return typeof id === "string" ? id : "";
};

describe("POST annotations · NUL and oversize", () => {
  it("should round-trip a NUL byte inside the note", async () => {
    await withServer(async (ctx) => {
      const response = await postTo(ctx, `/api/doc/${ctx.docId}/annotations`, {
        note: "前\u0000后",
      });

      expect(response.status).toBe(201);
      expect(readAnnotations(readFileSync(ctx.file, "utf8")).annotations[0]?.note).toBe(
        "前\u0000后",
      );
    });
  });

  it("should reject a 100k note with invalid_payload and keep the file", async () => {
    await withServer(async (ctx) => {
      const before = sha256Of(readFileSync(ctx.file));
      const response = await postTo(ctx, `/api/doc/${ctx.docId}/annotations`, {
        note: "n".repeat(100_000),
      });

      expect(response.status).toBe(400);
      expect(response.body).toContain("invalid_payload");
      expect(sha256Of(readFileSync(ctx.file))).toBe(before);
    });
  });
});

describe("GET annotations · lost computation", () => {
  it("should mark an annotation whose block is gone as lost", async () => {
    await withServer(async (ctx) => {
      await postTo(ctx, `/api/doc/${ctx.docId}/annotations`, {
        ...ANNOTATION,
        nodeId: "hr-ghost",
      });
      const response = await httpCall(ctx.port, {
        path: `/api/doc/${ctx.docId}/annotations`,
        headers: { Cookie: cookieOf(ctx.token) },
      });
      const body = jsonBodyOf(response);

      // First prove nodeId lands on disk verbatim (not silently rewritten to ""), or
      // the orphaned assertions below could be taking a different branch.
      expect(
        readAnnotations(readFileSync(ctx.file, "utf8")).annotations.map((it) => it.nodeId),
      ).toEqual(["hr-ghost"]);
      expect(fieldOf(body, "lost")).toHaveLength(1);
      expect(fieldOf(body, "annotations")).toHaveLength(1);
    });
  });

  it("should report in lost the exact id of an annotation whose anchor only exists in another block", async () => {
    await withServer(async (ctx) => {
      // "正文二" lives only in hr-d's block — the lost view is block-scoped, so an
      // annotation nailed to hr-b reads lost even though the quote exists.
      const created = await postTo(ctx, `/api/doc/${ctx.docId}/annotations`, {
        nodeId: "hr-b",
        anchor: { exact: "正文二", prefix: "", suffix: "", start: 0 },
      });
      expect(created.status).toBe(201);
      const id = fieldOf(jsonBodyOf(created), "id");

      const body = jsonBodyOf(
        await httpCall(ctx.port, {
          path: `/api/doc/${ctx.docId}/annotations`,
          headers: { Cookie: cookieOf(ctx.token) },
        }),
      );

      expect(fieldOf(body, "lost")).toEqual([id]);
    });
  });

  it("should not mark an annotation lost when its fused spelling crosses a <br> boundary (D97)", async () => {
    // The annotator's `exact` is a raw slice: a selection across a <br> carries
    // no space for it. The boundary is OPTIONAL whitespace — "第一行第二行" hits
    // its own block's "第一行 第二行", so `lost` stays empty.
    const doc = [
      "<!doctype html>",
      "<html><body>",
      '<article data-hr-id="hr-a"><p data-hr-id="hr-c">第一行<br>第二行</p></article>',
      "</body></html>",
    ].join("\r\n");
    await withServer(
      async (ctx) => {
        const created = await postTo(ctx, `/api/doc/${ctx.docId}/annotations`, {
          nodeId: "hr-c",
          anchor: { exact: "第一行第二行", prefix: "", suffix: "", start: 0 },
        });
        expect(created.status).toBe(201);

        const body = jsonBodyOf(
          await httpCall(ctx.port, {
            path: `/api/doc/${ctx.docId}/annotations`,
            headers: { Cookie: cookieOf(ctx.token) },
          }),
        );

        expect(fieldOf(body, "lost")).toEqual([]);
      },
      (workspace) => {
        writeFileSync(join(workspace, "doc.html"), doc, "utf8");
        writeFileSync(join(workspace, "other.html"), doc, "utf8");
      },
    );
  });

  it("should judge lost with the same whitespace-insensitive rule the relocator uses (D93)", async () => {
    // One matching rule across both views: a run of the model's whitespace set
    // counts as a single space in the anchor AND the haystack. The raw-spaced
    // and the normalized spelling of the same quote now both read found — in
    // `lost` here and in the relocator's `relocation` there. What stays
    // different is scope: the lost view still judges the annotation's own block.
    const spaced = [
      "<!doctype html>",
      "<html><body>",
      '<article data-hr-id="hr-a"><p data-hr-id="hr-c">甲  乙</p></article>',
      "</body></html>",
    ].join("\r\n");
    await withServer(
      async (ctx) => {
        const raw = await postTo(ctx, `/api/doc/${ctx.docId}/annotations`, {
          nodeId: "hr-c",
          anchor: { exact: "甲  乙", prefix: "", suffix: "", start: 0 },
        });
        expect(raw.status).toBe(201);
        const normalized = await postTo(ctx, `/api/doc/${ctx.docId}/annotations`, {
          nodeId: "hr-c",
          anchor: { exact: "甲 乙", prefix: "", suffix: "", start: 0 },
        });
        expect(normalized.status).toBe(201);

        const body = jsonBodyOf(
          await httpCall(ctx.port, {
            path: `/api/doc/${ctx.docId}/annotations`,
            headers: { Cookie: cookieOf(ctx.token) },
          }),
        );
        const lost = fieldOf(body, "lost");

        // Both spellings resolve under the shared rule — nothing reads lost.
        expect(lost).toEqual([]);
        expect(fieldOf(body, "annotations")).toHaveLength(2);

        // The relocator's wire view over the same bytes reports the matching
        // relocation: `lost` holds an id exactly when its `relocation.ok` is false.
        const listed = jsonBodyOf(
          await httpCall(ctx.port, {
            path: `/api/doc/${ctx.docId}/sidecar`,
            headers: { Cookie: cookieOf(ctx.token) },
          }),
        );
        const entries = fieldOf(listed, "annotations");
        const lostIds = Array.isArray(lost) ? lost : [];
        for (const entry of Array.isArray(entries) ? entries : []) {
          const relocation = fieldOf(entry, "relocation");
          expect(fieldOf(relocation, "ok")).toBe(!lostIds.includes(fieldOf(entry, "id")));
          // Offsets index the raw body text: the parser folds "\r\n" to "\n",
          // so the two-space block sits at [1,5).
          expect(relocation).toMatchObject({ ok: true, start: 1, end: 5 });
        }
        expect(entries).toHaveLength(2);
      },
      (workspace) => {
        writeFileSync(join(workspace, "doc.html"), spaced, "utf8");
        writeFileSync(join(workspace, "other.html"), spaced, "utf8");
      },
    );
  });
});

describe("POST annotations · anchor structure validation", () => {
  it.each([
    ["string", "正文"],
    ["array", []],
    ["null", null],
  ])("should reject a %s anchor with invalid_payload", async (_label, anchor) => {
    await withServer(async (ctx) => {
      const before = sha256Of(readFileSync(ctx.file));
      const response = await postTo(ctx, `/api/doc/${ctx.docId}/annotations`, {
        anchor,
      });

      expect(response.status).toBe(400);
      expect(response.body).toContain("invalid_payload");
      expect(sha256Of(readFileSync(ctx.file))).toBe(before);
    });
  });

  it("should default prefix/suffix to empty when only exact and start are sent", async () => {
    await withServer(async (ctx) => {
      const response = await postTo(ctx, `/api/doc/${ctx.docId}/annotations`, {
        anchor: { exact: "正文一", start: 0 },
      });
      const [annotation] = readAnnotations(readFileSync(ctx.file, "utf8")).annotations;

      expect(response.status).toBe(201);
      expect(annotation?.anchor).toEqual({ exact: "正文一", prefix: "", suffix: "", start: 0 });
    });
  });
});

describe("POST .../resolve · no note", () => {
  it("should resolve without a resolutionNote", async () => {
    await withServer(async (ctx) => {
      const id = await addOne(ctx);
      const response = await postTo(ctx, `/api/doc/${ctx.docId}/annotations/${id}/resolve`, {});
      const [annotation] = readAnnotations(readFileSync(ctx.file, "utf8")).annotations;

      expect(response.status).toBe(200);
      expect(annotation?.status).toBe("resolved");
      expect(annotation?.resolutionNote).toBeUndefined();
    });
  });
});

describe("POST /api/doc/:docId · body omits docId (the browser's real request shape)", () => {
  it("should accept annotation add and undo when docId comes only from URL path", async () => {
    await withServer(async (ctx) => {
      const before = sha256Of(readFileSync(ctx.file));
      const addRes = await httpCall(ctx.port, {
        method: "POST",
        path: `/api/doc/${ctx.docId}/annotations`,
        headers: withPost(ctx.token),
        body: JSON.stringify(ANNOTATION),
      });
      const undoRes = await httpCall(ctx.port, {
        method: "POST",
        path: `/api/doc/${ctx.docId}/undo`,
        headers: withPost(ctx.token),
        body: "{}",
      });

      expect(addRes.status).toBe(201);
      expect(undoRes.status).toBe(200);
      expect(sha256Of(readFileSync(ctx.file))).toBe(before);
    });
  });
});
