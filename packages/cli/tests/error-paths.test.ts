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
import { EXIT_FAILURE, EXIT_IO, EXIT_USAGE } from "../src/exit-codes";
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

const FOREIGN_DOC = `<!doctype html>
<html><head><title>外部</title></head><body><p>外部页面</p></body></html>
`;

/** A fresh empty workspace per test: `.hreader/` fixtures must not leak across tests in a shared dir. */
let wsSeq = 0;
const ws = (): string => {
  const sub = join(dir, `ws-${String(wsSeq++)}`);
  mkdirSync(sub, { recursive: true });
  return sub;
};

/** Every command in usage.ts's COMMAND_NAMES, driven through a missing-file and an outside-path failure. */
const SWEEP_CASES: readonly (readonly [
  name: string,
  missing: readonly string[],
  outside: readonly string[],
])[] = [
  ["new", ["new", "sub/ghost.html"], ["new", "../outside-new.html"]],
  ["import", ["import", "missing.html"], ["import", "../missing.html"]],
  ["normalize", ["normalize", "missing.html"], ["normalize", "../missing.html"]],
  ["outline", ["outline", "missing.html"], ["outline", "../missing.html"]],
  ["read", ["read", "missing.html", "hr-a"], ["read", "../missing.html", "hr-a"]],
  [
    "patch",
    ["patch", "missing.html", "hr-a", "--action", "delete"],
    ["patch", "../missing.html", "hr-a", "--action", "delete"],
  ],
  ["check", ["check", "missing.html"], ["check", "../missing.html"]],
  ["style", ["style", "missing.html", "--lint"], ["style", "../missing.html", "--lint"]],
  [
    "style extract",
    ["style", "extract", "missing-corpus.md"],
    ["style", "extract", "../missing-corpus.md"],
  ],
  ["undo", ["undo", "missing.html"], ["undo", "../missing.html"]],
  ["export", ["export", "missing.html"], ["export", "../missing.html"]],
  ["pdf", ["pdf", "missing.html"], ["pdf", "../missing.html"]],
  ["png", ["png", "missing.html"], ["png", "../missing.html"]],
  ["thumb", ["thumb", "missing.html"], ["thumb", "../missing.html"]],
  ["serve", ["serve", "missing.html"], ["serve", "../missing.html"]],
  [
    "template",
    ["template", "new", "x.html", "--template", "ghost-t"],
    ["template", "save", "../missing.html", "--id", "x"],
  ],
  [
    "annotations",
    ["annotations", "list", "missing.html"],
    ["annotations", "migrate", "../missing.html"],
  ],
  ["meta", ["meta", "missing.html"], ["meta", "../missing.html"]],
  [
    "search",
    ["search", "qqq", "--workspace", "ghost-ws"],
    ["search", "qqq", "--workspace", "../ghost-ws"],
  ],
  ["native-host", ["native-host"], ["native-host", "--home", "../ghost-home"]],
  [
    "install-browser-host",
    ["install-browser-host", "--home", "ghost-home"],
    ["install-browser-host", "--home", "../ghost-home"],
  ],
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
    const code = await run(["patch", "escape/escaped.html", "hr-a", "--action", "delete"], io);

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

describe("CLI report lines · the display rule covers success output, not just errors", () => {
  it("should echo the typed relative path on a clean hr check of an outside file", async () => {
    const outside = join(dir, "..", "hr-outside-check");
    mkdirSync(outside, { recursive: true });
    fixtures.push(outside);
    writeFileSync(join(outside, "doc.html"), FOREIGN_DOC, "utf8");
    const { io, out, all } = ioAt(dir);
    const code = await run(["check", "../hr-outside-check/doc.html"], io);

    expect(code).toBe(0);
    expect(out()).toContain("../hr-outside-check/doc.html");
    assertNoHostPaths(all(), roots(dir));
  });

  it("should echo the typed absolute path on a clean hr check of an outside file", async () => {
    const outside = join(dir, "..", "hr-outside-check-abs");
    mkdirSync(outside, { recursive: true });
    fixtures.push(outside);
    const absolute = join(outside, "doc.html");
    writeFileSync(absolute, FOREIGN_DOC, "utf8");
    const { io, out } = ioAt(dir);
    const code = await run(["check", absolute], io);

    expect(code).toBe(0);
    expect(out()).toContain(absolute);
    // The typed absolute echo is the decided rule (the host sent it); the workspace root must not ride along.
    expect(out()).not.toContain(dir);
  });

  it("should show a workspace-relative path on hr check of an inside file", async () => {
    const w = ws();
    mkdirSync(join(w, "docs"), { recursive: true });
    writeFileSync(join(w, "docs", "doc.html"), FOREIGN_DOC, "utf8");
    const { io, out, all } = ioAt(w);
    const code = await run(["check", "docs/doc.html"], io);

    expect(code).toBe(0);
    expect(out()).toContain("docs/doc.html");
    expect(out()).not.toContain(w);
    assertNoHostPaths(all(), [w, ...roots(dir)]);
  });

  it("should echo the typed path in the --strict failure summary", async () => {
    const outside = join(dir, "..", "hr-outside-strict");
    mkdirSync(outside, { recursive: true });
    fixtures.push(outside);
    writeFileSync(
      join(outside, "bad.html"),
      "<!doctype html><html><body><p>没有结构</p></body></html>",
      "utf8",
    );
    const { io, err, all } = ioAt(dir);
    const code = await run(["check", "../hr-outside-strict/bad.html", "--strict"], io);

    expect(code).toBe(1);
    expect(err()).toContain("../hr-outside-strict/bad.html");
    assertNoHostPaths(all(), roots(dir));
  });

  it("should echo the typed path in outline's read hint for a heading-less outside file", async () => {
    const outside = join(dir, "..", "hr-outside-outline");
    mkdirSync(outside, { recursive: true });
    fixtures.push(outside);
    writeFileSync(
      join(outside, "flat.html"),
      "<!doctype html><html><body><p>没有标题</p></body></html>",
      "utf8",
    );
    const { io, out, all } = ioAt(dir);
    const code = await run(["outline", "../hr-outside-outline/flat.html"], io);

    expect(code).toBe(0);
    expect(out()).toContain("hr read ../hr-outside-outline/flat.html");
    assertNoHostPaths(all(), roots(dir));
  });

  it("should show the workspace-relative landing path on hr new", async () => {
    const w = ws();
    mkdirSync(join(w, "sweep"), { recursive: true });
    const { io, out, all } = ioAt(w);
    const code = await run(["new", "sweep/new-doc.html"], io);

    expect(code).toBe(0);
    expect(out()).toContain("sweep/new-doc.html");
    expect(out()).not.toContain(w);
    assertNoHostPaths(all(), [w, ...roots(dir)]);
  });
});

describe("hr serve --app-dir · missing directory echoes the typed argument", () => {
  it("should echo the typed relative app-dir", async () => {
    const w = ws();
    writeFileSync(join(w, "doc.html"), FOREIGN_DOC, "utf8");
    const { io, err, all } = ioAt(w);
    const code = await run(["serve", "doc.html", "--app-dir", "../ghost-app"], io);

    expect(code).toBe(EXIT_FAILURE);
    expect(err()).toContain("--app-dir 目录不存在：../ghost-app");
    assertNoHostPaths(all(), [w, ...roots(dir)]);
  });
});

describe("hr template diagnostics · discovered dirs follow the same rule", () => {
  it("should show a workspace-tier broken template dir as workspace-relative", async () => {
    const w = ws();
    mkdirSync(join(w, ".hreader", "templates", "broken-x"), { recursive: true });
    const { io, out, err, all } = ioAt(w);
    const code = await run(["template", "show", "broken-x"], io);

    expect(code).not.toBe(0);
    expect(all()).toContain(".hreader/templates/broken-x");
    expect(all()).not.toContain(w);
    assertNoHostPaths(`${out()}${err()}`, [w, ...roots(dir)]);
  });

  it("should warn workspace-relative for a broken workspace-tier template in hr template list", async () => {
    const w = ws();
    mkdirSync(join(w, ".hreader", "templates", "broken-y"), { recursive: true });
    const { io, err, all } = ioAt(w);
    const code = await run(["template", "list"], io);

    expect(code).toBe(0);
    expect(err()).toContain("broken-y");
    expect(err()).toContain(".hreader/templates/broken-y");
    assertNoHostPaths(all(), [w, ...roots(dir)]);
  });

  it("should substitute the diagnostics message in --json output too", async () => {
    const w = ws();
    mkdirSync(join(w, ".hreader", "templates", "broken-j"), { recursive: true });
    const { io, out, all } = ioAt(w);
    const code = await run(["template", "list", "--json"], io);

    expect(code).toBe(0);
    expect(out()).toContain("broken-j");
    expect(out()).toContain(".hreader/templates/broken-j");
    expect(all()).not.toContain(w);
    assertNoHostPaths(all(), [w, ...roots(dir)]);
  });

  it("should hide a user-tier broken template dir (a discovered path, never typed)", async () => {
    const w = ws();
    const home = join(dir, "..", "hr-fake-home");
    mkdirSync(join(home, ".hreader", "templates", "broken-u"), { recursive: true });
    fixtures.push(home);
    const { io, err, all } = ioAt(w);
    const code = await run(["template", "list"], { ...io, env: { HREADER_HOME: home } });

    expect(code).toBe(0);
    expect(err()).toContain("broken-u");
    expect(err()).toContain("[路径已隐藏]");
    expect(all()).not.toContain(home);
    assertNoHostPaths(all(), [w, ...roots(dir)]);
  });

  it("should show the saved dir workspace-relative on hr template save", async () => {
    const w = ws();
    writeFileSync(join(w, "doc.html"), MANAGED_DOC, "utf8");
    const { io, out, all } = ioAt(w);
    const code = await run(["template", "save", "doc.html", "--id", "my-t"], io);

    expect(code).toBe(0);
    expect(out()).toContain(".hreader/templates/my-t");
    expect(out()).not.toContain(w);
    assertNoHostPaths(all(), [w, ...roots(dir)]);
  });
});

describe("hr style · style.yaml error paths follow the same rule", () => {
  it("should show a broken project style.yaml as workspace-relative", async () => {
    const w = ws();
    mkdirSync(join(w, ".hreader"), { recursive: true });
    writeFileSync(join(w, ".hreader", "style.yaml"), "id: [\n", "utf8");
    writeFileSync(join(w, "doc.html"), FOREIGN_DOC, "utf8");
    const { io, all } = ioAt(w);
    const code = await run(["style", "doc.html", "--tone", "feynman-tech"], io);

    expect(code).not.toBe(0);
    expect(all()).toContain(".hreader/style.yaml");
    expect(all()).not.toContain(w);
    assertNoHostPaths(all(), [w, ...roots(dir)]);
  });

  it("should hide a broken user-tier style.yaml (a discovered path, never typed)", async () => {
    const w = ws();
    const home = join(dir, "..", "hr-fake-home-style");
    mkdirSync(join(home, ".hreader", "styles", "feynman-tech"), { recursive: true });
    writeFileSync(
      join(home, ".hreader", "styles", "feynman-tech", "style.yaml"),
      "id: [\n",
      "utf8",
    );
    fixtures.push(home);
    writeFileSync(join(w, "doc.html"), FOREIGN_DOC, "utf8");
    const { io, err, all } = ioAt(w);
    // `nodeStyleDeps`'s user tier comes from `os.homedir()` — `process.env.HOME` is its only channel.
    const previous = process.env["HOME"];
    process.env["HOME"] = home;
    let code: number;
    try {
      code = await run(["style", "doc.html", "--tone", "feynman-tech"], io);
    } finally {
      if (previous === undefined) delete process.env["HOME"];
      else process.env["HOME"] = previous;
    }

    expect(code).not.toBe(0);
    expect(err()).toContain("[路径已隐藏]");
    expect(all()).not.toContain(home);
    assertNoHostPaths(all(), [w, ...roots(dir)]);
  });
});

describe("hr style extract --out hint · suggestion paths follow the same rule", () => {
  it("should show the project path workspace-relative and the user path hidden", async () => {
    const w = ws();
    mkdirSync(join(w, "styles"), { recursive: true });
    writeFileSync(join(w, "corpus.md"), "第一段一句。\n\n第二段两句。还有一句。\n", "utf8");
    const { io, err, all } = ioAt(w);
    const code = await run(
      [
        "style",
        "extract",
        "corpus.md",
        "--id",
        "my-voice",
        "--out",
        "styles/my-voice.yaml",
        "--no-llm",
      ],
      io,
    );

    expect(code).toBe(0);
    expect(err()).toContain("不在风格发现路径里");
    expect(err()).toContain(".hreader/style.yaml");
    expect(err()).toContain("[路径已隐藏]");
    assertNoHostPaths(all(), [w, ...roots(dir)]);
  });
});

describe("CLI sweep · every command under missing and outside path failures", () => {
  it.each(SWEEP_CASES)(
    "should never print a host path via hr %s (missing + outside)",
    async (name, missing, outside) => {
      for (const argv of [missing, outside]) {
        const { io, all } = ioAt(dir);
        const code = await run(argv, io);
        try {
          assertNoHostPaths(all(), roots(dir));
          expect(all()).not.toContain(dir);
        } catch (error) {
          throw new Error(
            `hr ${name} ${JSON.stringify(argv)} (exit ${String(code)}) leaked: ${String(error)}`,
          );
        }
      }
    },
  );
});
