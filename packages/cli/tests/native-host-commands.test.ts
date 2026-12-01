// This layer covers the two thin commands and their run.ts dispatch IN-PROCESS:
// `nativeHostCommand` (config load → serveHost → error frame + throw on
// not_configured) and `installBrowserHostCommand` (report shaping: install /
// uninstall × json / human × workspace ops), plus `run()` argv-level wiring
// over a real temp home.

import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  depsOf,
  fakeFs,
  fixedClock,
  recordingSleep,
  systemError,
} from "../../core/tests/io/harness.ts";
import {
  installBrowserHostCommand,
  type InstallBrowserHostInput,
} from "../src/commands/install-browser-host";
import { nativeHostCommand } from "../src/commands/native-host";
import { addWorkspace, hostConfigPathOf, type HostConfig } from "../src/native-host/config";
import { EXTENSION_ORIGIN } from "../src/native-host/extension-id";
import type { InstallDeps } from "../src/native-host/install";
import { run, type CliIo } from "../src/run";
import { fieldOf, listOf, withTempDir } from "./harness";

const HOME = "/home/test";
const WS = "/ws";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const frameOf = (message: unknown): Uint8Array => {
  const body = bytes(JSON.stringify(message));
  const frame = new Uint8Array(4 + body.byteLength);
  new DataView(frame.buffer).setUint32(0, body.byteLength, true);
  frame.set(body, 4);
  return frame;
};

const framesIn = (chunks: readonly Uint8Array[]): unknown[] => {
  const raw = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  const out: unknown[] = [];
  let offset = 0;
  while (offset < raw.byteLength) {
    const length = raw.readUInt32LE(offset);
    out.push(JSON.parse(raw.subarray(offset + 4, offset + 4 + length).toString("utf8")));
    offset += 4 + length;
  }
  return out;
};

const stdinOf = (...chunks: readonly Uint8Array[]): AsyncIterable<Uint8Array> => {
  let index = 0;
  return {
    [Symbol.asyncIterator]: () => ({
      next: (): Promise<IteratorResult<Uint8Array>> => {
        const chunk = chunks[index];
        index += 1;
        return Promise.resolve(
          chunk === undefined ? { done: true, value: undefined } : { done: false, value: chunk },
        );
      },
    }),
  };
};

const configJson = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    version: 1,
    workspaces: [{ id: "lib", path: WS, realPath: WS, label: "lib" }],
    defaultWorkspaceId: "lib",
    ...over,
  });

const fakeDeps = (): {
  readonly deps: ReturnType<typeof depsOf>;
  readonly fake: ReturnType<typeof fakeFs>;
} => {
  const fake = fakeFs({});
  fake.state.dirs.add("/home");
  fake.state.dirs.add(HOME);
  const clock = fixedClock(0);
  return { deps: depsOf(fake.port, clock.clock, recordingSleep(clock).sleep), fake };
};

const installDepsOf = (
  fake: ReturnType<typeof fakeFs>,
): { readonly deps: InstallDeps; readonly regs: string[][] } => {
  const regs: string[][] = [];
  return {
    regs,
    deps: {
      fs: fake.port,
      chmod: () => Promise.resolve(),
      regAdd: (argv) => {
        regs.push([...argv]);
        return Promise.resolve();
      },
      regDelete: (argv) => {
        regs.push([...argv]);
        return Promise.resolve();
      },
      regQuery: () => Promise.resolve(""),
    },
  };
};

const installInput = (over: Partial<InstallBrowserHostInput> = {}): InstallBrowserHostInput => ({
  browser: "all",
  uninstall: false,
  status: false,
  addWorkspace: undefined,
  removeWorkspace: undefined,
  statusWorkspace: undefined,
  home: HOME,
  platform: "linux",
  execPath: "/usr/bin/node",
  cliEntry: "/opt/cli.mjs",
  json: true,
  warn: () => undefined,
  ...over,
});

