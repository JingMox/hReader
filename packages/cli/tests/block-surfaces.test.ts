// This layer: the `--address` surface end-to-end through the real CLI subprocess —
// `hr outline`'s additive blocks on non-managed documents, `hr read`/`hr patch --address`
// on every document class, the exactly-one-target usage rule, hostile-address bounds,
// and stale-address `target_moved`. Managed docs' byte-identical contract lives in
// `block-surface-differential.test.ts`.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ADDRESS_LIMIT, listBlocks } from "@hreader/core";
import { describe, expect, it } from "vitest";

import { assertNoHostPaths } from "../../../tests/adversarial/no-host-paths";
import { parseArgs } from "../src/args";
import { outlineCommand } from "../src/commands/outline";
import { patchCommand } from "../src/commands/patch";
import { readCommand } from "../src/commands/read";
import { humanBlockPatch, humanBlocks, humanOutline } from "../src/output";
import { fieldOf, listOf, parseJsonLine, runCli, withTempDir } from "./harness";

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

interface OutlineBlock {
  readonly address: string;
  readonly tag: string;
  readonly textPreview: string;
}

const blocksOf = (json: unknown): readonly OutlineBlock[] =>
  listOf(fieldOf(fieldOf(json, "data"), "blocks")) as readonly OutlineBlock[];

const seed = (dir: string, html: string, name = "page.html"): string => {
  const path = join(dir, name);
  writeFileSync(path, html, "utf8");
  return path;
};

