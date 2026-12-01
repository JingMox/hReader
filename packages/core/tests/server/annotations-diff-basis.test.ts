// This layer covers the edges in `annotation-basis.ts` that have **no existing
// snapshot to compare against** — they decide whether the user sees "the whole
// block is new", "the block is gone", or "re-identified by slot".
// `degradedReason` is a sentence shown directly to humans; a wrong tier tells the
// user "历史里找不到该块" when the right answer is "no visible change", and a
// plain "patch once then diff" never reaches these paths.
//
// Fixtures live in `diff-basis-support.ts` (shared; the sides differ only in
// history shape).

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  addAt,
  chunkTextOf,
  diffOf,
  DOC_META_ORPHAN,
  DOC_WITH_META,
  docWithOrphanMeta,
  fieldOf,
  patchOf,
} from "./diff-basis-support";
import { withServer } from "./harness";

describe("diff basis · empty history", () => {
  it("should give only the current block text when the workspace has no snapshot at all", async () => {
    // No basis means no "change" to speak of: `before` is an empty string and
    // `degraded:false`, unless the implementation invented a fake basis.
    await withServer(
      async (ctx) => {
        const body = await diffOf(ctx, "an-selfseeded");

        expect(fieldOf(body, "nodeId")).toBe("hr-c");
        expect(fieldOf(body, "before")).toBe("");
        expect(fieldOf(body, "degraded")).toBe(false);
        expect(fieldOf(body, "reason")).toBeUndefined();
        expect(chunkTextOf(body)).toBe("正文一");
      },
      (workspace) => {
        writeFileSync(join(workspace, "doc.html"), DOC_WITH_META("an-selfseeded", "hr-c"), "utf8");
      },
    );
  });
});

describe("diff basis · which basis is used", () => {
  it("should take before from the snapshot, not from the current file", async () => {
    // "The basis comes from history, not the current file": hand-edited text must not
    // serve as the basis (`before` must be the old text from the snapshot).
    await withServer(async (ctx) => {
      const anId = await addAt(ctx, "hr-c", "主批注");
      // Patch only a sibling: first land a snapshot of "正文一", then bypass hr and
      // hand-edit `hr-c`.
      await patchOf(ctx, "replace", "hr-b", "<p>标题改</p>");
      const current = readFileSync(ctx.file, "utf8");
      writeFileSync(ctx.file, current.replace("正文一", "手改的第三版"), "utf8");

      const body = await diffOf(ctx, anId);

      expect(fieldOf(body, "nodeId")).toBe("hr-c");
      expect(fieldOf(body, "before")).toBe("正文一");
      expect(fieldOf(body, "after")).toBe("手改的第三版");
      // The wire no longer carries reason/originNodeId; `degraded` is the
      // contract. Same id ⇒ no degradation.
      expect(fieldOf(body, "reason")).toBeUndefined();
      expect(fieldOf(body, "degraded")).toBe(false);
    });
  });
});

/** Two `p`s, one nested a level deeper: same tag, same "nth paragraph", only the nesting level differs. */
const DOC_NESTED = [
  "<!doctype html>",
  "<html><head><title>t</title></head><body>",
  '<article data-hr-id="hr-a"><blockquote data-hr-id="hr-quote"><p data-hr-id="hr-deep">深块</p></blockquote>',
  '<p data-hr-id="hr-shallow">浅块</p></article>',
  "</body></html>",
].join("\r\n");

describe("diff basis · annotated block deleted outside the workspace", () => {
  it("should report block_missing when the block is gone and no snapshot exists", async () => {
    // The user edited the file outside hreader and deleted the annotated block
    // before the workspace produced any snapshot. Neither side has text to compare
    // (`before`/`after` are empty), but this is **not** "no change" — the block is
    // gone and must degrade as `block_missing`.
    await withServer(
      async (ctx) => {
        const body = await diffOf(ctx, "an-gone");

        expect(fieldOf(body, "nodeId")).toBe("hr-gone");
        expect(fieldOf(body, "before")).toBe("");
        expect(fieldOf(body, "after")).toBe("");
        // The wire no longer carries reason/originNodeId; `degraded` is the contract.
        expect(fieldOf(body, "reason")).toBeUndefined();
        expect(fieldOf(body, "degraded")).toBe(true);
        expect(chunkTextOf(body)).toBe("");
      },
      (workspace) => {
        writeFileSync(join(workspace, "doc.html"), DOC_META_ORPHAN, "utf8");
      },
    );
  });
});

describe("diff basis · same tag, different level", () => {
  it("should not hand a shallow block the identity of a deleted nested one", async () => {
    // The `depth` half of the positional fallback: matching only on tag would mistake
    // "深块" for a "浅块 that moved up".
    await withServer(
      async (ctx) => {
        const anId = await addAt(ctx, "hr-deep", "深块批注");
        await patchOf(ctx, "replace", "hr-quote", "<p>浅替</p>");

        const body = await diffOf(ctx, anId);

        expect(fieldOf(body, "nodeId")).toBe("hr-deep");
        // The wire no longer carries reason/originNodeId; `degraded` is the contract.
        expect(fieldOf(body, "reason")).toBeUndefined();
        expect(fieldOf(body, "degraded")).toBe(true);
        expect(fieldOf(body, "before")).toBe("深块");
      },
      (workspace) => {
        writeFileSync(join(workspace, "doc.html"), DOC_NESTED, "utf8");
      },
    );
  });
});