describe("nativeHostCommand", () => {
  it("should load the config and serve frames until EOF", async () => {
    const { deps, fake } = fakeDeps();
    fake.state.dirs.add(WS);
    fake.state.dirs.add(`${HOME}/.hreader`);
    fake.state.files.set(hostConfigPathOf(HOME), bytes(configJson()));
    const out: Uint8Array[] = [];
    const diagnostics: string[] = [];
    const reply = await nativeHostCommand({
      origin: EXTENSION_ORIGIN,
      stdin: stdinOf(frameOf({ type: "hello" })),
      stdoutBytes: (chunk) => out.push(chunk),
      home: HOME,
      cwd: "/cwd",
      deps,
      diagnose: (line) => diagnostics.push(line),
    });
    expect(reply).toBe("");
    expect(fieldOf(framesIn(out)[0], "protocol")).toBe(1);
  });

  it("should answer not_configured with one error frame then rethrow", async () => {
    const { deps } = fakeDeps();
    const out: Uint8Array[] = [];
    let thrown: unknown;
    try {
      await nativeHostCommand({
        origin: EXTENSION_ORIGIN,
        stdin: stdinOf(),
        stdoutBytes: (chunk) => out.push(chunk),
        home: HOME,
        cwd: "/cwd",
        deps,
        diagnose: () => undefined,
      });
    } catch (error: unknown) {
      thrown = error;
    }
    expect(fieldOf(thrown, "code")).toBe("not_configured");
    expect(framesIn(out)).toEqual([
      { ok: false, code: "not_configured", message: expect.any(String) as string },
    ]);
  });

  it("should redact every root in an echoed path — even when roots share prefixes", async () => {
    const { deps, fake } = fakeDeps();
    // Roots chosen so each is a prefix of the next: a shortest-first replace
    // order would leak "/sub/deep" residue instead of a clean <host>.
    const home = "/h";
    const cwd = "/h/sub";
    const ws = "/h/sub/deep";
    fake.state.dirs.add(home);
    fake.state.dirs.add(`${home}/.hreader`);
    fake.state.dirs.add(cwd);
    fake.state.dirs.add(ws);
    fake.state.files.set(
      hostConfigPathOf(home),
      bytes(
        JSON.stringify({
          version: 1,
          workspaces: [{ id: "lib", path: ws, realPath: ws, label: "lib" }],
          defaultWorkspaceId: "lib",
        }),
      ),
    );
    // A dir-chain lstat fault inside writeCapture -> io_failure echoing the abs path.
    fake.fail("lstat", systemError("EIO"), (path) => path === `${ws}/d`);
    const out: Uint8Array[] = [];
    await nativeHostCommand({
      origin: EXTENSION_ORIGIN,
      stdin: stdinOf(
        frameOf({ type: "capture", workspace: "lib", dir: "d", title: "t", html: "<p>x</p>" }),
      ),
      stdoutBytes: (chunk) => out.push(chunk),
      home,
      cwd,
      deps,
      diagnose: () => undefined,
    });
    const frame = framesIn(out)[0];
    expect(fieldOf(frame, "code")).toBe("io_failure");
    const message = String(fieldOf(frame, "message"));
    expect(message).toContain("<host>");
    for (const residue of ["deep", "sub", "/h/"]) {
      expect(message).not.toContain(residue);
    }
  });

  it("should rethrow a non-config HrError without an extra frame", async () => {
    const { deps, fake } = fakeDeps();
    fake.state.dirs.add(WS);
    fake.state.dirs.add(`${HOME}/.hreader`);
    fake.state.files.set(hostConfigPathOf(HOME), bytes(configJson()));
    const out: Uint8Array[] = [];
    let thrown: unknown;
    try {
      await nativeHostCommand({
        origin: "chrome-extension://evil/",
        stdin: stdinOf(),
        stdoutBytes: (chunk) => out.push(chunk),
        home: HOME,
        cwd: "/cwd",
        deps,
        diagnose: () => undefined,
      });
    } catch (error: unknown) {
      thrown = error;
    }
    expect(fieldOf(thrown, "code")).toBe("unknown_origin");
    expect(framesIn(out)).toEqual([
      { ok: false, code: "unknown_origin", message: expect.any(String) as string },
    ]);
  });
});