describe("hr outline · blocks on non-managed documents", () => {
  it("should list blocks in --json with address/tag/textPreview in document order", async () => {
    await withTempDir(async (dir) => {
      seed(dir, FOREIGN_DOC);
      const result = await runCli(["outline", "page.html", "--json"], { cwd: dir });

      expect(result.code).toBe(0);
      const json = parseJsonLine(result.stdout);
      const blocks = blocksOf(json);
      expect(blocks.length).toBe(3);
      expect(blocks.map((block) => block.tag)).toEqual(["h1", "p", "p"]);
      expect(blocks[1]?.textPreview).toContain("alpha");
      for (const block of blocks) expect(block.address).toMatch(/^css:.+@[0-9a-f]{8}$/u);
      expect(fieldOf(fieldOf(json, "data"), "blocksHint")).toBeUndefined();
      expect(fieldOf(fieldOf(json, "data"), "blocksTruncated")).toBeUndefined();
      assertNoHostPaths(result.stdout + result.stderr, [dir]);
    });
  });

  it("should print the compact block lines after the outline in human mode", async () => {
    await withTempDir(async (dir) => {
      seed(dir, FOREIGN_DOC);
      const result = await runCli(["outline", "page.html"], { cwd: dir });

      expect(result.code).toBe(0);
      const lines = result.stdout.trimEnd().split("\n");
      // One line per block: `<address>  <tag>  <preview>` — addresses are css-prefixed.
      const blockLines = lines.filter((line) => line.startsWith("css:"));
      expect(blockLines.length).toBe(3);
      expect(blockLines[1]).toContain("  p  ");
      expect(blockLines[1]).toContain("alpha");
      assertNoHostPaths(result.stdout, [dir]);
    });
  });

  it("should list blocks on a normalizable page instead of needs_normalize", async () => {
    await withTempDir(async (dir) => {
      seed(dir, NORMALIZABLE_DOC);
      const result = await runCli(["outline", "page.html", "--json"], { cwd: dir });

      expect(result.code).toBe(0);
      expect(blocksOf(parseJsonLine(result.stdout)).length).toBe(2);
    });
  });

  it("should keep the managed-document outline free of blocks keys", async () => {
    await withTempDir(async (dir) => {
      seed(dir, MANAGED_DOC);
      const result = await runCli(["outline", "page.html", "--json"], { cwd: dir });

      expect(result.code).toBe(0);
      const data = fieldOf(parseJsonLine(result.stdout), "data");
      expect(fieldOf(data, "blocks")).toBeUndefined();
      expect(fieldOf(data, "blocksHint")).toBeUndefined();
      expect(fieldOf(data, "blocksTruncated")).toBeUndefined();
    });
  });

  it("should give blocksHint and no blocks on a script-rendered page", async () => {
    await withTempDir(async (dir) => {
      seed(dir, SCRIPT_RENDERED_DOC);
      const result = await runCli(["outline", "page.html", "--json"], { cwd: dir });

      expect(result.code).toBe(0);
      const data = fieldOf(parseJsonLine(result.stdout), "data");
      expect(fieldOf(data, "blocks")).toBeUndefined();
      expect(fieldOf(data, "blocksHint")).toBe(SCRIPT_HINT);

      const human = await runCli(["outline", "page.html"], { cwd: dir });
      expect(human.code).toBe(0);
      expect(human.stdout).toContain(SCRIPT_HINT);
      assertNoHostPaths(human.stdout, [dir]);
    });
  });

  it("should still list blocks when scripts exist but body text reaches 200 code points", async () => {
    await withTempDir(async (dir) => {
      seed(dir, `<body><p>${"字".repeat(200)}</p><script>let x = 1;</script></body>`);
      const result = await runCli(["outline", "page.html", "--json"], { cwd: dir });

      expect(result.code).toBe(0);
      expect(blocksOf(parseJsonLine(result.stdout)).length).toBe(1);
    });
  });

  it("should cap at 2000 entries and flag blocksTruncated on a 2001-block page", async () => {
    await withTempDir(async (dir) => {
      seed(
        dir,
        `<body>${Array.from({ length: 2001 }, (_, i) => `<p>b${String(i)}</p>`).join("")}</body>`,
      );
      const result = await runCli(["outline", "page.html", "--json"], { cwd: dir });

      expect(result.code).toBe(0);
      const data = fieldOf(parseJsonLine(result.stdout), "data");
      expect(fieldOf(data, "blocksTruncated")).toBe(true);
      const blocks = blocksOf(parseJsonLine(result.stdout));
      expect(blocks.length).toBe(2000);
      expect(blocks.at(-1)?.textPreview).toBe("b1999");
    });
  });

  it("should emit no blocksTruncated key at exactly the 2000-block cap", async () => {
    await withTempDir(async (dir) => {
      const path = seed(
        dir,
        `<body>${Array.from({ length: 2000 }, (_, i) => `<p>b${String(i)}</p>`).join("")}</body>`,
      );
      // In-process: `dataOutlineBlocks` only emits the key when the part carries it —
      // a subprocess row could not pin the absence inside the coverage run.
      const data = fieldOf(parseJsonLine(await outlineCommand({ path, json: true })), "data");

      expect(listOf(fieldOf(data, "blocks")).length).toBe(2000);
      expect(fieldOf(data, "blocksTruncated")).toBeUndefined();
    });
  });

  it("should point the no-headings hint at --address on a non-managed page", async () => {
    await withTempDir(async (dir) => {
      // No h1–h6: `humanOutline` prints its fallback hint, and on a foreign page the
      // old `<nodeId|selector>` spelling would fail if followed — it must say --address.
      seed(dir, `<body><p>外来段，无标题</p></body>`);
      const result = await runCli(["outline", "page.html"], { cwd: dir });

      expect(result.code).toBe(0);
      expect(result.stdout).toContain("（没有标题）");
      expect(result.stdout).toContain("--address");
      expect(result.stdout).not.toContain("<nodeId|selector>");
      assertNoHostPaths(result.stdout, [dir]);
    });
  });

  it("should keep the nodeId hint on a managed page with no headings", async () => {
    await withTempDir(async (dir) => {
      seed(dir, `<body><article data-hr-id="root"><p data-hr-id="p-1">托管段</p></article></body>`);
      const result = await runCli(["outline", "page.html"], { cwd: dir });

      expect(result.code).toBe(0);
      expect(result.stdout).toContain("hr read page.html <nodeId|selector>");
      expect(result.stdout).not.toContain("--address");
    });
  });
});

