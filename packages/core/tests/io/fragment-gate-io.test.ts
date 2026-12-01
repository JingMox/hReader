// This layer: proof that a rejected fragment leaves "the file byte-untouched" (real fs),
// asserting both the error code and the message.

import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { nodePatchDeps, patchFile } from "../../src/io";
import { ARTICLE_DOC, DOC_FILE } from "./fixtures";
import { ACCEPTED_FRAGMENTS, REJECTED_FRAGMENTS } from "./fragments";
import {
  codeOfAsync,
  namesInOrEmpty,
  readBytesAt,
  realDirOf,
  sha1Of,
  sha256Of,
  withWorkspace,
  writeTextAt,
} from "./harness";
import { childTags, elementById, found } from "./tree-probe";

const deps = nodePatchDeps;

describe("fragment validation failure · nothing lands", () => {
  it.each(REJECTED_FRAGMENTS)(
    "should keep the file byte-identical after rejecting $code",
    async ({ fragment, code }) => {
      await withWorkspace(async (dir) => {
        const file = join(dir, DOC_FILE);
        await writeTextAt(file, ARTICLE_DOC);
        const before = sha256Of(await readBytesAt(file));
        const actual = await codeOfAsync(() =>
          patchFile(
            {
              workspace: dir,
              file: DOC_FILE,
              request: { targetId: "p1", action: "replace", html: fragment },
            },
            deps,
          ),
        );
        const storeDir = join(await realDirOf(dir), ".hreader");

        expect(actual).toBe(code);
        expect(sha256Of(await readBytesAt(file))).toBe(before);
        expect(await namesInOrEmpty(join(storeDir, "history", sha1Of(DOC_FILE)))).toEqual([]);
        expect(await namesInOrEmpty(join(storeDir, "locks"))).toEqual([]);
      });
    },
  );
});

describe("fragment validation failure · nothing lands (cont.)", () => {
  it("should reject a forbidden fragment on every action, not just replace", async () => {
    await withWorkspace(async (dir) => {
      const file = join(dir, DOC_FILE);
      await writeTextAt(file, ARTICLE_DOC);
      const before = sha256Of(await readBytesAt(file));
      for (const action of ["append", "insert_after", "replace"] as const) {
        const code = await codeOfAsync(() =>
          patchFile(
            {
              workspace: dir,
              file: DOC_FILE,
              request: { targetId: "p1", action, html: "<script>x</script>" },
            },
            deps,
          ),
        );
        expect(code).toBe("forbidden_content");
      }
      expect(sha256Of(await readBytesAt(file))).toBe(before);
    });
  });
});

/** Fixture with a complete table ancestor chain: a `<tr>`/`<td>` fragment is only valid when it lands on that chain. */
const TABLE_DOC = [
  '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>t</title></head><body>',
  '<article data-hr-id="root"><table data-hr-id="tbl"><tbody data-hr-id="tb">',
  '<tr data-hr-id="row"><td data-hr-id="c0">a</td></tr>',
  "</tbody></table></article>",
  "</body></html>",
].join("\n");

const assertAcceptedFragmentsLand = async (): Promise<void> => {
  // Parsing alone would drop the tags — only parsing with the ancestor chain is valid:
  // after acceptance the fragment must actually land inside `<tbody>`/`<tr>`, not write a
  // parallel structure just because "it was valid when parsed".
  await withWorkspace(async (dir) => {
    const file = join(dir, DOC_FILE);
    await writeTextAt(file, TABLE_DOC);

    const cases = [
      { targetId: "tb", fragment: "<tr><td>b</td></tr>", parent: "tb", chain: ["table", "tbody"] },
      { targetId: "row", fragment: "<td>b</td>", parent: "row", chain: ["table", "tbody", "tr"] },
    ] as const;

    for (const item of cases) {
      const result = await patchFile(
        {
          workspace: dir,
          file: DOC_FILE,
          request: { targetId: item.targetId, action: "append", html: item.fragment },
        },
        deps,
      );
      const written = new TextDecoder().decode(await readBytesAt(file));
      const newId = result.newIds[0];
      if (newId === undefined) throw new Error(`fragment ${item.fragment} did not get a new id`);
      const located = found(elementById(written, newId), `#${newId} (${item.fragment})`);

      // After re-parsing the on-disk bytes, the new element's ancestor chain must be that
      // table chain, not foster-parented in front of it.
      expect(located.chain.map((node) => node.tag)).toEqual([
        "html",
        "body",
        "article",
        ...item.chain,
      ]);
      expect(childTags(written, item.parent)).toHaveLength(2);
    }
  });
};

describe("accepted table-structure fragments · landing position", () => {
  it("should land an accepted bare <tr> inside <tbody> and a bare <td> inside <tr>", async () => {
    await assertAcceptedFragmentsLand();
  });

  it("should keep exactly the two table-structure fragment entries accepted", () => {
    // This guards the acceptance criteria itself: `<tr>`/`<td>` are in ACCEPTED and not
    // also left in REJECTED.
    const accepted = ACCEPTED_FRAGMENTS.map((entry) => entry.fragment);
    const rejected = REJECTED_FRAGMENTS.map((entry) => entry.fragment);

    expect(accepted).toContain("<tr><td>b</td></tr>");
    expect(accepted).toContain("<td>b</td>");
    expect(rejected).not.toContain("<tr><td>b</td></tr>");
    expect(rejected).not.toContain("<td>b</td>");
  });
});
