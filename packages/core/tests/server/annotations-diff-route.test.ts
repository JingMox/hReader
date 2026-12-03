// This layer covers the server-side diff route `GET /api/doc/<docId>/notes/<anId>/diff`
// (route-table entry 17). It only asserts "the server really computed a diff":
// the chunks must re-concatenate verbatim into before/after, and the boundary is
// "no history → before is empty".
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { TextChunk } from "../../src/annotations";
import { sha256Of } from "../io/harness";
import {
  cookieOf,
  httpCall,
  jsonBodyOf,
  withServer,
  type HttpResponse,
  type TestServer,
} from "./harness";
import { withPost } from "./wire";

const ANNOTATION = {
  nodeId: "hr-c",
  anchor: { exact: "正文一", prefix: "", suffix: "", start: 0 },
  note: "批注",
};

const fieldOf = (body: unknown, key: string): unknown =>
  typeof body === "object" && body !== null ? Reflect.get(body, key) : undefined;

const stringFieldOf = (body: unknown, key: string): string => {
  const value = fieldOf(body, key);
  return typeof value === "string" ? value : `<missing:${key}>`;
};

const isChunk = (value: unknown): value is TextChunk => {
  const kind = fieldOf(value, "kind");
  return (
    typeof fieldOf(value, "text") === "string" &&
    (kind === "ins" || kind === "del" || kind === "same")
  );
};

/** The chunk array in the response: if the shape is wrong it explodes here, not in a pile of `as` casts at the assert site. */
const chunksOf = (body: unknown): readonly TextChunk[] => {
  const raw = fieldOf(body, "chunks");
  if (!Array.isArray(raw) || !raw.every(isChunk))
    throw new Error("chunks payload has an unexpected shape");
  return raw;
};

/** Chunk re-concatenation rule: `del` belongs to before, `ins`/`same` to after; both sides must reproduce verbatim. */
const rebuild = (chunks: readonly TextChunk[], side: "before" | "after"): string =>
  chunks
    .filter((chunk) => (side === "before" ? chunk.kind !== "ins" : chunk.kind !== "del"))
    .map((chunk) => chunk.text)
    .join("");

const addOne = async (ctx: TestServer): Promise<string> => {
  const response = await httpCall(ctx.port, {
    method: "POST",
    path: `/api/doc/${ctx.docId}/annotations`,
    headers: withPost(ctx.token),
    body: JSON.stringify({ docId: ctx.docId, ...ANNOTATION }),
  });
  expect(response.status).toBe(201);
  return stringFieldOf(jsonBodyOf(response), "id");
};

/** Patch the text once first (lands a snapshot) so "previous revision" really differs from current. */
const patchBody = async (ctx: TestServer): Promise<void> => {
  const response = await httpCall(ctx.port, {
    method: "POST",
    path: "/api/patch",
    headers: withPost(ctx.token),
    body: JSON.stringify({
      docId: ctx.docId,
      action: "replace",
      targetId: "hr-c",
      fragment: '<p data-hr-id="hr-c">新正文</p>',
    }),
  });
  expect(response.status).toBe(200);
};

const diffOf = async (ctx: TestServer, anId: string): Promise<HttpResponse> =>
  await httpCall(ctx.port, {
    path: `/api/doc/${ctx.docId}/notes/${anId}/diff`,
    headers: { Cookie: cookieOf(ctx.token) },
  });

interface ChangedDiff {
  readonly anId: string;
  readonly body: unknown;
}

/** One patch, then fetch the diff: the happy-path cases share this setup. */
const changedDiff = async (ctx: TestServer): Promise<ChangedDiff> => {
  const anId = await addOne(ctx);
  await patchBody(ctx);
  const response = await diffOf(ctx, anId);
  expect(response.status).toBe(200);
  return { anId, body: jsonBodyOf(response) };
};

describe("GET …/diff · happy path", () => {
  it("should diff the current revision against the newest snapshot", async () => {
    await withServer(async (ctx) => {
      const { body } = await changedDiff(ctx);
      const chunks = chunksOf(body);

      expect(rebuild(chunks, "after")).toBe(fieldOf(body, "after"));
      expect(rebuild(chunks, "before")).toBe(fieldOf(body, "before"));
      expect(String(fieldOf(body, "before"))).toContain("正文一");
      expect(String(fieldOf(body, "after"))).toContain("新正文");
      // `replace` keeps the target id ⇒ direct hit by id, no re-identification, no
      // degradation.
      expect(fieldOf(body, "degraded")).toBe(false);
      // The wire no longer carries reason/originNodeId; `degraded` is the contract.
      expect(fieldOf(body, "reason")).toBeUndefined();
      expect(fieldOf(body, "degradedReason")).toBeUndefined();
      expect(typeof fieldOf(body, "revision")).toBe("string");
    });
  });

  it("should leave the file byte-identical when only reading the diff", async () => {
    await withServer(async (ctx) => {
      const { anId, body } = await changedDiff(ctx);
      const beforeRead = sha256Of(readFileSync(ctx.file));

      const again = await diffOf(ctx, anId);

      expect(again.status).toBe(200);
      // Two reads of the same history → the same diff; the file is untouched by reads.
      expect(chunksOf(jsonBodyOf(again))).toEqual(chunksOf(body));
      expect(sha256Of(readFileSync(ctx.file))).toBe(beforeRead);
    });
  });
});

describe("GET …/diff · boundaries and errors", () => {
  it("should use an empty before when the document has no history at all", async () => {
    await withServer(async (ctx) => {
      const anId = await addOne(ctx);
      // Delete all snapshots: `previousTextOf` must yield an empty string (not throw,
      // nor pass off the current draft as history).
      rmSync(join(ctx.workspace, ".hreader", "history"), { recursive: true, force: true });
      const before = sha256Of(readFileSync(ctx.file));

      const response = await diffOf(ctx, anId);
      const body = jsonBodyOf(response);
      const chunks = chunksOf(body);

      expect(response.status).toBe(200);
      expect(fieldOf(body, "before")).toBe("");
      expect(rebuild(chunks, "before")).toBe("");
      expect(rebuild(chunks, "after")).toBe(fieldOf(body, "after"));
      // The whole doc counts as "inserted": even degraded output must be ins/same only,
      // never del.
      expect(chunks.some((chunk) => chunk.kind === "del")).toBe(false);
      expect(sha256Of(readFileSync(ctx.file))).toBe(before);
    });
  });

  it("should report not_found for an unknown annotation id without touching the file", async () => {
    await withServer(async (ctx) => {
      await addOne(ctx);
      const before = sha256Of(readFileSync(ctx.file));

      const response = await diffOf(ctx, "an-00000000");

      expect(response.status).toBe(404);
      expect(response.body).toContain("not_found");
      expect(sha256Of(readFileSync(ctx.file))).toBe(before);
    });
  });
});

describe("GET …/diff · auth and unknown doc", () => {
  it("should reject an unauthenticated diff read", async () => {
    await withServer(async (ctx) => {
      const anId = await addOne(ctx);

      const response = await httpCall(ctx.port, {
        path: `/api/doc/${ctx.docId}/notes/${anId}/diff`,
      });

      expect(response.status).toBe(401);
      expect(response.body).toContain("unauthorized");
    });
  });

  it("should report not_a_file for an unknown docId", async () => {
    await withServer(async (ctx) => {
      const response = await httpCall(ctx.port, {
        path: `/api/doc/missing.html/notes/an-1/diff`,
        headers: { Cookie: cookieOf(ctx.token) },
      });

      expect(response.status).toBe(404);
      expect(response.body).toContain("not_a_file");
    });
  });
});
