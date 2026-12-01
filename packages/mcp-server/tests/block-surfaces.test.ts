// This layer: the block-address surface end-to-end through the real MCP transport —
// `hr_outline`'s additive `blocks`/`blocksHint`/`blocksTruncated` on non-managed documents,
// `hr_read_node`/`hr_patch_node` addressed by `address` on every document class, the
// exactly-one-target rule, hostile-address bounds, and stale-address `target_moved`.
// Managed documents' byte-identical contract lives in `block-surface-differential.test.ts`.

import { readFile, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { join } from "node:path";

import { listBlocks } from "@hreader/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { assertNoHostPaths } from "../../../tests/adversarial/no-host-paths";
import {
  codeOf,
  isErrorResultOf,
  leaveWorkspace,
  payloadOf,
  sessionOf,
  textOf,
  workspaceIn,
  type Session,
} from "./harness";

/** A foreign page: no `<article>`, no `data-hr-id` anywhere. */
const FOREIGN_DOC = `<!doctype html>
<html><head><title>外来页</title></head><body>
<h1>外来标题</h1>
<p>第一段 alpha</p>
<div><p>嵌套 beta</p></div>
</body></html>
`;

/** A normalizable page: exactly one `<article>`, not a single `data-hr-id` anywhere. */
const NORMALIZABLE_DOC = `<!doctype html>
<html><head><title>未规范</title></head><body>
<article><h1>未规范标题</h1><p>无 id 段</p></article>
</body></html>
`;

/** A managed page: every addressable element carries a valid `data-hr-id`. */
const MANAGED_DOC = `<!doctype html>
<html><head><title>托管</title></head><body>
<article data-hr-id="root"><h1 data-hr-id="h1">托管标题</h1><p data-hr-id="p-1">托管段</p></article>
</body></html>
`;

const SCRIPT_RENDERED_DOC = `<!doctype html>
<html><head><title>渲染页</title></head><body>
<div id="app"></div>
<script>document.getElementById("app").innerHTML = "<p>runtime</p>";</script>
</body></html>
`;

const SCRIPT_HINT = "这个页面的正文由脚本生成，块地址无法指向它；请修改生成它的源文件";

let workspace = "";
let roots: readonly string[] = [];

const docIn = async (name: string, html: string): Promise<void> => {
  await writeFile(join(workspace, name), html, "utf8");
};

const call = (session: Session, tool: string, args: Record<string, unknown>) =>
  session.client.callTool({ name: tool, arguments: args });

const callText = async (
  tool: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; code: string; text: string }> => {
  const session = await sessionOf();
  const result = await call(session, tool, args);
  await session.close();
  return {
    isError: isErrorResultOf(result),
    code: codeOf(result),
    text: textOf(result),
  };
};

interface OutlineBlockShape {
  readonly address: string;
  readonly tag: string;
  readonly textPreview: string;
}

const blocksOf = (payload: Record<string, unknown>): readonly OutlineBlockShape[] =>
  (payload["blocks"] as readonly OutlineBlockShape[] | undefined) ?? [];

beforeEach(async () => {
  workspace = await workspaceIn("hreader-mcp-blocks-");
  process.chdir(workspace);
  roots = [workspace, realpathSync(workspace)];
});

afterEach(async () => {
  await leaveWorkspace(workspace);
});

describe("hr_outline · blocks on non-managed documents", () => {
  it("should list leaf blocks with address/tag/textPreview in document order on a foreign page", async () => {
    await docIn("page.html", FOREIGN_DOC);
    const session = await sessionOf();
    const result = await call(session, "hr_outline", { filePath: "page.html" });
    await session.close();

    expect(isErrorResultOf(result)).toBe(false);
    const payload = payloadOf(result);
    const blocks = blocksOf(payload);
    expect(blocks.length).toBe(3);
    expect(blocks.map((block) => block.tag)).toEqual(["h1", "p", "p"]);
    expect(blocks[1]?.textPreview).toContain("alpha");
    for (const block of blocks) expect(block.address).toMatch(/^css:.+@[0-9a-f]{8}$/u);
    expect(payload["blocksHint"]).toBeUndefined();
    expect(payload["blocksTruncated"]).toBeUndefined();
  });

  it("should list blocks on a normalizable page too", async () => {
    await docIn("page.html", NORMALIZABLE_DOC);
    const session = await sessionOf();
    const result = await call(session, "hr_outline", { filePath: "page.html" });
    await session.close();

    expect(isErrorResultOf(result)).toBe(false);
    expect(blocksOf(payloadOf(result)).length).toBe(2);
  });

  it("should give blocksHint and no blocks on a script-rendered page", async () => {
    await docIn("page.html", SCRIPT_RENDERED_DOC);
    const session = await sessionOf();
    const result = await call(session, "hr_outline", { filePath: "page.html" });
    await session.close();

    const payload = payloadOf(result);
    expect(payload["blocks"]).toBeUndefined();
    expect(payload["blocksHint"]).toBe(SCRIPT_HINT);
  });

  it("should still list blocks when scripts exist but body text reaches 200 code points", async () => {
    await docIn("page.html", `<body><p>${"字".repeat(200)}</p><script>let x = 1;</script></body>`);
    const session = await sessionOf();
    const result = await call(session, "hr_outline", { filePath: "page.html" });
    await session.close();

    const payload = payloadOf(result);
    expect(payload["blocksHint"]).toBeUndefined();
    expect(blocksOf(payload).length).toBe(1);
  });

  it("should list blocks on a page with little text and no scripts", async () => {
    await docIn("page.html", "<body><p>短</p></body>");
    const session = await sessionOf();
    const result = await call(session, "hr_outline", { filePath: "page.html" });
    await session.close();

    expect(blocksOf(payloadOf(result)).length).toBe(1);
  });

  it("should cap at 2000 entries and flag blocksTruncated on a 2001-block page", async () => {
    const html = `<body>${Array.from({ length: 2001 }, (_, i) => `<p>b${String(i)}</p>`).join("")}</body>`;
    await docIn("page.html", html);
    const session = await sessionOf();
    const result = await call(session, "hr_outline", { filePath: "page.html" });
    await session.close();

    const payload = payloadOf(result);
    expect(payload["blocksTruncated"]).toBe(true);
    const blocks = blocksOf(payload);
    expect(blocks.length).toBe(2000);
    expect(blocks[0]?.textPreview).toBe("b0");
    expect(blocks.at(-1)?.textPreview).toBe("b1999");
  });
});

describe("hr_read_node · by address", () => {
  it("should read a foreign block's outerHTML with the canonical address echoed", async () => {
    await docIn("page.html", FOREIGN_DOC);
    const session = await sessionOf();
    const outline = await call(session, "hr_outline", { filePath: "page.html" });
    const address = blocksOf(payloadOf(outline))[1]?.address;
    const result = await call(session, "hr_read_node", { filePath: "page.html", address });
    await session.close();

    expect(isErrorResultOf(result)).toBe(false);
    const payload = payloadOf(result);
    expect(payload["html"]).toBe("<p>第一段 alpha</p>");
    expect(payload["address"]).toBe(address);
    expect(payload["truncated"]).toBe(false);
  });

  it("should also work on managed and normalizable documents", async () => {
    for (const [name, html, expected] of [
      ["managed.html", MANAGED_DOC, '<p data-hr-id="p-1">托管段</p>'],
      ["normalizable.html", NORMALIZABLE_DOC, "<p>无 id 段</p>"],
    ] as const) {
      await docIn(name, html);
      const session = await sessionOf();
      // A managed document's outline carries no `blocks` key — its addresses are
      // still legal inputs; `listBlocks` mints the same canonical spelling here.
      const address = listBlocks(html).at(-1)?.address;
      const result = await call(session, "hr_read_node", { filePath: name, address });
      await session.close();

      expect(isErrorResultOf(result)).toBe(false);
      expect(payloadOf(result)["html"]).toBe(expected);
    }
  });

  it.each([
    [{ nodeId: "p-1", address: "css:body > p@00000000" }, "只能给一个"],
    [{}, "需要 nodeId 或 address"],
  ])("should reject an exactly-one violation %j", async (extra, wording) => {
    await docIn("doc.html", MANAGED_DOC);
    const result = await callText("hr_read_node", { filePath: "doc.html", ...extra });

    expect(result.isError).toBe(true);
    expect(result.code).toBe("invalid_input");
    expect(result.text).toContain(wording);
  });
});

describe("hr_patch_node · by address end-to-end on a foreign page", () => {
  it("should outline → read → replace → re-outline → undo to the exact original bytes", async () => {
    await docIn("page.html", FOREIGN_DOC);
    const before = await readFile(join(workspace, "page.html"), "utf8");
    const session = await sessionOf();

    // 1. outline → pick the alpha block's address.
    const first = await call(session, "hr_outline", { filePath: "page.html" });
    const address = blocksOf(payloadOf(first)).find((b) =>
      b.textPreview.includes("alpha"),
    )?.address;
    expect(address).toMatch(/^css:body > p@[0-9a-f]{8}$/u);

    // 2. read by address.
    const read = await call(session, "hr_read_node", { filePath: "page.html", address });
    expect(payloadOf(read)["html"]).toBe("<p>第一段 alpha</p>");

    // 3. replace it.
    const patched = await call(session, "hr_patch_node", {
      filePath: "page.html",
      address,
      action: "replace",
      htmlContent: "<p>换代 gamma</p>",
    });
    expect(isErrorResultOf(patched)).toBe(false);
    const newAddress = payloadOf(patched)["address"];
    expect(newAddress).toMatch(/^css:body > p@[0-9a-f]{8}$/u);
    expect(newAddress).not.toBe(address);
    expect(await readFile(join(workspace, "page.html"), "utf8")).toContain("换代 gamma");

    // 4. outline again — the NEW address is listed.
    const second = await call(session, "hr_outline", { filePath: "page.html" });
    expect(blocksOf(payloadOf(second)).map((b) => b.address)).toContain(newAddress);

    // 5. hr_undo → bytes exactly the original.
    const undone = await call(session, "hr_undo", { filePath: "page.html" });
    await session.close();
    expect(isErrorResultOf(undone)).toBe(false);
    expect(await readFile(join(workspace, "page.html"), "utf8")).toBe(before);
  });

  it("should write on all three document classes", async () => {
    for (const [name, html, needle] of [
      ["m.html", MANAGED_DOC, "托管段"],
      ["n.html", NORMALIZABLE_DOC, "无 id 段"],
      ["f.html", FOREIGN_DOC, "第一段 alpha"],
    ] as const) {
      await docIn(name, html);
      const session = await sessionOf();
      // `listBlocks` mints the addresses: managed documents never get a `blocks`
      // outline key, yet any document class is legal for read/patch by address.
      const address = listBlocks(html).find((block) => block.textPreview.includes(needle))?.address;
      const result = await call(session, "hr_patch_node", {
        filePath: name,
        address,
        action: "replace",
        htmlContent: "<p>写入</p>",
      });
      await session.close();

      expect(isErrorResultOf(result)).toBe(false);
      expect(await readFile(join(workspace, name), "utf8")).toContain("写入");
    }
  });

  it("should answer null address after a delete and remove the block bytes", async () => {
    await docIn("page.html", FOREIGN_DOC);
    const session = await sessionOf();
    const outline = await call(session, "hr_outline", { filePath: "page.html" });
    const address = blocksOf(payloadOf(outline))[1]?.address;
    const result = await call(session, "hr_patch_node", {
      filePath: "page.html",
      address,
      action: "delete",
      htmlContent: "",
    });
    await session.close();

    expect(isErrorResultOf(result)).toBe(false);
    expect(payloadOf(result)["address"]).toBeNull();
    expect(await readFile(join(workspace, "page.html"), "utf8")).not.toContain("第一段 alpha");
  });

  it("should map insert_before / insert_after onto sibling splices", async () => {
    await docIn("page.html", FOREIGN_DOC);
    const session = await sessionOf();
    const outline = await call(session, "hr_outline", { filePath: "page.html" });
    const address = blocksOf(payloadOf(outline))[1]?.address;
    // insert_after first: the alpha block keeps `p:nth-of-type(1)`, so the SAME address
    // still resolves for the insert_before below — inserting before it would shift the
    // alpha block to nth 2 and turn the original address stale by design.
    const after = await call(session, "hr_patch_node", {
      filePath: "page.html",
      address,
      action: "insert_after",
      htmlContent: "<p>后插</p>",
    });
    expect(isErrorResultOf(after)).toBe(false);
    const before = await call(session, "hr_patch_node", {
      filePath: "page.html",
      address,
      action: "insert_before",
      htmlContent: "<p>前插</p>",
    });
    await session.close();
    expect(isErrorResultOf(before)).toBe(false);

    const written = await readFile(join(workspace, "page.html"), "utf8");
    expect(written.indexOf("前插")).toBeLessThan(written.indexOf("第一段 alpha"));
    expect(written.indexOf("后插")).toBeGreaterThan(written.indexOf("第一段 alpha"));
  });

  it.each([
    [{ nodeId: "p-1", address: "css:body > p@00000000", action: "replace" }, "只能给一个"],
    [{ action: "replace" }, "需要 nodeId 或 address"],
    [{ address: "css:body > p@00000000", action: "append" }, "invalid_input"],
  ])("should reject an exactly-one/append violation %j", async (extra, expected) => {
    await docIn("doc.html", MANAGED_DOC);
    const result = await callText("hr_patch_node", {
      filePath: "doc.html",
      htmlContent: "<p>x</p>",
      ...extra,
    });

    expect(result.isError).toBe(true);
    expect(result.code).toBe("invalid_input");
    if (expected !== "invalid_input") expect(result.text).toContain(expected);
  });

  it("should refuse a fragment carrying a script", async () => {
    await docIn("page.html", FOREIGN_DOC);
    const session = await sessionOf();
    const outline = await call(session, "hr_outline", { filePath: "page.html" });
    const address = blocksOf(payloadOf(outline))[1]?.address;
    const result = await call(session, "hr_patch_node", {
      filePath: "page.html",
      address,
      action: "replace",
      htmlContent: "<p>x</p><script>alert(1)</script>",
    });
    await session.close();

    expect(isErrorResultOf(result)).toBe(true);
    expect(codeOf(result)).not.toBe("");
    expect(await readFile(join(workspace, "page.html"), "utf8")).not.toContain("alert");
  });

  it("should answer target_moved when the file changed under the address", async () => {
    await docIn("page.html", FOREIGN_DOC);
    const session = await sessionOf();
    const outline = await call(session, "hr_outline", { filePath: "page.html" });
    const address = blocksOf(payloadOf(outline))[1]?.address;
    // External edit: the block's fingerprint no longer matches, and no same-fingerprint twin exists.
    await writeFile(
      join(workspace, "page.html"),
      FOREIGN_DOC.replace("第一段 alpha", "外部改写 alpha"),
      "utf8",
    );
    const result = await call(session, "hr_patch_node", {
      filePath: "page.html",
      address,
      action: "replace",
      htmlContent: "<p>x</p>",
    });
    await session.close();

    expect(isErrorResultOf(result)).toBe(true);
    expect(codeOf(result)).toBe("target_moved");
  });
});

describe("hostile addresses", () => {
  const HOSTILE: readonly string[] = [
    "css:",
    "css:body > p:nth-of-type(0)@zzzz",
    `css:body > p@${"a".repeat(10_000)}`,
    `css:body > p@abc\u0000ef12`,
    `css:body > p@abcd\nef12`,
    "css:body > p </script>@abcdef12",
    "css:__proto__@abcdef12",
    "css:body > p@12345678 extra",
  ];

  it.each(HOSTILE)(
    "should reject %j cleanly with bounded output on hr_read_node",
    async (address) => {
      await docIn("page.html", FOREIGN_DOC);
      const result = await callText("hr_read_node", { filePath: "page.html", address });

      expect(result.isError).toBe(true);
      expect(result.code).not.toBe("");
      expect(result.text.length).toBeLessThan(3_000);
      assertNoHostPaths(result.text, roots);
    },
  );

  it.each(HOSTILE)(
    "should reject %j cleanly with bounded output on hr_patch_node",
    async (address) => {
      await docIn("page.html", FOREIGN_DOC);
      const result = await callText("hr_patch_node", {
        filePath: "page.html",
        address,
        action: "replace",
        htmlContent: "<p>x</p>",
      });

      expect(result.isError).toBe(true);
      expect(result.code).not.toBe("");
      expect(result.text.length).toBeLessThan(3_000);
      assertNoHostPaths(result.text, roots);
      expect(await readFile(join(workspace, "page.html"), "utf8")).toBe(FOREIGN_DOC);
    },
  );
});

describe("exactly-one validation before file access", () => {
  // The target-spelling rule is pure argument validation: a missing file must not mask it
  // as `not_found` — `invalid_input` wins on every file state.
  it.each([
    ["hr_read_node", { filePath: "missing.html" }],
    ["hr_patch_node", { filePath: "missing.html", action: "replace", htmlContent: "<p>x</p>" }],
  ])(
    "should answer invalid_input on %s when no target is given and the file is missing",
    async (tool, args) => {
      const result = await callText(tool, args);

      expect(result.isError).toBe(true);
      expect(result.code).toBe("invalid_input");
      expect(result.text).toContain("需要 nodeId 或 address");
    },
  );

  it.each([
    ["hr_read_node", { filePath: "missing.html", nodeId: "p-1", address: "css:body > p@00000000" }],
    [
      "hr_patch_node",
      {
        filePath: "missing.html",
        nodeId: "p-1",
        address: "css:body > p@00000000",
        action: "replace",
        htmlContent: "<p>x</p>",
      },
    ],
  ])(
    "should answer invalid_input on %s when both targets are given and the file is missing",
    async (tool, args) => {
      const result = await callText(tool, args);

      expect(result.isError).toBe(true);
      expect(result.code).toBe("invalid_input");
      expect(result.text).toContain("只能给一个");
    },
  );
});

describe("over-limit address boundedness", () => {
  // core's error paths echo the address verbatim (apply.ts locateError) — the adapters'
  // over-limit gate is the only bound on a megabyte-long argument reaching the client.
  const OVER_LIMIT = `css:body > p@${"a".repeat(10_000)}`;
  const TEXT_BOUND = 512;
  // `<` is unparseable in a selector path, so an at-limit address can only ever
  // produce the verbatim cannot-parse echo — never `target_moved`.
  const AT_LIMIT = `css:${"<".repeat(1024)}@00000000`;
  const PAST_LIMIT = `css:${"<".repeat(1025)}@00000000`;

  it.each([
    ["hr_read_node", { filePath: "page.html" }],
    ["hr_patch_node", { filePath: "page.html", action: "replace", htmlContent: "<p>x</p>" }],
  ])(
    "should keep the error text bounded when %s gets an over-limit address",
    async (tool, args) => {
      await docIn("page.html", FOREIGN_DOC);
      const result = await callText(tool, { ...args, address: OVER_LIMIT });

      expect(result.isError).toBe(true);
      expect(result.code).toBe("invalid_selector");
      expect(result.text.length).toBeLessThanOrEqual(TEXT_BOUND);
      assertNoHostPaths(result.text, roots);
    },
  );

  it.each([
    ["hr_read_node", { filePath: "page.html" }],
    ["hr_patch_node", { filePath: "page.html", action: "replace", htmlContent: "<p>x</p>" }],
  ])(
    "should take an exactly-ADDRESS_LIMIT address past the length gate on %s",
    async (tool, args) => {
      await docIn("page.html", FOREIGN_DOC);
      const result = await callText(tool, { ...args, address: AT_LIMIT });

      // The gate is `>`, not `>=`: exactly at the limit the verdict is the ≤1KiB
      // verbatim echo (cannot parse), never "too long".
      expect(result.isError).toBe(true);
      expect(result.text).toContain("无法解析");
      expect(result.text).not.toContain("过长");
    },
  );

  it.each([
    ["hr_read_node", { filePath: "page.html" }],
    ["hr_patch_node", { filePath: "page.html", action: "replace", htmlContent: "<p>x</p>" }],
  ])("should flag the first over-limit character on %s", async (tool, args) => {
    await docIn("page.html", FOREIGN_DOC);
    const result = await callText(tool, { ...args, address: PAST_LIMIT });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("过长");
    expect(result.text.length).toBeLessThanOrEqual(TEXT_BOUND);
  });
});