describe("diff basis · slot edited in place in a newer snapshot", () => {
  it("should take before from the latest snapshot text at that slot", async () => {
    // One side of `beforeOfSlot`: when the same slot is still findable in a newer
    // snapshot, the basis is that snapshot's text (here `hr-d`).
    let body: unknown = null;
    await withServer(async (ctx) => {
      const anId = await addAt(ctx, "hr-c", "主批注");
      await patchOf(ctx, "delete", "hr-c");
      await patchOf(ctx, "replace", "hr-d", "<p>后来的段落</p>");
      body = await diffOf(ctx, anId);
    });
    // Re-identification succeeded: `nodeId` is the slot's real id; `before` is the
    // newer snapshot's text, not the anchored old text.
    expect(fieldOf(body, "nodeId")).toBe("hr-d");
    expect(fieldOf(body, "before")).toBe("正文二");
    expect(fieldOf(body, "after")).toBe("后来的段落");
    expect(fieldOf(body, "degraded")).toBe(true);
  });
});

describe("diff basis · block in the doc but not in history", () => {
  it("should report block_missing when the block only exists in the current file", async () => {
    // "In the doc but not in history": must report missing basis, and `before` is
    // an empty string, not the doc text itself.
    await withServer(
      async (ctx) => {
        // Build history first: one patch lands a snapshot, and that snapshot has no
        // `hr-hand` at all (it only exists in the hand-edited file).
        await patchOf(ctx, "replace", "hr-b", "<p>标题改</p>");
        const current = readFileSync(ctx.file, "utf8");
        expect(current).not.toContain('data-hr-id="hr-hand"');
        writeFileSync(
          ctx.file,
          current.replace(
            '<p data-hr-id="hr-c">正文一</p>',
            '<p data-hr-id="hr-c">正文一</p><p data-hr-id="hr-hand">手改回来的块</p>',
          ),
          "utf8",
        );

        const body = await diffOf(ctx, "an-hand");

        expect(fieldOf(body, "nodeId")).toBe("hr-hand");
        expect(fieldOf(body, "before")).toBe("");
        expect(fieldOf(body, "degraded")).toBe(true);
        expect(fieldOf(body, "degradedReason")).toBe("历史里找不到该块");
        expect(chunkTextOf(body)).toBe("手改回来的块");
      },
      (workspace) => {
        writeFileSync(
          join(workspace, "doc.html"),
          docWithOrphanMeta("an-hand", "hr-hand", "只在手改后的文件里"),
          "utf8",
        );
      },
    );
  });
});

describe("diff basis · history trimmed empty", () => {
  it("should report block_missing once every snapshot containing the block has been pruned", async () => {
    // A dozen writes after the block was deleted: `HISTORY_LIMIT` has pushed out the
    // snapshot that still had it — must not crash, nor pretend re-identification worked.
    await withServer(async (ctx) => {
      const anId = await addAt(ctx, "hr-c", "主批注");
      await patchOf(ctx, "delete", "hr-c");
      for (let index = 0; index < 10; index += 1) {
        await addAt(ctx, "hr-d", `填充批注 ${String(index)}`);
      }

      const body = await diffOf(ctx, anId);

      expect(fieldOf(body, "nodeId")).toBe("hr-c");
      // The wire no longer carries reason/originNodeId; `degraded` is the contract.
      expect(fieldOf(body, "originNodeId")).toBeUndefined();
      expect(fieldOf(body, "before")).toBe("");
      expect(fieldOf(body, "after")).toBe("");
      expect(fieldOf(body, "reason")).toBeUndefined();
      expect(fieldOf(body, "degraded")).toBe(true);
      expect(fieldOf(body, "degradedReason")).toBe("历史里找不到该块");
    });
  });
});

describe("diff basis · slot taken by another block in a newer snapshot", () => {
  it("should fall back to the anchored old text when the latest slot no longer holds it", async () => {
    // The other side of `beforeOfSlot`: the block's document-order slot in the
    // **latest** snapshot is no longer the same tag (the earlier `<p>`s all became
    // `<h2>`s), so the basis must fall back to its own old text in the last snapshot
    // that still had it.
    let body: unknown = null;
    await withServer(async (ctx) => {
      const anId = await addAt(ctx, "hr-c", "主批注");
      await patchOf(ctx, "delete", "hr-c");
      await patchOf(ctx, "replace", "hr-d", "<h2>后来的段落</h2>");
      // Snapshots are "before the change" copies: patch a sibling once more so the slot
      // in the latest snapshot really is an `<h2>`.
      await patchOf(ctx, "replace", "hr-b", "<h2>标题改</h2>");
      body = await diffOf(ctx, anId);
    });
    // Slot mismatch ⇒ block_missing: `before` is the anchored block's own old text,
    // not the `<h2>` that took the slot.
    expect(fieldOf(body, "nodeId")).toBe("hr-c");
    expect(fieldOf(body, "before")).toBe("正文一");
    expect(fieldOf(body, "after")).toBe("");
    expect(fieldOf(body, "degraded")).toBe(true);
    expect(fieldOf(body, "degradedReason")).toBe("当前文档里找不到该块");
  });
});
