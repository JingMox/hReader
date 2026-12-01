// This layer: the "no host absolute paths in CLI errors" contract end-to-end through `run()` —
// hostile path arguments on every command that can fail on a missing/denied/outside path.
//
// What makes it red: today the shared io wrappers embed resolved absolute paths (`读取时路径不存在：/private/tmp/...`).
// The decided rule (H9): inside the workspace the display is workspace-relative POSIX; outside it the
// CLI echoes the argument exactly as typed — never the resolved realpath.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { assertNoHostPaths } from "../../../tests/adversarial/no-host-paths";
import { HOSTILE_PATHS, symlinkEscapeFixture } from "../../../tests/adversarial/paths";
import { EXIT_IO, EXIT_USAGE } from "../src/exit-codes";
import { run, type CliIo } from "../src/run";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "hr-errpaths-")));
const fixtures: string[] = [];
afterAll(() => {
  for (const base of fixtures) rmSync(base, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

/** A fake io recording stdout/stderr; `cwd` is injectable because some cases need a fixture workspace. */
const ioAt = (
  cwd: string,
): { io: CliIo; out: () => string; err: () => string; all: () => string } => {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      cwd,
      stdout: (text) => {
        out.push(text);
      },
      stderr: (text) => {
        err.push(text);
      },
      readStdin: () => Promise.resolve(new Uint8Array()),
      debug: false,
      launchParentPid: process.ppid,
    },
    out: () => out.join(""),
    err: () => err.join(""),
    all: () => `${out.join("")}${err.join("")}`,
  };
};

/** Both spellings of the workspace root: mkdtemp under /var differs from its realpath on macOS. */
const roots = (workspace: string): readonly string[] => [workspace, realpathSync(workspace)];

const MANAGED_DOC = `<!doctype html>
<html><head><title>托管</title></head><body>
<article data-hr-id="root"><h1 data-hr-id="h1">托管标题</h1><p data-hr-id="p-1">托管段</p></article>
</body></html>
`;

/** Every command whose file positional can fail on a missing/denied/outside path, as an argv builder. */
const PATH_ARG_COMMANDS: readonly (readonly [
  name: string,
  argv: (path: string) => readonly string[],
])[] = [
  ["outline", (path) => ["outline", path]],
  ["read", (path) => ["read", path, "hr-a"]],
  ["patch", (path) => ["patch", path, "hr-a", "--action", "delete"]],
  ["meta", (path) => ["meta", path]],
  ["undo", (path) => ["undo", path]],
  ["check", (path) => ["check", path]],
  ["normalize", (path) => ["normalize", path]],
  ["export", (path) => ["export", path]],
  ["new", (path) => ["new", path]],
  ["template new", (path) => ["template", "new", path, "--template", "blank-html"]],
  ["style extract", (path) => ["style", "extract", path]],
  ["import", (path) => ["import", path]],
  ["annotations list", (path) => ["annotations", "list", path]],
];

describe("CLI errors · no host absolute paths on hostile path arguments", () => {
  it.each(PATH_ARG_COMMANDS)("should never print a host path via hr %s", async (name, argv) => {
    for (const hostile of HOSTILE_PATHS) {
      const { io, all } = ioAt(dir);
      const code = await run(argv(hostile.path), io);
      try {
        assertNoHostPaths(all(), roots(dir));
        // The checker's boundary rule does not fire right after a fullwidth `：` — the
        // workspace spellings are also asserted verbatim so a `：<abs>` leak cannot slip.
        expect(all()).not.toContain(dir);
      } catch (error) {
        throw new Error(
          `hr ${name} ${JSON.stringify(hostile.path)} (exit ${String(code)}) leaked: ${String(error)}`,
        );
      }
    }
  });
});

describe("CLI errors · the display spelling follows the decided rule", () => {
  it("should show a workspace-relative path for a missing file inside the workspace", async () => {
    const { io, err } = ioAt(dir);
    const code = await run(["outline", "sub/missing.html"], io);

    expect(code).toBe(EXIT_IO);
    expect(err()).toContain("读取时路径不存在：sub/missing.html");
    expect(err()).not.toContain(dir);
  });

  it("should echo an outside path exactly as typed, not the resolved realpath", async () => {
    const { io, err } = ioAt(dir);
    const code = await run(["outline", "../typed-outside.html"], io);

    expect(code).toBe(EXIT_IO);
    expect(err()).toContain("读取时路径不存在：../typed-outside.html");
    assertNoHostPaths(err(), roots(dir));
  });

  it("should echo an absolute path as typed when it stays outside the workspace", async () => {
    const { io, err } = ioAt(dir);
    const absent = join(dir, "..", "hr-errpaths-outside.html");
    const code = await run(["outline", absent], io);

    expect(code).toBe(EXIT_IO);
    expect(err()).toContain(`读取时路径不存在：${absent}`);
  });

  it("should echo the typed relative path on a workspace escape via hr patch", async () => {
    const { io, err } = ioAt(dir);
    const code = await run(["patch", "../x.html", "hr-a", "--action", "delete"], io);

    expect(code).toBe(EXIT_IO);
    expect(err()).toContain("`file` 逃出了 workspace：../x.html");
    expect(err()).not.toContain(dir);
  });

  it("should hide the resolved path when a workspace symlink points outside", async () => {
    const fixture = symlinkEscapeFixture();
    fixtures.push(fixture.base);
    const { io, all } = ioAt(fixture.workspace);
    const code = await run(
      ["patch", "escape/escaped.html", "hr-a", "--action", "delete"],
      io,
    );

    expect(code).not.toBe(0);
    expect(all()).not.toContain(fixture.outside);
    assertNoHostPaths(all(), roots(fixture.workspace));
  });

  it("should echo the typed path on a new-document target outside the workspace", async () => {
    const { io, err } = ioAt(dir);
    const code = await run(["new", "../outside.html"], io);

    expect(code).not.toBe(0);
    expect(err()).toContain("新文档只能建在 workspace 内：../outside.html");
    assertNoHostPaths(err(), roots(dir));
  });

  it("should echo a typed --workspace that does not exist", async () => {
    const { io, err } = ioAt(dir);
    const ghost = join(dir, "ghost-workspace");
    const code = await run(
      ["patch", "doc.html", "hr-a", "--action", "delete", "--workspace", ghost],
      io,
    );

    expect(code).toBe(EXIT_USAGE);
    expect(err()).toContain(`--workspace 不存在：${ghost}`);
  });

  it("should echo a typed --out that lands outside the workspace", async () => {
    writeFileSync(join(dir, "doc.html"), MANAGED_DOC, "utf8");
    const { io, err } = ioAt(dir);
    const code = await run(["export", "doc.html", "--out", "../export-out.html"], io);

    expect(code).not.toBe(0);
    expect(err()).toContain("--out 只能写到 workspace 内：../export-out.html");
    assertNoHostPaths(err(), roots(dir));
  });

  it("should keep the --json envelope keys while the message path turns relative", async () => {
    const { io, out } = ioAt(dir);
    const code = await run(["outline", "missing.html", "--json"], io);

    expect(code).toBe(EXIT_IO);
    const envelope: unknown = JSON.parse(out());
    expect(envelope).toEqual({
      ok: false,
      code: "not_a_file",
      message: "读取时路径不存在：missing.html",
    });
  });

  it("should resolve a needs_normalize message to the workspace-relative spelling", async () => {
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(
      join(dir, "sub", "unnorm.html"),
      "<!doctype html><html><body><article><p>无 id</p></article></body></html>",
      "utf8",
    );
    const { io, err } = ioAt(dir);
    const code = await run(["read", "sub/unnorm.html", "hr-a"], io);

    expect(code).toBe(EXIT_USAGE);
    expect(err()).toContain("sub/unnorm.html 缺少 data-hr-id");
    expect(err()).not.toContain(dir);
  });
});
