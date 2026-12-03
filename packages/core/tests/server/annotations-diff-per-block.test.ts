// `/diff` must return the diff of **the block this annotation sits on**, not the
// whole document. A whole-document diff has two observable consequences: two
// annotations on different blocks get the same result, and the panel has no
// `nodeId` to mark a block with. Plus a short-document guard: `degraded` should
// not be true at this scale (audit measured 2,000 chars → false).

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { TextChunk } from "../../src/annotations";
import { cookieOf, httpCall, jsonBodyOf, withServer, type TestServer } from "./harness";
import { withPost } from "./wire";

const fieldOf = (body: unknown, key: string): unknown =>
  typeof body === "object" && body !== null ? Reflect.get(body, key) : undefined;

const isChunk = (value: unknown): value is TextChunk => {
  const kind = fieldOf(value, "kind");
  return (
    typeof fieldOf(value, "text") === "string" &&
    (kind === "ins" || kind === "del" || kind === "same")
  );
};

const chunksOf = (body: unknown): readonly TextChunk[] => {
  const raw = fieldOf(body, "chunks");
  if (!Array.isArray(raw) || !raw.every(isChunk))
    throw new Error("chunks payload has an unexpected shape");
  return raw;
};

const textOf = (body: unknown): string =>
  chunksOf(body)
    .map((chunk) => chunk.text)
    .join("");

const addAt = async (ctx: TestServer, nodeId: string, exact: string): Promise<string> => {
  const response = await httpCall(ctx.port, {
    method: "POST",
    path: `/api/doc/${ctx.docId}/annotations`,
    headers: withPost(ctx.token),
    body: JSON.stringify({
      docId: ctx.docId,
      nodeId,
      anchor: { exact, prefix: "", suffix: "", start: 0 },
      note: "批注",
    }),
  });
  expect(response.status).toBe(201);
  const id = fieldOf(jsonBodyOf(response), "id");
  if (typeof id !== "string") throw new Error("response is missing id");
  return id;
};

const patchBlock = async (ctx: TestServer, targetId: string, fragment: string): Promise<void> => {
  const response = await httpCall(ctx.port, {
    method: "POST",
    path: "/api/patch",
    headers: withPost(ctx.token),
    body: JSON.stringify({ docId: ctx.docId, action: "replace", targetId, fragment }),
  });
  expect(response.status).toBe(200);
};

const deleteBlock = async (ctx: TestServer, targetId: string): Promise<void> => {
  const response = await httpCall(ctx.port, {
    method: "POST",
    path: "/api/patch",
    headers: withPost(ctx.token),
    body: JSON.stringify({ docId: ctx.docId, action: "delete", targetId }),
  });
  expect(response.status).toBe(200);
};

const diffOf = async (ctx: TestServer, anId: string): Promise<unknown> => {
  const response = await httpCall(ctx.port, {
    path: `/api/doc/${ctx.docId}/notes/${anId}/diff`,
    headers: { Cookie: cookieOf(ctx.token) },
  });
  expect(response.status).toBe(200);
  return jsonBodyOf(response);
};

/** The block's real id in the current document: patch recomputes block IDs, so the old id is usually gone from the doc (D.4). */
const currentNodeIdOf = (ctx: TestServer, text: string): string => {
  const html = readFileSync(ctx.file, "utf8");
  const match = new RegExp(`data-hr-id="([^"]+)"[^>]*>${text}<`).exec(html);
  if (match?.[1] === undefined)
    throw new Error(`no block in the current document matches: ${text}`);
  return match[1];
};

/** Two annotations on different blocks, both blocks changed: a whole-doc diff would give them the same result. */
const twoBlockDiffs = async (
  ctx: TestServer,
): Promise<{
  readonly left: unknown;
  readonly right: unknown;
  readonly leftNodeId: string;
  readonly rightNodeId: string;
}> => {
  const leftId = await addAt(ctx, "hr-c", "正文一");
  const rightId = await addAt(ctx, "hr-d", "正文二");
  await patchBlock(ctx, "hr-c", '<p data-hr-id="hr-c">左块新说</p>');
  await patchBlock(ctx, "hr-d", '<p data-hr-id="hr-d">右块新说</p>');
  return {
    left: await diffOf(ctx, leftId),
    right: await diffOf(ctx, rightId),
    leftNodeId: currentNodeIdOf(ctx, "左块新说"),
    rightNodeId: currentNodeIdOf(ctx, "右块新说"),
  };
};

/** Delete the annotated block: `hr-d` is really gone (`hr-c` stays; positional re-identification must not mistake it for `hr-d`). */
const diffOfDeletedBlock = async (ctx: TestServer): Promise<unknown> => {
  const anId = await addAt(ctx, "hr-d", "正文二");
  await deleteBlock(ctx, "hr-d");
  return diffOf(ctx, anId);
};

/** The "block granularity" check: `nodeId` is **its own** id and `after` holds
 *  only its own new text. Patch keeps the target id ⇒ direct hit, no degradation
 *  (the old "re-identification" reading has no remaining path). */