describe("hr read · --address", () => {
  it("should read a foreign block's outerHTML and echo the canonical address under --json", async () => {
    await withTempDir(async (dir) => {
      seed(dir, FOREIGN_DOC);
      const outline = await runCli(["outline", "page.html", "--json"], { cwd: dir });
      const address = blocksOf(parseJsonLine(outline.stdout))[1]?.address;
      const result = await runCli(["read", "page.html", "--address", address ?? ""], {
        cwd: dir,
      });

      expect(result.code).toBe(0);
      expect(result.stdout).toBe("<p>第一段 alpha</p>\n");

      const json = await runCli(["read", "page.html", "--address", address ?? "", "--json"], {
        cwd: dir,
      });
      expect(json.code).toBe(0);
      const data = fieldOf(parseJsonLine(json.stdout), "data");
      expect(fieldOf(data, "html")).toBe("<p>第一段 alpha</p>");
      expect(fieldOf(data, "address")).toBe(address);
    });
  });

  it("should accept --address before the file positional too", async () => {
    await withTempDir(async (dir) => {
      seed(dir, FOREIGN_DOC);
      const address = listBlocks(FOREIGN_DOC)[1]?.address ?? "";
      const result = await runCli(["read", "--address", address, "page.html"], { cwd: dir });

      expect(result.code).toBe(0);
      expect(result.stdout).toBe("<p>第一段 alpha</p>\n");
    });
  });

  it("should work on managed documents too (addresses never went through outline)", async () => {
    await withTempDir(async (dir) => {
      seed(dir, MANAGED_DOC);
      const address = listBlocks(MANAGED_DOC).at(-1)?.address ?? "";
      const result = await runCli(["read", "page.html", "--address", address], { cwd: dir });

      expect(result.code).toBe(0);
      expect(result.stdout).toBe('<p data-hr-id="p-1">托管段</p>\n');
    });
  });

  it.each([
    [["read", "page.html", "p-1", "--address", "css:body > p@00000000"], "只能给一个"],
    [["read", "page.html"], "缺少 <nodeId|selector>"],
    [["read", "page.html", "--address="], "--address 不能为空"],
    [
      ["read", "page.html", "--address", "css:x@00000000", "--address", "css:y@00000000"],
      "--address 只能给一次",
    ],
  ])("should usage-error %j", async (args, wording) => {
    await withTempDir(async (dir) => {
      seed(dir, MANAGED_DOC);
      const result = await runCli(args, { cwd: dir });

      expect(result.code).toBe(2);
      expect(result.stderr).toContain(wording);
      assertNoHostPaths(result.stderr, [dir]);
    });
  });
});

