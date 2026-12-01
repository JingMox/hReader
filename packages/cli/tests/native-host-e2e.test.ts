// This layer drives the REAL spawned CLI over REAL stdio: `hr native-host`
// gets framed bytes on stdin and must answer with nothing-but-frames on
// stdout; `hr install-browser-host` lands manifests/launcher under a per-test
// HREADER_HOME so no real home or browser dir is ever touched.

import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { assertNoHostPaths } from "../../../tests/adversarial/no-host-paths.ts";
import { EXTENSION_ORIGIN } from "../src/native-host/extension-id";
import {
  fieldOf,
  keysOf,
  listOf,
  MAIN,
  parseJsonLine,
  runCli,
  TIMEOUT_MS,
  withTempDir,
} from "./harness";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const frameOf = (message: unknown, raw?: string): Uint8Array => {
  const body = raw === undefined ? bytes(JSON.stringify(message)) : bytes(raw);
  const frame = new Uint8Array(4 + body.byteLength);
  new DataView(frame.buffer).setUint32(0, body.byteLength, true);
  frame.set(body, 4);
  return frame;
};

const concatBytes = (chunks: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

interface CliBytesResult {
  readonly code: number | null;
  /** stdout verbatim — frame headers contain arbitrary bytes; utf8-decoding them (runCli) corrupts offsets. */
  readonly stdoutBytes: Buffer;
  readonly stderr: string;
}

/** `runCli` collects stdout as utf8 text — fine for line output, lossy for binary frames. This variant keeps the raw bytes. */
const runCliBytes = async (
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly stdin?: Uint8Array;
  },
): Promise<CliBytesResult> =>
  new Promise<CliBytesResult>((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", MAIN, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI subprocess did not exit: ${args.join(" ")}`));
    }, TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdoutBytes: Buffer.concat(out), stderr });
    });
    if (options.stdin !== undefined && child.stdin !== null) child.stdin.end(options.stdin);
  });

/** Walk every frame on stdout; a stray non-frame byte throws here, failing the case loudly. */
const framesIn = (raw: Buffer): unknown[] => {
  const out: unknown[] = [];
  let offset = 0;
  while (offset < raw.byteLength) {
    const length = raw.readUInt32LE(offset);
    out.push(JSON.parse(raw.subarray(offset + 4, offset + 4 + length).toString("utf8")));
    offset += 4 + length;
  }
  return out;
};

/** The browser's manifest dir under the injected home (macOS vs Linux layout). */
const manifestDirOf = (home: string, browser: "chrome" | "edge"): string =>
  process.platform === "darwin"
    ? join(
        home,
        "Library",
        "Application Support",
        browser === "chrome" ? "Google/Chrome" : "Microsoft Edge",
        "NativeMessagingHosts",
      )
    : join(
        home,
        ".config",
        browser === "chrome" ? "google-chrome" : "microsoft-edge",
        "NativeMessagingHosts",
      );

const hostHomeOf = (home: string): { readonly config: string; readonly launcher: string } => ({
  config: join(home, ".hreader", "browser-host.json"),
  launcher: join(
    home,
    ".hreader",
    "native-host",
    process.platform === "win32" ? "hr-native-host.cmd" : "hr-native-host.sh",
  ),
});

const serve = async (
  workspaceDir: string,
  home: string,
  messages: readonly Uint8Array[],
  origin: string = EXTENSION_ORIGIN,
): Promise<{
  readonly code: number | null;
  readonly frames: unknown[];
  readonly stderr: string;
}> => {
  const result = await runCliBytes(["native-host", origin], {
    cwd: workspaceDir,
    env: { HREADER_HOME: home },
    stdin: concatBytes(messages),
  });
  return { code: result.code, frames: framesIn(result.stdoutBytes), stderr: result.stderr };
};

