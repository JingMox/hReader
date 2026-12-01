// This layer covers `hr install-browser-host --status`: the read-only probe
// over a fake fs (manifest location + allowed_origins pin + launcher liveness,
// the registry's missing/invalid/ok tri-state), the win32 `reg query` seam,
// and the command/run-level receipts. Output is asserted path-free — the JSON
// is a desktop-shell contract that must never echo a host path.

import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { assertNoHostPaths } from "../../../tests/adversarial/no-host-paths.ts";
import { fakeFs, mkdirAt } from "../../core/tests/io/harness.ts";
import {
  installBrowserHostCommand,
  type InstallBrowserHostInput,
} from "../src/commands/install-browser-host";
import { addWorkspace, hostConfigPathOf } from "../src/native-host/config";
import { EXTENSION_ORIGIN } from "../src/native-host/extension-id";
import {
  browserHostStatus,
  installBrowserHost,
  MANIFEST_FILE,
  type InstallDeps,
} from "../src/native-host/install";
import { regQueryRunnerOf, type SpawnedWithStdout } from "../src/native-host/node-io";
import { run, type CliIo } from "../src/run";
import { fieldOf, keysOf, listOf, parseJsonLine, withTempDir } from "./harness";

const HOME = "/home/test";
const CHROME_DIR = `${HOME}/.config/google-chrome/NativeMessagingHosts`;
const EDGE_DIR = `${HOME}/.config/microsoft-edge/NativeMessagingHosts`;
const HOST_DIR = `${HOME}/.hreader/native-host`;
const LAUNCHER = `${HOST_DIR}/hr-native-host.sh`;

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const manifest = (
  path: unknown = LAUNCHER,
  origins: readonly string[] = [EXTENSION_ORIGIN],
): string =>
  JSON.stringify({
    name: "app.hreader.capture",
    description: "hReader capture host",
    path,
    type: "stdio",
    allowed_origins: origins,
  });

/** An InstallDeps where only fs + regQuery matter; the rest is never called on the status path. */
const installDepsOf = (fake: ReturnType<typeof fakeFs>, regOut?: string): InstallDeps => ({
  fs: fake.port,
  chmod: () => Promise.resolve(),
  regAdd: () => Promise.resolve(),
  regDelete: () => Promise.resolve(),
  regQuery: (argv) =>
    regOut === undefined
      ? Promise.reject(new Error(`unexpected reg query: ${argv.join(" ")}`))
      : Promise.resolve(regOut),
});

/** Inject a st_mode into every lstat answer — the fake fs reports no mode of its own. */
const withMode = (
  fake: ReturnType<typeof fakeFs>,
  mode: number,
): Pick<InstallDeps, "fs" | "regQuery"> => ({
  fs: {
    ...fake.port,
    lstat: async (path: string) => ({ ...(await fake.port.lstat(path)), mode }),
  },
  regQuery: () => Promise.reject(new Error("no reg.exe on POSIX")),
});

const seedInstall = async (
  fake: ReturnType<typeof fakeFs>,
  browsers: readonly ("chrome" | "edge")[],
): Promise<void> => {
  await installBrowserHost(
    {
      home: HOME,
      platform: "linux",
      execPath: "/usr/bin/node",
      cliEntry: "/opt/cli.mjs",
      browsers,
    },
    installDepsOf(fake),
  );
};