describe("hr patch · --address end-to-end on a foreign page", () => {
  it("should outline → read → replace → re-outline → undo to the exact original bytes", async () => {
    await withTempDir(async (dir) => {
      const path = seed(dir, FOREIGN_DOC);
      const before = readFileSync(path, "utf8");

      const first = await runCli(["outline", "page.html", "--json"], { cwd: dir });
      const address = blocksOf(parseJsonLine(first.stdout)).find((block) =>
        block.textPreview.includes("alpha"),
      )?.address;
      expect(address).toMatch(/^css:body > p@[0-9a-f]{8}$/u);

      const read = await runCli(["read", "page.html", "--address", address ?? ""], {
        cwd: dir,
      });
      expect(read.stdout).toBe("<p>第一段 alpha</p>\n");

      const patched = await runCli(
        [
          "patch",
          "page.html",
          "--address",
          address ?? "",
          "--action",
          "replace",
          "--html",
          "<p>换代 gamma</p>",
          "--json",
        ],
        { cwd: dir },
      );
      expect(patched.code).toBe(0);
      expect(readFileSync(path, "utf8")).toContain("换代 gamma");

      // The write returns the NEW block's canonical address — the original is
      // stale by design (its path now resolves to the replacement bytes).
      const newAddress = String(fieldOf(fieldOf(parseJsonLine(patched.stdout), "data"), "address"));
      expect(newAddress).toMatch(/^css:body > p@[0-9a-f]{8}$/u);

      const second = await runCli(["outline", "page.html", "--json"], { cwd: dir });
      expect(blocksOf(parseJsonLine(second.stdout)).map((block) => block.address)).toContain(
        newAddress,
      );

      const repatched = await runCli(
        [
          "patch",
          "page.html",
          "--address",
          newAddress,
          "--action",
          "replace",
          "--html",
          "<p>再换代</p>",
          "--json",
        ],
        { cwd: dir },
      );
      expect(repatched.code).toBe(0);
      expect(String(fieldOf(fieldOf(parseJsonLine(repatched.stdout), "data"), "address"))).toMatch(
        /^css:body > p@[0-9a-f]{8}$/u,
      );

      const undone = await runCli(["undo", "page.html"], { cwd: dir });
      expect(undone.code).toBe(0);
      // Two writes happened (two patches) — undo restores only the last one.
      await runCli(["undo", "page.html"], { cwd: dir });
      expect(readFileSync(path, "utf8")).toBe(before);
    });
  });

  it("should write on all three document classes", async () => {
    await withTempDir(async (dir) => {
      for (const [name, html, needle] of [
        ["m.html", MANAGED_DOC, "托管段"],
        ["n.html", NORMALIZABLE_DOC, "无 id 段"],
        ["f.html", FOREIGN_DOC, "第一段 alpha"],
      ] as const) {
        const path = seed(dir, html, name);
        const address = listBlocks(html).find((block) =>
          block.textPreview.includes(needle),
        )?.address;
        const result = await runCli(
          [
            "patch",
            name,
            "--address",
            address ?? "",
            "--action",
            "replace",
            "--html",
            "<p>写入</p>",
          ],
          { cwd: dir },
        );

        expect(result.code).toBe(0);
        expect(readFileSync(path, "utf8")).toContain("写入");
      }
    });
  });

  it("should answer null address after a delete", async () => {
    await withTempDir(async (dir) => {
      const path = seed(dir, FOREIGN_DOC);
      const address = listBlocks(FOREIGN_DOC)[1]?.address ?? "";
      const result = await runCli(
        ["patch", "page.html", "--address", address, "--action", "delete", "--json"],
        { cwd: dir },
      );

      expect(result.code).toBe(0);
      expect(fieldOf(fieldOf(parseJsonLine(result.stdout), "data"), "address")).toBeNull();
      expect(readFileSync(path, "utf8")).not.toContain("第一段 alpha");
    });
  });

  it.each([
    [
      [
        "patch",
        "page.html",
        "p-1",
        "--address",
        "css:body > p@00000000",
        "--action",
        "replace",
        "--html",
        "<p>x</p>",
      ],
      "只能给一个",
    ],
    [["patch", "page.html", "--action", "replace", "--html", "<p>x</p>"], "缺少 <nodeId|selector>"],
    [
      [
        "patch",
        "page.html",
        "--address",
        "css:body > p@00000000",
        "--action",
        "append",
        "--html",
        "<p>x</p>",
      ],
      "append 不能配 --address",
    ],
  ])("should usage-error %j", async (args, wording) => {
    await withTempDir(async (dir) => {
      seed(dir, MANAGED_DOC);
      const result = await runCli(args, { cwd: dir });

      expect(result.code).toBe(2);
      expect(result.stderr).toContain(wording);
    });
  });

  it("should refuse a fragment carrying a script without touching the file", async () => {
    await withTempDir(async (dir) => {
      const path = seed(dir, FOREIGN_DOC);
      const address = listBlocks(FOREIGN_DOC)[1]?.address ?? "";
      const result = await runCli(
        [
          "patch",
          "page.html",
          "--address",
          address,
          "--action",
          "replace",
          "--html",
          "<p>x</p><script>alert(1)</script>",
        ],
        { cwd: dir },
      );

      expect(result.code).toBe(1);
      expect(readFileSync(path, "utf8")).toBe(FOREIGN_DOC);
    });
  });

  it("should answer target_moved (exit 1) when the file changed under the address", async () => {
    await withTempDir(async (dir) => {
      const path = seed(dir, FOREIGN_DOC);
      const address = listBlocks(FOREIGN_DOC)[1]?.address ?? "";
      writeFileSync(path, FOREIGN_DOC.replace("第一段 alpha", "外部改写 alpha"), "utf8");
      const result = await runCli(
        ["patch", "page.html", "--address", address, "--action", "replace", "--html", "<p>x</p>"],
        { cwd: dir },
      );

      expect(result.code).toBe(1);
      const json = parseJsonLine(
        (
          await runCli(
            [
              "patch",
              "page.html",
              "--address",
              address,
              "--action",
              "replace",
              "--html",
              "<p>x</p>",
              "--json",
            ],
            { cwd: dir },
          )
        ).stdout,
      );
      expect(fieldOf(json, "code")).toBe("target_moved");
      assertNoHostPaths(result.stderr, [dir]);
    });
  });
});