describe("hr install-browser-host", () => {
  it("should install the manifest + launcher and register the workspace", async () => {
    await withTempDir(async (workspace) => {
      await withTempDir(async (home) => {
        const install = await runCli(["install-browser-host", "--workspace", workspace], {
          env: { HREADER_HOME: home },
        });
        expect(install.code).toBe(0);
        expect(install.stderr).toBe("");

        const { config, launcher } = hostHomeOf(home);
        expect(existsSync(config)).toBe(true);
        expect(existsSync(launcher)).toBe(true);
        // The installer must pin the trust registry owner-only — wider modes
        // would trip the load-time refusal. Skipped on win32: Node synthesizes
        // modes there, ACLs carry the real policy.
        if (process.platform !== "win32") {
          expect(statSync(config).mode & 0o777).toBe(0o600);
        }
        const registry = JSON.parse(readFileSync(config, "utf8")) as {
          workspaces: { path: string; realPath?: string }[];
        };
        expect(registry.workspaces[0]?.realPath).toBe(realpathSync(workspace));
        const manifest = join(manifestDirOf(home, "chrome"), "app.hreader.capture.json");
        expect(existsSync(manifest)).toBe(true);
        const body = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, unknown>;
        expect(body["name"]).toBe("app.hreader.capture");
        expect(body["path"]).toBe(launcher);
        expect(body["type"]).toBe("stdio");
        expect(listOf(body["allowed_origins"])).toEqual([EXTENSION_ORIGIN]);
      });
    });
  });

  it("should install only the edge manifest for --browser edge", async () => {
    await withTempDir(async (home) => {
      const install = await runCli(["install-browser-host", "--browser", "edge"], {
        env: { HREADER_HOME: home },
      });
      expect(install.code).toBe(0);
      expect(existsSync(join(manifestDirOf(home, "edge"), "app.hreader.capture.json"))).toBe(true);
      expect(existsSync(join(manifestDirOf(home, "chrome"), "app.hreader.capture.json"))).toBe(
        false,
      );
    });
  });

  it("should emit the install report as JSON under --json", async () => {
    await withTempDir(async (workspace) => {
      await withTempDir(async (home) => {
        const install = await runCli(
          ["install-browser-host", "--workspace", workspace, "--browser", "all", "--json"],
          { env: { HREADER_HOME: home } },
        );
        expect(install.code).toBe(0);
        const report = parseJsonLine(install.stdout);
        expect(fieldOf(report, "ok")).toBe(true);
        const data = fieldOf(report, "data");
        expect(fieldOf(data, "mode")).toBe("install");
        expect(listOf(fieldOf(data, "files")).length).toBe(3);
        const ops = listOf(fieldOf(data, "workspaces"));
        expect(fieldOf(ops[0], "action")).toBe("added");
      });
    });
  });

  it("should remove exactly what --uninstall installed", async () => {
    await withTempDir(async (workspace) => {
      await withTempDir(async (home) => {
        const { config, launcher } = hostHomeOf(home);
        await runCli(["install-browser-host", "--workspace", workspace], {
          env: { HREADER_HOME: home },
        });
        expect(existsSync(launcher)).toBe(true);
        expect(existsSync(config)).toBe(true);
        const out = await runCli(["install-browser-host", "--uninstall"], {
          env: { HREADER_HOME: home },
        });
        expect(out.code).toBe(0);
        expect(existsSync(launcher)).toBe(false);
        expect(existsSync(join(manifestDirOf(home, "chrome"), "app.hreader.capture.json"))).toBe(
          false,
        );
        expect(existsSync(config)).toBe(true); // config is operator data — uninstall never touches it
      });
    });
  });

  it("should deregister a workspace via --remove-workspace", async () => {
    await withTempDir(async (workspace) => {
      await withTempDir(async (home) => {
        await runCli(["install-browser-host", "--workspace", workspace], {
          env: { HREADER_HOME: home },
        });
        const configBefore = JSON.parse(readFileSync(hostHomeOf(home).config, "utf8")) as {
          workspaces: { id: string }[];
        };
        const id = configBefore.workspaces[0]?.id ?? "<none>";
        const out = await runCli(["install-browser-host", "--remove-workspace", id], {
          env: { HREADER_HOME: home },
        });
        expect(out.code).toBe(0);
        const configAfter = JSON.parse(readFileSync(hostHomeOf(home).config, "utf8")) as {
          workspaces: unknown[];
        };
        expect(configAfter.workspaces).toEqual([]);
      });
    });
  });

  it("should refuse a --workspace that does not exist", async () => {
    await withTempDir(async (home) => {
      const out = await runCli(["install-browser-host", "--workspace", join(home, "ghost-dir")], {
        env: { HREADER_HOME: home },
      });
      expect(out.code).not.toBe(0);
    });
  });

  it("should flip --status --json from all-absent to installed after a real install", async () => {
    await withTempDir(async (workspace) => {
      await withTempDir(async (home) => {
        const before = await runCli(["install-browser-host", "--status", "--json"], {
          env: { HREADER_HOME: home },
        });
        expect(before.code).toBe(0);
        const empty = fieldOf(parseJsonLine(before.stdout), "data");
        expect(fieldOf(fieldOf(empty, "browsers"), "chrome")).toEqual({
          installed: false,
          launcherOk: false,
        });
        expect(fieldOf(empty, "registry")).toBe("missing");

        await runCli(["install-browser-host", "--workspace", workspace], {
          env: { HREADER_HOME: home },
        });
        const after = await runCli(["install-browser-host", "--status", "--json"], {
          env: { HREADER_HOME: home },
          cwd: workspace,
        });
        expect(after.code).toBe(0);
        const data = fieldOf(parseJsonLine(after.stdout), "data");
        expect(keysOf(data)).toEqual([
          "browsers",
          "workspaces",
          "defaultWorkspaceId",
          "registry",
          "workspaceRegistered",
        ]);
        expect(fieldOf(fieldOf(data, "browsers"), "chrome")).toEqual({
          installed: true,
          launcherOk: true,
        });
        expect(fieldOf(fieldOf(data, "browsers"), "edge")).toEqual({
          installed: true,
          launcherOk: true,
        });
        const workspaces = listOf(fieldOf(data, "workspaces"));
        expect(workspaces.length).toBe(1);
        // Labels must be bare names — a path in here is exactly the leak the checker guards.
        expect(String(fieldOf(workspaces[0], "label"))).not.toContain("/");
        expect(fieldOf(data, "registry")).toBe("ok");
        // The verdict is cwd-relative: inside the registered dir it is true, elsewhere false.
        expect(fieldOf(data, "workspaceRegistered")).toBe(true);
        assertNoHostPaths(after.stdout, [workspace, home]);
        assertNoHostPaths(after.stderr, [workspace, home]);
        const elsewhere = await runCli(["install-browser-host", "--status", "--json"], {
          env: { HREADER_HOME: home },
          cwd: home,
        });
        expect(elsewhere.code).toBe(0);
        expect(
          fieldOf(fieldOf(parseJsonLine(elsewhere.stdout), "data"), "workspaceRegistered"),
        ).toBe(false);
        assertNoHostPaths(elsewhere.stdout + elsewhere.stderr, [workspace, home]);
      });
    });
  });

  it("should print the human --status lines", async () => {
    await withTempDir(async (home) => {
      const out = await runCli(["install-browser-host", "--status"], {
        env: { HREADER_HOME: home },
      });
      expect(out.code).toBe(0);
      expect(out.stdout).toBe("Chrome：未安装\nEdge：未安装\n宿主配置：未配置\n");
      assertNoHostPaths(out.stdout + out.stderr, [home]);
    });
  });

  it("should refuse --status combined with mutating flags as a usage error", async () => {
    await withTempDir(async (home) => {
      const out = await runCli(["install-browser-host", "--status", "--workspace", home], {
        env: { HREADER_HOME: home },
      });
      expect(out.code).toBe(2);
      expect(out.stderr).toContain("--status 不能与");
      assertNoHostPaths(out.stdout, [home]);
    });
  });
});