describe("installBrowserHostCommand", () => {
  it("should emit the install JSON report with workspace ops", async () => {
    const { deps, fake } = fakeDeps();
    fake.state.dirs.add(WS);
    const { deps: installDeps } = installDepsOf(fake);
    const text = await installBrowserHostCommand(
      installInput({ addWorkspace: WS, deps, installDeps }),
    );
    const envelope = JSON.parse(text) as Record<string, unknown>;
    const data = fieldOf(envelope, "data");
    expect(fieldOf(data, "mode")).toBe("install");
    expect(listOf(fieldOf(data, "files")).length).toBe(3);
    const ops = listOf(fieldOf(data, "workspaces"));
    expect(fieldOf(ops[0], "action")).toBe("added");
    expect(fieldOf(ops[0], "id")).toBe("ws");
  });

  it("should report updated when the same workspace is registered twice", async () => {
    const { deps, fake } = fakeDeps();
    fake.state.dirs.add(WS);
    const { deps: installDeps } = installDepsOf(fake);
    await installBrowserHostCommand(installInput({ addWorkspace: WS, deps, installDeps }));
    const text = await installBrowserHostCommand(
      installInput({ addWorkspace: WS, deps, installDeps }),
    );
    const data = fieldOf(JSON.parse(text) as Record<string, unknown>, "data");
    expect(fieldOf(listOf(fieldOf(data, "workspaces"))[0], "action")).toBe("updated");
  });

  it("should render added and updated ops in the human report", async () => {
    const { deps, fake } = fakeDeps();
    fake.state.dirs.add(WS);
    const { deps: installDeps } = installDepsOf(fake);
    const first = await installBrowserHostCommand(
      installInput({ addWorkspace: WS, json: false, deps, installDeps }),
    );
    expect(first).toContain("已登记工作区：ws");
    const second = await installBrowserHostCommand(
      installInput({ addWorkspace: WS, json: false, deps, installDeps }),
    );
    expect(second).toContain("已更新工作区：ws");
  });

  it("should emit the uninstall human report and the removed op", async () => {
    const { deps, fake } = fakeDeps();
    fake.state.dirs.add(WS);
    const { deps: installDeps, regs } = installDepsOf(fake);
    const { entry } = await addWorkspace(HOME, WS, fake.port);
    const text = await installBrowserHostCommand(
      installInput({
        uninstall: true,
        removeWorkspace: entry.id,
        json: false,
        platform: "win32",
        deps,
        installDeps,
      }),
    );
    expect(text).toContain("已移除宿主启动脚本");
    expect(text).toContain("已删除注册表项");
    expect(text).toContain(`已移除工作区：${entry.id}`);
    expect(text).toContain("宿主配置：");
    expect(regs.length).toBe(2); // chrome + edge registry deletes
    expect(regs[0]?.[0]).toBe("delete");
    const winInstall = await installBrowserHostCommand(
      installInput({ json: false, platform: "win32", deps, installDeps }),
    );
    expect(winInstall).toContain("已写入注册表项");
    expect(regs.length).toBe(4); // the two deletes above plus two adds here
    expect(regs[2]?.[0]).toBe("add");
  });

  it("should emit the install human report for the plain install path", async () => {
    const { deps, fake } = fakeDeps();
    const { deps: installDeps } = installDepsOf(fake);
    const text = await installBrowserHostCommand(
      installInput({ json: false, browser: "chrome", deps, installDeps }),
    );
    expect(text).toContain("已写入宿主启动脚本");
    expect(text).toContain("已写入 manifest：");
    expect(text).toContain("宿主配置：");
  });
});