describe("hostile addresses through the CLI", () => {
  // No NUL row: argv cannot carry NUL bytes (execve strings are NUL-terminated), so
  // the in-process NUL rejection is covered by the MCP block-surfaces suite instead.
  const HOSTILE: readonly string[] = [
    "css:",
    "css:body > p:nth-of-type(0)@zzzz",
    `css:body > p@${"a".repeat(10_000)}`,
    `css:body > p@abcd\nef12`,
    "css:body > p </script>@abcdef12",
    "css:__proto__@abcdef12",
  ];

  it.each(HOSTILE)("should reject %j cleanly with bounded output on hr read", async (address) => {
    await withTempDir(async (dir) => {
      seed(dir, FOREIGN_DOC);
      const result = await runCli(["read", "page.html", "--address", address], { cwd: dir });

      expect(result.code).toBe(1);
      expect(result.stderr.length).toBeLessThan(3_000);
      assertNoHostPaths(result.stdout + result.stderr, [dir]);
    });
  });

  it.each(HOSTILE)("should reject %j cleanly with bounded output on hr patch", async (address) => {
    await withTempDir(async (dir) => {
      seed(dir, FOREIGN_DOC);
      const result = await runCli(
        ["patch", "page.html", "--address", address, "--action", "replace", "--html", "<p>x</p>"],
        { cwd: dir },
      );

      expect(result.code).not.toBe(0);
      expect(result.stderr.length).toBeLessThan(3_000);
      assertNoHostPaths(result.stdout + result.stderr, [dir]);
    });
  });
});

describe("over-limit --address boundedness", () => {
  // `apply.ts`'s `locateError` echoes the address verbatim and `jsonError` has no cap of
  // its own — the adapters' over-limit pre-check is the only thing keeping a 10KB
  // argument out of `--json` stdout. These pins are what kill that mutant.
  const OVER_LIMIT = `css:body > p@${"a".repeat(10_000)}`;
  const JSON_BOUND = 512;
  const STDERR_BOUND = 512;
  // One char under/over `ADDRESS_LIMIT` (1037): the `>` boundary itself. The path is
  // `<` repeated — definitely unparseable, so the verdict can only be the verbatim
  // cannot-parse echo and never `target_moved`.
  const AT_LIMIT = `css:${"<".repeat(1024)}@00000000`;
  const PAST_LIMIT = `css:${"<".repeat(1025)}@00000000`;

  it.each(["read", "patch"])(
    "should bound --json stdout on an over-limit --address via hr %s",
    async (cmd) => {
      await withTempDir(async (dir) => {
        seed(dir, FOREIGN_DOC);
        const argv =
          cmd === "read"
            ? ["read", "page.html", "--address", OVER_LIMIT, "--json"]
            : [
                "patch",
                "page.html",
                "--address",
                OVER_LIMIT,
                "--action",
                "replace",
                "--html",
                "<p>x</p>",
                "--json",
              ];
        const result = await runCli(argv, { cwd: dir });

        expect(result.code).toBe(1);
        expect(result.stdout.length).toBeLessThanOrEqual(JSON_BOUND);
        expect(result.stdout).toContain("invalid_selector");
      });
    },
  );

  it.each(["read", "patch"])(
    "should bound human stderr on an over-limit --address via hr %s",
    async (cmd) => {
      await withTempDir(async (dir) => {
        seed(dir, FOREIGN_DOC);
        const argv =
          cmd === "read"
            ? ["read", "page.html", "--address", OVER_LIMIT]
            : [
                "patch",
                "page.html",
                "--address",
                OVER_LIMIT,
                "--action",
                "replace",
                "--html",
                "<p>x</p>",
              ];
        const result = await runCli(argv, { cwd: dir });

        expect(result.code).toBe(1);
        expect(result.stderr.length).toBeLessThanOrEqual(STDERR_BOUND);
      });
    },
  );

  it.each(["read", "patch"])(
    "should take an exactly-ADDRESS_LIMIT address past the length gate via hr %s",
    async (cmd) => {
      await withTempDir(async (dir) => {
        seed(dir, FOREIGN_DOC);
        const argv =
          cmd === "read"
            ? ["read", "page.html", "--address", AT_LIMIT]
            : [
                "patch",
                "page.html",
                "--address",
                AT_LIMIT,
                "--action",
                "replace",
                "--html",
                "<p>x</p>",
              ];
        const result = await runCli(argv, { cwd: dir });

        // The gate is `>`, not `>=`: at exactly the limit the verdict is "cannot parse"
        // (the ≤1KiB echo is the format's own bound), never "too long".
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("无法解析");
        expect(result.stderr).not.toContain("过长");
      });
    },
  );

  it.each(["read", "patch"])(
    "should flag the first over-limit character via hr %s",
    async (cmd) => {
      await withTempDir(async (dir) => {
        seed(dir, FOREIGN_DOC);
        const argv =
          cmd === "read"
            ? ["read", "page.html", "--address", PAST_LIMIT]
            : [
                "patch",
                "page.html",
                "--address",
                PAST_LIMIT,
                "--action",
                "replace",
                "--html",
                "<p>x</p>",
              ];
        const result = await runCli(argv, { cwd: dir });

        expect(result.code).toBe(1);
        expect(result.stderr).toContain("过长");
      });
    },
  );
});