const expectOwnBlockOnly = (
  left: unknown,
  right: unknown,
  ids: { readonly leftNodeId: string; readonly rightNodeId: string },
): void => {
  expect(fieldOf(left, "nodeId")).toBe(ids.leftNodeId);
  expect(fieldOf(right, "nodeId")).toBe(ids.rightNodeId);
  // IDs belong to the product: `replace` no longer re-anchors, so the on-disk id is
  // the one the annotation was written against.
  expect(ids.leftNodeId).toBe("hr-c");
  expect(ids.rightNodeId).toBe("hr-d");
  // The wire no longer carries reason/originNodeId; `degraded` is the contract.
  expect(fieldOf(left, "originNodeId")).toBeUndefined();
  expect(fieldOf(right, "originNodeId")).toBeUndefined();
  expect(fieldOf(left, "degraded")).toBe(false);
  expect(fieldOf(right, "degraded")).toBe(false);
  expect(textOf(left)).toContain("左块新说");
  expect(textOf(left)).not.toContain("右块新说");
  expect(textOf(right)).toContain("右块新说");
  expect(textOf(right)).not.toContain("左块新说");
  expect(textOf(left)).not.toBe(textOf(right));
  expect(fieldOf(left, "reason")).toBeUndefined();
};

describe("GET …/diff · granularity is the block", () => {
  it("should diff only the annotation's own block", async () => {
    await withServer(async (ctx) => {
      const { left, right, leftNodeId, rightNodeId } = await twoBlockDiffs(ctx);

      expectOwnBlockOnly(left, right, { leftNodeId, rightNodeId });
    });
  });

  it("should keep degraded false when the annotated block itself is untouched", async () => {
    await withServer(async (ctx) => {
      const anId = await addAt(ctx, "hr-c", "正文一");
      // Patch only the other block: the annotated block hits by ID in both snapshot
      // and current doc ⇒ no degradation to declare.
      await patchBlock(ctx, "hr-d", '<p data-hr-id="hr-d">右块新说</p>');

      const body = await diffOf(ctx, anId);

      expect(fieldOf(body, "nodeId")).toBe("hr-c");
      expect(fieldOf(body, "after")).toBe("正文一");
      expect(fieldOf(body, "degraded")).toBe(false);
      expect(fieldOf(body, "reason")).toBeUndefined();
      // On a hit the old and new ids are the same, so no extra field is warranted
      // (D.4: hit → no `originNodeId`).
      expect(fieldOf(body, "originNodeId")).toBeUndefined();
    });
  });
});

// The last two of three tiers (re-identify / missing) get their own `describe`:
// they are the field semantics D.4 added, a different thing from "whole-doc diff
// becomes block-level diff", and sharing a block would exceed
// `max-lines-per-function`.
// "Same position" must mean **document order**, and `flattenOf` must not mutate
// the model: with `reverse()` instead of `toReversed()` the child arrays get
// reversed in place, so a second flatten of the same model (one `blockOf` + one
// `findIndex`) returns a different order, the positional index lands on the
// neighbour `hr-d` (same tag, different text) → `before` picks up somebody
// else's history. Hence `before` is asserted here too.
//
// Mutant table (the M1 family):
//   M1a `children.reverse()` (in place)      → KILLED (model children frozen, server 500)
//   M1b `[...children].reverse()` (copying)  → **equivalent mutant, unkillable**:
//       same semantics as `toReversed()`. If `flattenOf` ever switches to a reused
//       mutable array (or in-place `splice`/`sort`), M1b becomes killable —
//       promote it then (this comment is the clue for that day).
//   M1c index flip (reverse document order)  → KILLED (this case +
//       `should diff only the annotation's own block`)
describe("GET …/diff · tier two: re-identify by document order", () => {
  it("should reidentify by document-order position when only the fragment subtree's id was rebuilt", async () => {
    // `replace` keeps the fragment root's id, but **ids inside the subtree are still
    // recomputed** — when the annotation anchors inside a subtree, its old id is
    // off disk. This is now the only path that still reaches positional
    // re-identification (D.4 tier two).
    const NESTED = [
      "<!doctype html>",
      "<html><head><title>t</title></head><body>",
      '<article data-hr-id="hr-a"><h2 data-hr-id="hr-b">标题</h2>',
      '<blockquote data-hr-id="hr-quote"><p data-hr-id="hr-deep">深块</p></blockquote></article>',
      "</body></html>",
    ].join("\r\n");
    await withServer(
      async (ctx) => {
        const anId = await addAt(ctx, "hr-deep", "深块");
        await patchBlock(ctx, "hr-quote", "<blockquote><p>深块新说</p></blockquote>");
        const newNodeId = currentNodeIdOf(ctx, "深块新说");

        const body = await diffOf(ctx, anId);

        expect(fieldOf(body, "before")).toBe("深块");
        expect(newNodeId).not.toBe("hr-deep");
        expect(fieldOf(body, "after")).toBe("深块新说");
        expect(fieldOf(body, "degraded")).toBe(true);
        expect(fieldOf(body, "nodeId")).toBe(newNodeId);
        expect(fieldOf(body, "originNodeId")).toBeUndefined();
        expect(fieldOf(body, "reason")).toBeUndefined();
      },
      (workspace) => {
        writeFileSync(join(workspace, "doc.html"), NESTED, "utf8");
      },
    );
  });
});

describe("GET …/diff · tier three: block missing", () => {
  it("should report block_missing when the annotated block is gone", async () => {
    await withServer(async (ctx) => {
      const body = await diffOfDeletedBlock(ctx);
      expect(fieldOf(body, "after")).toBe("");
      expect(fieldOf(body, "degraded")).toBe(true);
      // The wire no longer carries reason/originNodeId; `degraded` is the contract.
      expect(fieldOf(body, "reason")).toBeUndefined();
      expect(typeof fieldOf(body, "degradedReason")).toBe("string");
      // No stand-in to give: `nodeId` can only echo the old id (D.4); the old id gets
      // no separate field.
      expect(fieldOf(body, "nodeId")).toBe("hr-d");
      expect(fieldOf(body, "originNodeId")).toBeUndefined();
    });
  });
});