describe("run · native-host / install-browser-host dispatch", () => {
  const ioOf = (
    home: string | undefined,
    cwd: string,
    over: Partial<CliIo> = {},
  ): {
    readonly io: CliIo;
    readonly out: string[];
    readonly err: string[];
    readonly frames: Uint8Array[];
  } => {
    const out: string[] = [];
    const err: string[] = [];
    const frames: Uint8Array[] = [];
    return {
      out,
      err,
      frames,
      io: {
        cwd,
        stdout: (text) => out.push(text),
        stderr: (text) => err.push(text),
        readStdin: () => Promise.resolve(new Uint8Array()),
        ...(home === undefined ? {} : { home }),
        stdoutBytes: (chunk) => frames.push(chunk),
        stdinStream: stdinOf(frameOf({ type: "hello" })),
        platform: "linux",
        execPath: process.execPath,
        cliEntry: "/x/dist/cli.mjs",
        debug: false,
        launchParentPid: process.ppid,
        ...over,
      },
    };
  };

  const seedConfig = (home: string, workspace: string): void => {
    mkdirSync(join(home, ".hreader"), { recursive: true });
    writeFileSync(
      join(home, ".hreader", "browser-host.json"),
      JSON.stringify({
        version: 1,
        workspaces: [
          {
            id: "lib",
            path: realpathSync(workspace),
            realPath: realpathSync(workspace),
            label: "lib",
          },
        ],
        defaultWorkspaceId: "lib",
      } satisfies HostConfig),
      // The registry must be owner-only — the real load path refuses wider modes.
      { mode: 0o600 },
    );
  };

  it("should dispatch native-host argv into the frame loop", async () => {
    await withTempDir(async (dir) => {
      seedConfig(dir, dir);
      const { io, frames } = ioOf(dir, dir);
      const code = await run(["native-host", EXTENSION_ORIGIN], io);
      expect(code).toBe(0);
      expect(fieldOf(framesIn(frames)[0], "protocol")).toBe(1);
    });
  });

  it("should treat an absent stdinStream as an already-closed peer (EOF, exit 0)", async () => {
    await withTempDir(async (dir) => {
      seedConfig(dir, dir);
      const { io: base, frames } = ioOf(dir, dir);
      const io = { ...base };
      Reflect.deleteProperty(io, "stdinStream");
      expect(await run(["native-host", EXTENSION_ORIGIN], io)).toBe(0);
      expect(frames).toEqual([]);
    });
  });

  it("should exit 1 when the registry is missing (frame answered first)", async () => {
    await withTempDir(async (dir) => {
      const { io, frames } = ioOf(dir, dir);
      const code = await run(["native-host", EXTENSION_ORIGIN], io);
      expect(code).toBe(1);
      expect(fieldOf(framesIn(frames)[0], "code")).toBe("not_configured");
    });
  });

  it("should exit 2 on a bad argv for either new command", async () => {
    await withTempDir(async (dir) => {
      const { io } = ioOf(dir, dir);
      expect(await run(["native-host", "a", "bogus"], io)).toBe(2);
      const second = ioOf(dir, dir);
      expect(await run(["install-browser-host", "--browser", "firefox"], second.io)).toBe(2);
    });
  });

  it("should dispatch install-browser-host and land real files under the injected home", async () => {
    await withTempDir(async (home) => {
      await withTempDir(async (workspace) => {
        const { io, out } = ioOf(home, home);
        const code = await run(["install-browser-host", "--workspace", workspace, "--json"], io);
        expect(code).toBe(0);
        const report = JSON.parse(out.join("")) as Record<string, unknown>;
        expect(fieldOf(report, "ok")).toBe(true);
        const data = fieldOf(report, "data");
        expect(fieldOf(data, "mode")).toBe("install");
        expect(fieldOf(listOf(fieldOf(data, "workspaces"))[0], "action")).toBe("added");
      });
    });
  });

  it("should anchor the install at env HREADER_HOME when io.home is absent", async () => {
    await withTempDir(async (envHome) => {
      const { io } = ioOf(undefined, "", { env: { HREADER_HOME: envHome } });
      const code = await run(["install-browser-host", "--browser", "chrome"], io);
      expect(code).toBe(0);
      expect(existsSync(join(envHome, ".hreader", "native-host", "hr-native-host.sh"))).toBe(true);
    });
  });

  it("should fall back to homedir() when HREADER_HOME is empty or absent", async () => {
    // native-host only READS its home — landing on the worker's isolated homedir()
    // answers not_configured and leaves nothing behind for the worker-home guard.
    const empty = ioOf(undefined, "", { env: { HREADER_HOME: "" } });
    expect(await run(["native-host", EXTENSION_ORIGIN], empty.io)).toBe(1);
    const absent = ioOf(undefined, "", { env: {} });
    expect(await run(["native-host", EXTENSION_ORIGIN], absent.io)).toBe(1);
    const noEnv = ioOf(undefined, "");
    expect(await run(["native-host", EXTENSION_ORIGIN], noEnv.io)).toBe(1);
  });

  it("should honor --home on install-browser-host and refuse a missing one", async () => {
    await withTempDir(async (dir) => {
      const { io } = ioOf("", dir);
      const code = await run(["install-browser-host", "--home", dir, "--browser", "chrome"], io);
      expect(code).toBe(0);
      expect(existsSync(join(dir, ".hreader", "native-host", "hr-native-host.sh"))).toBe(true);
      const second = ioOf("", dir);
      expect(await run(["install-browser-host", "--home", join(dir, "ghost")], second.io)).toBe(2);
    });
  });

  it("should dispatch install-browser-host --uninstall", async () => {
    await withTempDir(async (home) => {
      const { io } = ioOf(home, home);
      await run(["install-browser-host"], io);
      const second = ioOf(home, home);
      const code = await run(["install-browser-host", "--uninstall"], second.io);
      expect(code).toBe(0);
      const launcher = join(home, ".hreader", "native-host", "hr-native-host.sh");
      expect(existsSync(launcher)).toBe(false);
    });
  });
});