describe("browserHostStatus", () => {
  it("should report both browsers uninstalled and the registry missing on an empty home", async () => {
    const fake = fakeFs({});
    const status = await browserHostStatus({ home: HOME, platform: "linux" }, installDepsOf(fake));
    expect(status).toEqual({
      browsers: {
        chrome: { installed: false, launcherOk: false },
        edge: { installed: false, launcherOk: false },
      },
      workspaces: [],
      defaultWorkspaceId: null,
      registry: "missing",
      workspaceRegistered: false,
    });
  });

  it("should report chrome installed after a real install, edge still missing", async () => {
    const fake = fakeFs({});
    await seedInstall(fake, ["chrome"]);
    const status = await browserHostStatus({ home: HOME, platform: "linux" }, installDepsOf(fake));
    expect(status.browsers.chrome).toEqual({ installed: true, launcherOk: true });
    expect(status.browsers.edge).toEqual({ installed: false, launcherOk: false });
  });

  it("should read the registry through the loader: ok with id/label/default only", async () => {
    const fake = fakeFs({});
    fake.state.dirs.add("/ws/lib");
    fake.state.dirs.add("/ws/second");
    await addWorkspace(HOME, "/ws/lib", fake.port);
    await addWorkspace(HOME, "/ws/second", fake.port);
    const status = await browserHostStatus({ home: HOME, platform: "linux" }, installDepsOf(fake));
    expect(status.registry).toBe("ok");
    expect(status.workspaces).toEqual([
      { id: "lib", label: "lib" },
      { id: "second", label: "second" },
    ]);
    // The first registration keeps the default while its id survives; the report carries the id, never the path.
    expect(status.defaultWorkspaceId).toBe("lib");
  });

  it("should report a valid-but-empty registry with defaultWorkspaceId null", async () => {
    const fake = fakeFs({
      [hostConfigPathOf(HOME)]: JSON.stringify({ version: 1, workspaces: [] }),
    });
    const status = await browserHostStatus({ home: HOME, platform: "linux" }, installDepsOf(fake));
    expect(status.registry).toBe("ok");
    expect(status.workspaces).toEqual([]);
    expect(status.defaultWorkspaceId).toBeNull();
  });

  it("should call a present-but-unreadable registry invalid", async () => {
    for (const seed of [
      { [hostConfigPathOf(HOME)]: "{not json" },
      { [hostConfigPathOf(HOME)]: '{"version":1,"workspaces":[{}]}' },
      { [hostConfigPathOf(HOME)]: '{"version":1,"workspaces":[],"__proto__":{}}' },
    ]) {
      const fake = fakeFs(seed);
      const status = await browserHostStatus(
        { home: HOME, platform: "linux" },
        installDepsOf(fake),
      );
      expect(status.registry).toBe("invalid");
      expect(status.workspaces).toEqual([]);
    }
    const linked = fakeFs({ "/elsewhere/cfg.json": "{}" });
    linked.state.links.set(hostConfigPathOf(HOME), "/elsewhere/cfg.json");
    expect(
      (await browserHostStatus({ home: HOME, platform: "linux" }, installDepsOf(linked))).registry,
    ).toBe("invalid");
    const dirInPlace = fakeFs({});
    dirInPlace.state.dirs.add(hostConfigPathOf(HOME));
    expect(
      (await browserHostStatus({ home: HOME, platform: "linux" }, installDepsOf(dirInPlace)))
        .registry,
    ).toBe("invalid");
    // A group/world-writable registry is refused by the POSIX mode gate — same "invalid".
    const writable = fakeFs({
      [hostConfigPathOf(HOME)]: '{"version":1,"workspaces":[]}',
    });
    expect(
      (await browserHostStatus({ home: HOME, platform: "linux" }, withMode(writable, 0o100666)))
        .registry,
    ).toBe("invalid");
  });

  it("should flag installed-but-broken when the launcher is gone or no longer a plain file", async () => {
    const gone = fakeFs({});
    gone.state.files.set(`${CHROME_DIR}/${MANIFEST_FILE}`, bytes(manifest(LAUNCHER)));
    const goneStatus = await browserHostStatus(
      { home: HOME, platform: "linux" },
      installDepsOf(gone),
    );
    expect(goneStatus.browsers.chrome).toEqual({ installed: true, launcherOk: false });

    const asDir = fakeFs({});
    asDir.state.files.set(`${CHROME_DIR}/${MANIFEST_FILE}`, bytes(manifest(LAUNCHER)));
    asDir.state.dirs.add(LAUNCHER);
    expect(
      (await browserHostStatus({ home: HOME, platform: "linux" }, installDepsOf(asDir))).browsers
        .chrome,
    ).toEqual({ installed: true, launcherOk: false });

    const asLink = fakeFs({ "/elsewhere/x.sh": "#!/bin/sh\n" });
    asLink.state.files.set(`${CHROME_DIR}/${MANIFEST_FILE}`, bytes(manifest(LAUNCHER)));
    asLink.state.links.set(LAUNCHER, "/elsewhere/x.sh");
    expect(
      (await browserHostStatus({ home: HOME, platform: "linux" }, installDepsOf(asLink))).browsers
        .chrome,
    ).toEqual({ installed: true, launcherOk: false });
  });

  it("should demand the POSIX exec bit when the fs reports a mode", async () => {
    const fake = fakeFs({});
    fake.state.files.set(`${CHROME_DIR}/${MANIFEST_FILE}`, bytes(manifest(LAUNCHER)));
    fake.state.files.set(LAUNCHER, bytes("#!/bin/sh\n"));
    const noExec = await browserHostStatus(
      { home: HOME, platform: "linux" },
      withMode(fake, 0o100600),
    );
    expect(noExec.browsers.chrome).toEqual({ installed: true, launcherOk: false });
    const exec = await browserHostStatus(
      { home: HOME, platform: "linux" },
      withMode(fake, 0o100700),
    );
    expect(exec.browsers.chrome).toEqual({ installed: true, launcherOk: true });
  });

  it("should fail closed on a manifest that cannot be parsed or is not an object", async () => {
    // `null` parses fine yet is not a record — dropping the null conjunct in
    // manifestInstalled/launcherOkOf would throw instead of answering false.
    for (const body of ["{corrupt", "[1,2]", '"just a string"', "null", "{}"]) {
      const fake = fakeFs({ [`${CHROME_DIR}/${MANIFEST_FILE}`]: body });
      fake.state.files.set(LAUNCHER, bytes("x"));
      const status = await browserHostStatus(
        { home: HOME, platform: "linux" },
        installDepsOf(fake),
      );
      expect(status.browsers.chrome.installed).toBe(false);
      expect(status.browsers.chrome.launcherOk).toBe(false);
    }
  });

  it("should judge workspaceRegistered by the stored real path, never the basename", async () => {
    const fake = fakeFs({});
    fake.state.dirs.add("/a/lib");
    fake.state.dirs.add("/b/lib");
    fake.state.dirs.add("/ws/second");
    fake.state.dirs.add("/other");
    fake.state.links.set("/alias", "/a/lib");
    await addWorkspace(HOME, "/a/lib", fake.port);
    await addWorkspace(HOME, "/ws/second", fake.port);
    const statusOf = (workspace?: string) =>
      browserHostStatus({ home: HOME, platform: "linux", workspace }, installDepsOf(fake));
    // The registered dir itself, and a symlinked alias that realpaths to it.
    expect((await statusOf("/a/lib")).workspaceRegistered).toBe(true);
    expect((await statusOf("/alias")).workspaceRegistered).toBe(true);
    // A hit on any entry counts, not every entry.
    expect((await statusOf("/ws/second")).workspaceRegistered).toBe(true);
    // A different folder with the same name is NOT the registered workspace.
    expect((await statusOf("/b/lib")).workspaceRegistered).toBe(false);
    expect((await statusOf("/other")).workspaceRegistered).toBe(false);
    // An unresolvable workspace and an absent argument both mean unregistered;
    // the registry verdict itself is unaffected by a workspace that won't resolve.
    const unresolvable = await statusOf("/missing");
    expect(unresolvable.workspaceRegistered).toBe(false);
    expect(unresolvable.registry).toBe("ok");
    expect((await statusOf()).workspaceRegistered).toBe(false);
  });

  it("should report workspaceRegistered false when the registry is missing or invalid", async () => {
    const missing = fakeFs({});
    missing.state.dirs.add("/ws/lib");
    const absent = await browserHostStatus(
      { home: HOME, platform: "linux", workspace: "/ws/lib" },
      installDepsOf(missing),
    );
    expect(absent.registry).toBe("missing");
    expect(absent.workspaceRegistered).toBe(false);
    const corrupt = fakeFs({ [hostConfigPathOf(HOME)]: "{corrupt" });
    corrupt.state.dirs.add("/ws/lib");
    const invalid = await browserHostStatus(
      { home: HOME, platform: "linux", workspace: "/ws/lib" },
      installDepsOf(corrupt),
    );
    expect(invalid.registry).toBe("invalid");
    expect(invalid.workspaceRegistered).toBe(false);
  });

  it("should keep launcherOk honest when path is missing/non-string or origins do not pin the extension", async () => {
    const noPath = fakeFs({
      [`${CHROME_DIR}/${MANIFEST_FILE}`]: JSON.stringify({
        name: "app.hreader.capture",
        type: "stdio",
        allowed_origins: [EXTENSION_ORIGIN],
      }),
    });
    expect(
      (await browserHostStatus({ home: HOME, platform: "linux" }, installDepsOf(noPath))).browsers
        .chrome,
    ).toEqual({ installed: true, launcherOk: false });

    const numericPath = fakeFs({
      [`${CHROME_DIR}/${MANIFEST_FILE}`]: manifest(42),
    });
    expect(
      (await browserHostStatus({ home: HOME, platform: "linux" }, installDepsOf(numericPath)))
        .browsers.chrome,
    ).toEqual({ installed: true, launcherOk: false });

    // A manifest that points at a live launcher but allows another origin is
    // not OUR install — yet launcherOk still describes the file it names.
    const foreign = fakeFs({});
    foreign.state.files.set(
      `${CHROME_DIR}/${MANIFEST_FILE}`,
      bytes(manifest(LAUNCHER, ["chrome-extension://evil/"])),
    );
    foreign.state.files.set(LAUNCHER, bytes("#!/bin/sh\n"));
    expect(
      (await browserHostStatus({ home: HOME, platform: "linux" }, installDepsOf(foreign))).browsers
        .chrome,
    ).toEqual({ installed: false, launcherOk: true });

    // Extra origins alongside ours do not disqualify the install — the pin is `some`, not `every`.
    const shared = fakeFs({});
    shared.state.files.set(
      `${CHROME_DIR}/${MANIFEST_FILE}`,
      bytes(manifest(LAUNCHER, [EXTENSION_ORIGIN, "chrome-extension://other/"])),
    );
    shared.state.files.set(LAUNCHER, bytes("#!/bin/sh\n"));
    expect(
      (await browserHostStatus({ home: HOME, platform: "linux" }, installDepsOf(shared))).browsers
        .chrome,
    ).toEqual({ installed: true, launcherOk: true });
  });
});