// In-process argument parsing: the `addresses` collection in `raw.ts` and the
// intent-layer checks never run inside the coverage process otherwise (the
// subprocess rows above exercise them in a child vitest never sees).
describe("address parsing through parseArgs", () => {
  it("should land --address on the intent for read", () => {
    expect(
      parseArgs(["read", "f.html", "--address", "css:body > p@00000000"], "/repo"),
    ).toMatchObject({
      ok: true,
      intent: { kind: "read", address: "css:body > p@00000000" },
    });
  });

  it("should refuse append together with --address at the intent layer", () => {
    expect(
      parseArgs(
        [
          "patch",
          "f.html",
          "--address",
          "css:x@00000000",
          "--action",
          "append",
          "--html",
          "<p>x</p>",
        ],
        "/repo",
      ),
    ).toEqual({
      ok: false,
      message: "append 不能配 --address（块地址定位的是叶子块，没有子级可插）",
      topic: "patch",
    });
  });

  it.each([
    [
      ["read", "f.html", "--address", "css:a@00000000", "--address", "css:b@00000000"],
      "--address 只能给一次",
    ],
    [["read", "f.html", "--address="], "--address 不能为空"],
    [["read", "f.html", "node", "--address", "css:a@00000000"], "nodeId 和 address 只能给一个"],
    [["read", "f.html"], "read 缺少 <nodeId|selector>"],
  ])("should usage-error %j", (argv, message) => {
    expect(parseArgs(argv, "/repo")).toEqual({ ok: false, message, topic: "read" });
  });
});

