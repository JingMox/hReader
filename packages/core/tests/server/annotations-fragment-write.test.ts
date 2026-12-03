// The annotation insertion point must not be fooled by "an implicit body's
// zero-width span" or a literal `</body>` inside the text. `appendAnnotation` is
// a pure function (no disk, no lock), so fragment input can be built directly
// here; the HTTP layer rejects "no <article> in the document" first, making the
// fragment path reachable only at the pure-function layer.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readAnnotations } from "../../src/annotations";
import { appendAnnotation } from "../../src/server/annotation";
import { httpCall, withServer, type TestServer } from "./harness";
import { withPost } from "./wire";

/** The write timestamp comes from the caller's injected clock; the pure layer only passes it through, so tests use a fixed value for byte-level comparability. */
const CREATED_AT = "2026-01-01T00:00:00.000Z";
const META_OPEN = '<script id="hr-meta"';

const inputOf = (body: string): Parameters<typeof appendAnnotation>[1] => ({
  start: 0,
  end: body.length,
  text: body,
  note: "批注",
  status: "pending_ai",
});

describe("fragment doc · insertion point", () => {
  it("should append the meta script after the fragment instead of before it", () => {
    const html = '<p data-hr-id="hr-c">片段正文</p>';

    const outcome = appendAnnotation(html, inputOf("片段正文"), "an_00000001", CREATED_AT);

    expect(outcome.html.indexOf(META_OPEN)).toBeGreaterThan(outcome.html.indexOf("</p>"));
    expect(outcome.html.startsWith(html)).toBe(true);
  });

  it("should keep the annotation readable through the metadata round trip", () => {
    const html = '<p data-hr-id="hr-c">片段正文</p>';

    const outcome = appendAnnotation(html, inputOf("片段正文"), "an_00000001", CREATED_AT);

    // Written but unreadable = the annotation was dropped on the spot; a reason in
    // `diagnostics` does not mean the user can see it.
    const parsed = readAnnotations(outcome.html);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.annotations.map((card) => card.id)).toEqual(["an_00000001"]);
  });
});

const literalSeed = (workspace: string): void => {
  writeFileSync(
    join(workspace, "doc.html"),
    [
      "<html><body>",
      '<article data-hr-id="hr-a"><p data-hr-id="hr-c">之前 &lt;/body&gt; 之后</p></article>',
      "</body></html>",
    ].join(""),
    "utf8",
  );
};

/** Byte snapshot of the body block (`shasum` level): writing an annotation must not move a single byte of the text, including its entity-escaped form. */
const blockDigestOf = (html: string): string => {
  const block = /<p data-hr-id="hr-c">[^<]*<\/p>/.exec(html)?.[0];
  if (block === undefined) throw new Error("the body block is gone");
  return createHash("sha256").update(block, "utf8").digest("hex");
};

const postNote = async (ctx: TestServer): Promise<void> => {
  const response = await httpCall(ctx.port, {
    method: "POST",
    path: `/api/doc/${ctx.docId}/annotations`,
    headers: withPost(ctx.token),
    body: JSON.stringify({
      docId: ctx.docId,
      nodeId: "hr-c",
      anchor: { exact: "之前 </body> 之后", prefix: "", suffix: "", start: 0 },
      note: "批注",
    }),
  });
  expect(response.status).toBe(201);
};

describe("literal </body> in the text · insertion point", () => {
  it("should keep the block bytes and put the meta before the real body end", async () => {
    await withServer(async (ctx) => {
      const before = blockDigestOf(readFileSync(ctx.file, "utf8"));
      await postNote(ctx);
      const html = readFileSync(ctx.file, "utf8");

      // `shasum`-level comparison: not one byte of the body block may change (a
      // substring check would let "changed an entity" slip through).
      expect(blockDigestOf(html)).toBe(before);
      expect(html.indexOf(META_OPEN)).toBeGreaterThan(html.indexOf("</p>"));
      expect(html.indexOf(META_OPEN)).toBeLessThan(html.lastIndexOf("</body>"));
      expect(readAnnotations(html).annotations).toHaveLength(1);
    }, literalSeed);
  });
});