describe("browserHostStatus · win32 manifest lookup", () => {
  const WIN_MANIFEST = `${HOST_DIR}/${MANIFEST_FILE}`;
  const regOut = (path: string): string =>
    `\r\nHKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\\app.hreader.capture\r\n    (默认)    REG_SZ    ${path}\r\n\r\n`;

  it("should read the manifest path out of `reg query /ve` stdout, argv verbatim", async () => {
    const fake = fakeFs({});
    fake.state.files.set(WIN_MANIFEST, bytes(manifest(`${HOST_DIR}/hr-native-host.cmd`)));
    fake.state.files.set(`${HOST_DIR}/hr-native-host.cmd`, bytes("@echo off\r\n"));
    const queries: string[][] = [];
    const regQuery = (argv: readonly string[]): Promise<string> => {
      queries.push([...argv]);
      return Promise.resolve(
        argv[1]?.includes("Google") === true
          ? regOut(WIN_MANIFEST)
          : "ERROR: The system was unable to find the specified registry key or value.\r\n",
      );
    };
    const status = await browserHostStatus(
      { home: HOME, platform: "win32" },
      { fs: fake.port, regQuery },
    );
    expect(queries).toEqual([
      ["query", "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\app.hreader.capture", "/ve"],
      [
        "query",
        "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\app.hreader.capture",
        "/ve",
      ],
    ]);
    expect(status.browsers.chrome).toEqual({ installed: true, launcherOk: true });
    expect(status.browsers.edge).toEqual({ installed: false, launcherOk: false });
  });

  it("should fold a rejected reg query into not-installed", async () => {
    const fake = fakeFs({});
    const status = await browserHostStatus(
      { home: HOME, platform: "win32" },
      {
        fs: fake.port,
        regQuery: () => Promise.reject(new Error("reg.exe 退出码 1")),
      },
    );
    expect(status.browsers.chrome).toEqual({ installed: false, launcherOk: false });
    expect(status.browsers.edge).toEqual({ installed: false, launcherOk: false });
  });
});