// Direct command calls cover the branches argv cannot reach: `run.ts` always hands a
// `displayPath`, so the `?? fallback` arms, the defensive append re-check and the
// human-formatter tails only fire through the command layer itself.
describe("command-level coverage of the address path", () => {
  it("should refuse append on the command layer too (defense in depth)", async () => {
    await withTempDir(async (dir) => {
      const path = seed(dir, FOREIGN_DOC);
      await expect(
        patchCommand({
          path,
          nodeId: "",
          address: "css:body > p@00000000",
          action: "append",
          html: "<p>x</p>",
          workspace: dir,
          json: true,
        }),
      ).rejects.toMatchObject({ code: "invalid_input" });
      expect(readFileSync(path, "utf8")).toBe(FOREIGN_DOC);
    });
  });

  it("should fall back to the real path when no displayPath is handed over", async () => {
    await withTempDir(async (dir) => {
      const path = seed(dir, FOREIGN_DOC);
      const address = listBlocks(FOREIGN_DOC)[1]?.address ?? "";
      const text = await patchCommand({
        path: "page.html",
        nodeId: "",
        address,
        action: "delete",
        html: undefined,
        workspace: dir,
        json: false,
      });

      expect(text).toContain("patched");
      expect(text).not.toContain("address");
      expect(readFileSync(path, "utf8")).not.toContain("第一段 alpha");
    });
  });

  it("should honour --max-bytes on an address read", async () => {
    await withTempDir(async (dir) => {
      const path = seed(dir, FOREIGN_DOC);
      const address = listBlocks(FOREIGN_DOC)[1]?.address ?? "";
      const text = await readCommand({ path, target: "", address, maxBytes: 12, json: true });
      const data = fieldOf(parseJsonLine(text), "data");

      expect(fieldOf(data, "truncated")).toBe(true);
      expect(fieldOf(data, "address")).toBe(address);
    });
  });

  it("should read a block to the end when no --max-bytes is given", async () => {
    await withTempDir(async (dir) => {
      const path = seed(dir, FOREIGN_DOC);
      const address = listBlocks(FOREIGN_DOC)[1]?.address ?? "";
      const text = await readCommand({
        path,
        target: "",
        address,
        maxBytes: undefined,
        json: true,
      });
      const data = fieldOf(parseJsonLine(text), "data");

      expect(fieldOf(data, "html")).toBe("<p>第一段 alpha</p>");
      expect(fieldOf(data, "truncated")).toBe(false);
    });
  });

  it("should print the human receipt on an address read without --json", async () => {
    await withTempDir(async (dir) => {
      const path = seed(dir, FOREIGN_DOC);
      const address = listBlocks(FOREIGN_DOC)[1]?.address ?? "";

      expect(
        await readCommand({ path, target: "", address, maxBytes: undefined, json: false }),
      ).toBe("<p>第一段 alpha</p>\n");
    });
  });

  it("should carry blocksHint on the non-managed --json outline too", async () => {
    await withTempDir(async (dir) => {
      const path = seed(dir, SCRIPT_RENDERED_DOC);
      const data = fieldOf(parseJsonLine(await outlineCommand({ path, json: true })), "data");

      expect(fieldOf(data, "blocksHint")).toBe(SCRIPT_HINT);
      expect(fieldOf(data, "blocks")).toBeUndefined();
    });
  });

  it("should flag blocksTruncated in --json once the list hits the cap", async () => {
    await withTempDir(async (dir) => {
      const path = seed(
        dir,
        `<!doctype html><body>${Array.from({ length: 2001 }, (_, i) => `<p>b${String(i)}</p>`).join("")}</body>`,
      );
      const data = fieldOf(parseJsonLine(await outlineCommand({ path, json: true })), "data");

      expect(fieldOf(data, "blocksTruncated")).toBe(true);
      expect(listOf(fieldOf(data, "blocks"))).toHaveLength(2000);
    });
  });

  it("should print fragment warnings on the human block-patch receipt", async () => {
    await withTempDir(async (dir) => {
      seed(dir, FOREIGN_DOC);
      const address = listBlocks(FOREIGN_DOC)[1]?.address ?? "";
      const text = await patchCommand({
        path: "page.html",
        nodeId: "",
        address,
        action: "replace",
        html: '<p style="color:red">带样式</p>',
        workspace: dir,
        json: false,
        displayPath: "page.html",
      });

      expect(text).toContain("warning:");
      expect(text).toContain("patched page.html");
    });
  });

  it("should write via --address under --json and answer the new address", async () => {
    await withTempDir(async (dir) => {
      const path = seed(dir, FOREIGN_DOC);
      const address = listBlocks(FOREIGN_DOC)[1]?.address ?? "";
      const text = await patchCommand({
        path: "page.html",
        nodeId: "",
        address,
        action: "replace",
        html: "<p>替换</p>",
        workspace: dir,
        json: true,
      });
      const data = fieldOf(parseJsonLine(text), "data");

      expect(String(fieldOf(data, "address"))).toMatch(/^css:body > p@[0-9a-f]{8}$/u);
      expect(readFileSync(path, "utf8")).toContain("替换");
    });
  });

  it("should answer null address under --json after a delete", async () => {
    await withTempDir(async (dir) => {
      seed(dir, FOREIGN_DOC);
      const address = listBlocks(FOREIGN_DOC)[1]?.address ?? "";
      const text = await patchCommand({
        path: "page.html",
        nodeId: "",
        address,
        action: "delete",
        html: undefined,
        workspace: dir,
        json: true,
      });

      expect(fieldOf(fieldOf(parseJsonLine(text), "data"), "address")).toBeNull();
    });
  });

  it("should print the new address on the human receipt", async () => {
    await withTempDir(async (dir) => {
      seed(dir, FOREIGN_DOC);
      const address = listBlocks(FOREIGN_DOC)[1]?.address ?? "";
      const text = await patchCommand({
        path: "page.html",
        nodeId: "",
        address,
        action: "replace",
        html: "<p>替换</p>",
        workspace: dir,
        json: false,
        displayPath: "page.html",
      });

      expect(text).toContain("patched page.html");
      expect(text).toContain(", address css:body > p@");
    });
  });

  it("should answer unchanged when the fragment is byte-identical to the block", async () => {
    await withTempDir(async (dir) => {
      seed(dir, FOREIGN_DOC);
      const address = listBlocks(FOREIGN_DOC)[1]?.address ?? "";
      const text = await patchCommand({
        path: "page.html",
        nodeId: "",
        address,
        action: "replace",
        html: "<p>第一段 alpha</p>",
        workspace: dir,
        json: false,
        displayPath: "page.html",
      });

      expect(text).toContain("unchanged page.html");
    });
  });

  it("should bound an over-limit address before it can be echoed back", async () => {
    await withTempDir(async (dir) => {
      seed(dir, FOREIGN_DOC);
      const address = `css:body > p@${"a".repeat(ADDRESS_LIMIT + 1)}`;
      await expect(
        patchCommand({
          path: "page.html",
          nodeId: "",
          address,
          action: "replace",
          html: "<p>x</p>",
          workspace: dir,
          json: true,
        }),
      ).rejects.toMatchObject({ code: "invalid_selector" });
    });
  });

  it("should route non-managed outline diagnostics to the warn callback", async () => {
    await withTempDir(async (dir) => {
      // A duplicate attribute is a parse diagnostic: it reaches `warn` on the
      // non-managed outline path the same way it does on managed documents.
      const path = seed(dir, '<body><p a="1" a="2">重复属性</p></body>');
      const warned: string[] = [];
      const text = await outlineCommand({ path, json: false, warn: (line) => warned.push(line) });

      expect(warned.length).toBeGreaterThan(0);
      expect(text).toContain("css:body > p@");
    });
  });
});