describe("hr native-host over real stdio", () => {
  const withHost = async (
    run: (ctx: { workspace: string; home: string }) => Promise<void>,
  ): Promise<void> => {
    await withTempDir(async (workspace) => {
      await withTempDir(async (home) => {
        const install = await runCli(["install-browser-host", "--workspace", workspace], {
          env: { HREADER_HOME: home },
        });
        expect(install.code).toBe(0);
        await run({ workspace, home });
      });
    });
  };

  it("should answer hello then exit 0 on EOF", async () => {
    await withHost(async ({ workspace, home }) => {
      const result = await serve(workspace, home, [frameOf({ type: "hello" })]);
      expect(result.code).toBe(0);
      expect(result.frames).toEqual([
        { ok: true, protocol: 1, capabilities: { capture: true, listTargets: true } },
      ]);
      expect(result.stderr).toBe("");
    });
  });

  it("should exit 0 silently on immediate EOF", async () => {
    await withHost(async ({ workspace, home }) => {
      const result = await serve(workspace, home, []);
      expect(result.code).toBe(0);
      expect(result.frames).toEqual([]);
    });
  });

  it("should round-trip a capture onto the real disk", async () => {
    await withHost(async ({ workspace, home }) => {
      mkdirSync(join(workspace, "clips"));
      const result = await serve(workspace, home, [
        frameOf({
          type: "capture",
          dir: "clips",
          title: "Spawned Page",
          html: '<p onclick="x()">hi<script>bad()</script></p>',
          sourceUrl: "https://example.com/a",
          assets: [{ path: "img/p.png", bytes: Buffer.from("PNG!").toString("base64") }],
        }),
      ]);
      expect(result.code).toBe(0);
      expect(result.frames).toEqual([{ ok: true, path: "clips/spawned-page/index.html" }]);
      const stored = readFileSync(join(workspace, "clips", "spawned-page", "index.html"), "utf8");
      expect(stored).not.toContain("<script");
      expect(stored).not.toContain("onclick");
      expect(
        readFileSync(join(workspace, "clips", "spawned-page", "assets", "img", "p.png"), "utf8"),
      ).toBe("PNG!");
      assertNoHostPaths(result.stderr, [workspace, home]);
    });
  });

  it("should answer listTargets with the workspace tree, dirs only", async () => {
    await withHost(async ({ workspace, home }) => {
      mkdirSync(join(workspace, "alpha", "nested"), { recursive: true });
      writeFileSync(join(workspace, "top.txt"), "x");
      const result = await serve(workspace, home, [frameOf({ type: "listTargets" })]);
      expect(result.code).toBe(0);
      const workspaces = listOf(fieldOf(result.frames[0], "workspaces"));
      expect(workspaces.length).toBe(1);
      const dirs = listOf(fieldOf(workspaces[0], "dirs"));
      const names = dirs.map((dir) => fieldOf(dir, "name"));
      expect(names).toEqual(["alpha"]);
      expect(names).not.toContain("top.txt");
      expect(names).not.toContain(".hreader");
      assertNoHostPaths(JSON.stringify(result.frames), [workspace, home]);
    });
  });

  it("should flag selectable dirs and round-trip a CJK capture end to end", async () => {
    await withHost(async ({ workspace, home }) => {
      mkdirSync(join(workspace, "论文"));
      mkdirSync(join(workspace, "a.b"));
      const result = await serve(workspace, home, [
        frameOf({ type: "listTargets" }),
        frameOf({
          type: "capture",
          dir: "论文",
          title: "深度学习 入门：第 1 章",
          html: "<p>学</p>",
        }),
        frameOf({ type: "capture", dir: "a.b", title: "X", html: "<p>x</p>" }),
      ]);
      expect(result.code).toBe(0);
      const workspaces = listOf(fieldOf(result.frames[0], "workspaces"));
      const dirs = listOf(fieldOf(workspaces[0], "dirs"));
      const byName = new Map(
        dirs.map((dir) => [String(fieldOf(dir, "name")), fieldOf(dir, "selectable")]),
      );
      expect(byName.get("论文")).toBe(true);
      expect(byName.get("a.b")).toBe(false);
      expect(result.frames[1]).toEqual({
        ok: true,
        path: "论文/深度学习-入门-第-1-章/index.html",
      });
      expect(existsSync(join(workspace, "论文", "深度学习-入门-第-1-章", "index.html"))).toBe(true);
      expect(result.frames[2]).toEqual({
        ok: false,
        code: "invalid_input",
        message: expect.any(String) as string,
      });
      assertNoHostPaths(JSON.stringify(result.frames), [workspace, home]);
      assertNoHostPaths(result.stderr, [workspace, home]);
    });
  });

  it("should serve sequential requests in order", async () => {
    await withHost(async ({ workspace, home }) => {
      const result = await serve(workspace, home, [
        frameOf({ type: "hello" }),
        frameOf({ type: "listTargets" }),
        frameOf({ type: "hello" }),
      ]);
      expect(result.code).toBe(0);
      expect(result.frames.length).toBe(3);
      expect(fieldOf(result.frames[0], "protocol")).toBe(1);
      expect(fieldOf(result.frames[2], "protocol")).toBe(1);
    });
  });

  it("should refuse an unlisted origin with one frame then exit 1", async () => {
    await withHost(async ({ workspace, home }) => {
      const result = await serve(
        workspace,
        home,
        [frameOf({ type: "hello" })],
        "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/",
      );
      expect(result.code).toBe(1);
      expect(result.frames).toEqual([
        { ok: false, code: "unknown_origin", message: expect.any(String) as string },
      ]);
      expect(result.stderr.length).toBeLessThan(4096);
      assertNoHostPaths(result.stderr, [workspace, home]);
    });
  });

  it("should answer a capture for an unregistered workspace with not_configured", async () => {
    await withHost(async ({ workspace, home }) => {
      const result = await serve(workspace, home, [
        frameOf({ type: "capture", workspace: "ghost", html: "<p>x</p>" }),
      ]);
      expect(result.code).toBe(0);
      expect(result.frames).toEqual([
        { ok: false, code: "not_configured", message: expect.any(String) as string },
      ]);
    });
  });

  it("should answer invalid JSON with one error frame and exit cleanly", async () => {
    await withHost(async ({ workspace, home }) => {
      const result = await serve(workspace, home, [frameOf(null, "{not json")]);
      expect(result.code).toBe(0);
      expect(result.frames).toEqual([
        { ok: false, code: "invalid_payload", message: expect.any(String) as string },
      ]);
      expect(result.stderr.length).toBeLessThan(4096);
    });
  });

  it("should answer an overlong frame header with too_large and exit cleanly", async () => {
    await withHost(async ({ workspace, home }) => {
      const header = new Uint8Array(4);
      new DataView(header.buffer).setUint32(0, 64 * 1024 * 1024 + 1, true);
      const result = await serve(workspace, home, [header]);
      expect(result.code).toBe(0);
      expect(result.frames).toEqual([
        { ok: false, code: "too_large", message: expect.any(String) as string },
      ]);
      expect(result.stderr.length).toBeLessThan(4096);
    });
  });

  it("should answer a mid-frame EOF with one error frame and exit cleanly", async () => {
    await withHost(async ({ workspace, home }) => {
      const header = new Uint8Array(4);
      new DataView(header.buffer).setUint32(0, 50, true);
      const result = await serve(workspace, home, [concatBytes([header, bytes("{}")])]);
      expect(result.code).toBe(0);
      expect(result.frames).toEqual([
        { ok: false, code: "invalid_payload", message: expect.any(String) as string },
      ]);
    });
  });

  it("should answer an unknown message type and keep serving", async () => {
    await withHost(async ({ workspace, home }) => {
      const result = await serve(workspace, home, [
        frameOf({ type: "nope" }),
        frameOf({ type: "hello" }),
      ]);
      expect(result.code).toBe(0);
      expect(fieldOf(result.frames[0], "code")).toBe("unknown_type");
      expect(fieldOf(result.frames[1], "ok")).toBe(true);
    });
  });

  it("should answer not_configured with one frame and exit 1 when no registry exists", async () => {
    await withTempDir(async (workspace) => {
      await withTempDir(async (home) => {
        const result = await serve(workspace, home, [frameOf({ type: "hello" })]);
        expect(result.code).toBe(1);
        expect(result.frames).toEqual([
          { ok: false, code: "not_configured", message: expect.any(String) as string },
        ]);
      });
    });
  });

  it("should refuse a hostile capture dir without leaking the workspace path", async () => {
    await withHost(async ({ workspace, home }) => {
      const result = await serve(workspace, home, [
        frameOf({ type: "capture", dir: "../escape", html: "<p>x</p>" }),
      ]);
      expect(result.code).toBe(0);
      expect(fieldOf(result.frames[0], "ok")).toBe(false);
      const message = String(fieldOf(result.frames[0], "message"));
      expect(message).not.toContain(workspace);
      assertNoHostPaths(message, [workspace, home]);
      assertNoHostPaths(result.stderr, [workspace, home]);
    });
  });

  it("should refuse a capture when the registered root was swapped to a symlink", async () => {
    await withTempDir(async (outside) => {
      writeFileSync(join(outside, "keep.txt"), "untouched");
      await withHost(async ({ workspace, home }) => {
        // Post-registration swap: real dir out, same-named symlink to outside in.
        rmSync(workspace, { recursive: true, force: true });
        symlinkSync(outside, workspace);
        const result = await serve(workspace, home, [
          frameOf({ type: "capture", dir: "docs", title: "X", html: "<p>x</p>" }),
        ]);
        expect(result.code).toBe(0);
        expect(result.frames).toEqual([
          { ok: false, code: "not_configured", message: expect.any(String) as string },
        ]);
      });
      // The outside directory must be byte-identical: nothing landed there.
      expect(readdirSync(outside).sort()).toEqual(["keep.txt"]);
      expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("untouched");
    });
  });

  it("should refuse a capture when the registered root was renamed and repointed", async () => {
    await withTempDir(async (root) => {
      await withTempDir(async (home) => {
        const a = join(root, "a");
        const b = join(root, "b");
        const ws = join(a, "ws");
        mkdirSync(join(b, "ws"), { recursive: true });
        mkdirSync(ws, { recursive: true });
        mkdirSync(join(home, ".hreader"), { recursive: true });
        writeFileSync(
          hostHomeOf(home).config,
          JSON.stringify({
            version: 1,
            workspaces: [
              { id: "ws", path: realpathSync(ws), realPath: realpathSync(ws), label: "ws" },
            ],
            defaultWorkspaceId: "ws",
          }),
          { mode: 0o600 },
        );
        // Rename the registered root away, then make its old name a link to a
        // different real dir: same path text, different resolution.
        renameSync(a, join(root, "a-renamed"));
        symlinkSync(b, a);
        const result = await serve(ws, home, [
          frameOf({ type: "capture", dir: "docs", title: "X", html: "<p>x</p>" }),
        ]);
        expect(result.code).toBe(0);
        expect(result.frames).toEqual([
          { ok: false, code: "not_configured", message: expect.any(String) as string },
        ]);
        // Neither the repointed target nor the renamed-away root saw a write.
        expect(readdirSync(join(b, "ws"))).toEqual([]);
        expect(readdirSync(join(root, "a-renamed", "ws"))).toEqual([]);
      });
    });
  });

  it.skipIf(process.platform === "win32")(
    "should refuse a world-writable registry with one frame and exit 1",
    async () => {
      await withHost(async ({ workspace, home }) => {
        chmodSync(hostHomeOf(home).config, 0o666);
        const result = await serve(workspace, home, [frameOf({ type: "hello" })]);
        expect(result.code).toBe(1);
        expect(result.frames).toEqual([
          { ok: false, code: "not_configured", message: expect.any(String) as string },
        ]);
      });
    },
  );
});