describe("regQueryRunnerOf", () => {
  const fakeSpawnOf = (
    behavior: (emit: (event: "error" | "close" | "data", arg: unknown) => void) => void,
  ): { readonly spawn: (argv: readonly string[]) => SpawnedWithStdout } => ({
    spawn: () => {
      const listeners = new Map<string, (arg: unknown) => void>();
      const child = {
        stdout: {
          on: (event: string, listener: (arg: unknown) => void) => {
            listeners.set(`stdout:${event}`, listener);
          },
        },
        on: (event: string, listener: (arg: unknown) => void) => {
          listeners.set(event, listener);
          return undefined;
        },
      } as unknown as SpawnedWithStdout;
      queueMicrotask(() => {
        behavior((event, arg) =>
          (event === "data" ? listeners.get("stdout:data") : listeners.get(event))?.(arg),
        );
      });
      return child;
    },
  });

  it("should collect stdout chunks and resolve the text on exit 0", async () => {
    const { spawn } = fakeSpawnOf((emit) => {
      emit("data", bytes("REG_SZ    C:\\a"));
      emit("data", bytes("\\b.json\r\n"));
      emit("close", 0);
    });
    await expect(regQueryRunnerOf(spawn)(["query", "HKCU\\k", "/ve"])).resolves.toBe(
      "REG_SZ    C:\\a\\b.json\r\n",
    );
  });

  it("should resolve empty text when stdout is absent, and reject on non-zero/null exit and spawn error", async () => {
    const noStdout = {
      spawn: () => {
        const listeners = new Map<string, (arg: unknown) => void>();
        const child = {
          stdout: null,
          on: (event: string, listener: (arg: unknown) => void) => {
            listeners.set(event, listener);
            return undefined;
          },
        } as unknown as SpawnedWithStdout;
        queueMicrotask(() => {
          listeners.get("close")?.(0);
        });
        return child;
      },
    };
    await expect(regQueryRunnerOf(noStdout.spawn)(["query", "k"])).resolves.toBe("");

    const { spawn: nonZero } = fakeSpawnOf((emit) => {
      emit("close", 1);
    });
    await expect(regQueryRunnerOf(nonZero)(["query", "k"])).rejects.toThrow("reg.exe 退出码 1");
    const { spawn: nullCode } = fakeSpawnOf((emit) => {
      emit("close", null);
    });
    await expect(regQueryRunnerOf(nullCode)(["query", "k"])).rejects.toThrow("退出码 null");
    const { spawn: err } = fakeSpawnOf((emit) => {
      emit("error", new Error("ENOENT"));
    });
    await expect(regQueryRunnerOf(err)(["query", "k"])).rejects.toThrow("ENOENT");
  });
});