describe("humanBlocks edge cases", () => {
  it("should announce the cap line when the block list was truncated", () => {
    const text = humanBlocks({
      blocks: [{ address: "css:body > p@00000000", tag: "p", textPreview: "首块" }],
      blocksTruncated: true,
    });

    expect(text).toContain("只列前 2000 个");
    expect(text).toContain("css:body > p@00000000");
  });

  it("should print nothing for a non-managed document with zero blocks", () => {
    expect(humanBlocks({ blocks: [] })).toBe("");
  });

  it("should print the hint line for a script-rendered page", () => {
    expect(humanBlocks({ blocksHint: SCRIPT_HINT })).toBe(`${SCRIPT_HINT}\n`);
  });

  it("should print nothing when the part carries no keys at all", () => {
    expect(humanBlocks({})).toBe("");
  });

  it("should print the block-patch receipt with no warnings section when the result has none", () => {
    const text = humanBlockPatch({
      path: "p.html",
      bytes: 42,
      newIds: [],
      replacedIds: [],
      historyPath: null,
      changed: true,
      undoable: true,
      address: "css:body > p@00000000",
    });

    expect(text).toBe("patched p.html (42 bytes, address css:body > p@00000000)\n");
  });
});

describe("humanOutline read-target spellings", () => {
  const EMPTY = { nodes: [], pendingAnnotations: [], wordCount: 0, diagnostics: [] };

  it("should default the empty-outline hint to nodeId|selector", () => {
    expect(humanOutline(EMPTY, "m.html")).toBe(
      "（没有标题）\n本文没有标题；用 hr read m.html <nodeId|selector> 取内容\n",
    );
  });

  it("should spell the empty-outline hint as --address when given that target", () => {
    expect(humanOutline(EMPTY, "f.html", "--address <块地址>")).toBe(
      "（没有标题）\n本文没有标题；用 hr read f.html --address <块地址> 取内容\n",
    );
  });
});