describe("installBrowserHostCommand · --status receipt", () => {
  const statusInput = (
    fake: ReturnType<typeof fakeFs>,
    over: Partial<InstallBrowserHostInput> = {},
  ): InstallBrowserHostInput => ({
    browser: "all",
    uninstall: false,
    status: true,
    addWorkspace: undefined,
    removeWorkspace: undefined,
    statusWorkspace: undefined,
    home: HOME,
    platform: "linux",
    execPath: "/usr/bin/node",
    cliEntry: "/opt/cli.mjs",
    json: true,
    warn: () => undefined,
    installDeps: installDepsOf(fake),
    ...over,
  });

  it("should emit the pinned JSON shape — browsers/workspaces/defaultWorkspaceId/registry/workspaceRegistered, no paths", async () => {
    const fake = fakeFs({});
    fake.state.dirs.add("/ws/lib");
    await addWorkspace(HOME, "/ws/lib", fake.port);
    await seedInstall(fake, ["chrome"]);
    const text = await installBrowserHostCommand(statusInput(fake, { statusWorkspace: "/ws/lib" }));
    const envelope = parseJsonLine(text) as Record<string, unknown>;
    const data = fieldOf(envelope, "data");
    expect(keysOf(data)).toEqual([
      "browsers",
      "workspaces",
      "defaultWorkspaceId",
      "registry",
      "workspaceRegistered",
    ]);
    expect(keysOf(fieldOf(data, "browsers"))).toEqual(["chrome", "edge"]);
    expect(fieldOf(fieldOf(data, "browsers"), "chrome")).toEqual({
      installed: true,
      launcherOk: true,
    });
    expect(fieldOf(fieldOf(data, "browsers"), "edge")).toEqual({
      installed: false,
      launcherOk: false,
    });
    expect(fieldOf(data, "workspaces")).toEqual([{ id: "lib", label: "lib" }]);
    expect(fieldOf(data, "defaultWorkspaceId")).toBe("lib");
    expect(fieldOf(data, "registry")).toBe("ok");
    expect(fieldOf(data, "workspaceRegistered")).toBe(true);
    assertNoHostPaths(text, [HOME]);
  });

  it("should render the three human lines: per-browser state plus the registry summary", async () => {
    const fake = fakeFs({});
    fake.state.dirs.add("/ws/lib");
    await addWorkspace(HOME, "/ws/lib", fake.port);
    await seedInstall(fake, ["chrome", "edge"]);
    const text = await installBrowserHostCommand(statusInput(fake, { json: false }));
    expect(text).toBe(
      "Chrome：已安装\nEdge：已安装\n宿主配置：正常（已登记 1 个工作区，默认 lib）\n",
    );
    assertNoHostPaths(text, [HOME]);
  });

  it("should render 需要修复 / 未配置 / 不可用 where the probe found them", async () => {
    const empty = fakeFs({});
    const missing = await installBrowserHostCommand(statusInput(empty, { json: false }));
    expect(missing).toBe("Chrome：未安装\nEdge：未安装\n宿主配置：未配置\n");

    const half = fakeFs({ [hostConfigPathOf(HOME)]: "{corrupt" });
    half.state.files.set(`${EDGE_DIR}/${MANIFEST_FILE}`, bytes(manifest(LAUNCHER)));
    const text = await installBrowserHostCommand(statusInput(half, { json: false }));
    expect(text).toBe("Chrome：未安装\nEdge：需要修复\n宿主配置：不可用\n");

    const bare = fakeFs({
      [hostConfigPathOf(HOME)]: '{"version":1,"workspaces":[]}',
    });
    const okEmpty = await installBrowserHostCommand(statusInput(bare, { json: false }));
    expect(okEmpty).toContain("宿主配置：正常（已登记 0 个工作区）");
  });
});

describe("run · install-browser-host --status dispatch", () => {
  const ioOf = (
    home: string,
    cwd: string,
  ): { readonly io: CliIo; readonly out: string[]; readonly err: string[] } => {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: {
        cwd,
        stdout: (text) => out.push(text),
        stderr: (text) => err.push(text),
        readStdin: () => Promise.resolve(new Uint8Array()),
        home,
        platform: "linux",
        execPath: process.execPath,
        cliEntry: "/x/dist/cli.mjs",
        debug: false,
        launchParentPid: process.ppid,
      },
    };
  };

  it("should report the install over a real temp home and stay path-free", async () => {
    await withTempDir(async (home) => {
      const install = ioOf(home, home);
      expect(await run(["install-browser-host", "--workspace", home, "--json"], install.io)).toBe(
        0,
      );
      const { io, out } = ioOf(home, home);
      expect(await run(["install-browser-host", "--status", "--json"], io)).toBe(0);
      const data = fieldOf(parseJsonLine(out.join("")), "data");
      expect(fieldOf(fieldOf(data, "browsers"), "chrome")).toEqual({
        installed: true,
        launcherOk: true,
      });
      expect(fieldOf(data, "registry")).toBe("ok");
      expect(listOf(fieldOf(data, "workspaces")).length).toBe(1);
      // The status ran with cwd = the registered workspace.
      expect(fieldOf(data, "workspaceRegistered")).toBe(true);
      assertNoHostPaths(out.join(""), [home]);
    });
  });

  it("should compare the invocation cwd against the stored real path, not the basename", async () => {
    await withTempDir(async (root) => {
      const home = join(root, "home");
      const registered = join(root, "a", "lib");
      const sameNamed = join(root, "b", "lib");
      await mkdirAt(registered);
      await mkdirAt(sameNamed);
      await mkdirAt(home);
      const install = ioOf(home, registered);
      expect(
        await run(["install-browser-host", "--workspace", registered, "--json"], install.io),
      ).toBe(0);
      // Same basename, different real dir: not the registered workspace.
      const other = ioOf(home, sameNamed);
      expect(await run(["install-browser-host", "--status", "--json"], other.io)).toBe(0);
      expect(
        fieldOf(fieldOf(parseJsonLine(other.out.join("")), "data"), "workspaceRegistered"),
      ).toBe(false);
      // The registered dir itself reports true.
      const mine = ioOf(home, registered);
      expect(await run(["install-browser-host", "--status", "--json"], mine.io)).toBe(0);
      const data = fieldOf(parseJsonLine(mine.out.join("")), "data");
      expect(fieldOf(data, "workspaceRegistered")).toBe(true);
    });
  });

  it("should exit 2 on a forbidden --status combination", async () => {
    await withTempDir(async (home) => {
      const { io, err } = ioOf(home, home);
      expect(await run(["install-browser-host", "--status", "--uninstall"], io)).toBe(2);
      expect(err.join("")).toContain("--status 不能与");
    });
  });
});
