// This layer covers `hr install-browser-host`'s filesystem work: manifest JSON
// (exact bytes), launcher scripts (quoting under hostile paths — plus one REAL
// exec of the generated .sh against a stub node), per-browser/per-platform
// locations, registry argv on win32, and --uninstall removing exactly what was
// installed. Everything is anchored at a fake/temp home.

import { execFileSync } from "node:child_process";
import { chmod as realChmod } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import {
  codeOfAsync,
  fakeFs,
  mkdirAt,
  mkdtempAt,
  rmAt,
  writeTextAt,
  type FakeFs,
} from "../../core/tests/io/harness.ts";
import { EXTENSION_ORIGIN } from "../src/native-host/extension-id";
import {
  browsersOf,
  installBrowserHost,
  MANIFEST_FILE,
  uninstallBrowserHost,
  type InstallDeps,
  type InstallInput,
} from "../src/native-host/install";
import { nodeInstallDeps, regRunnerOf, type Spawned } from "../src/native-host/node-io";

const HOME = "/home/test";

const depsOf = (
  fake: FakeFs,
  over: Partial<InstallDeps> = {},
): {
  readonly deps: InstallDeps;
  readonly chmods: string[];
  readonly regs: string[][];
  readonly queries: string[][];
} => {
  const chmods: string[] = [];
  const regs: string[][] = [];
  const queries: string[][] = [];
  return {
    deps: {
      fs: fake.port,
      chmod: (path, mode) => {
        chmods.push(`${path}:${mode.toString(8)}`);
        return Promise.resolve();
      },
      regAdd: (argv) => {
        regs.push(["add", ...argv]);
        return Promise.resolve();
      },
      regDelete: (argv) => {
        regs.push(["delete", ...argv]);
        return Promise.resolve();
      },
      regQuery: (argv) => {
        queries.push([...argv]);
        return Promise.resolve("");
      },
      ...over,
    },
    chmods,
    regs,
    queries,
  };
};

const inputOf = (over: Partial<InstallInput> = {}): InstallInput => ({
  home: HOME,
  platform: "linux",
  execPath: "/usr/bin/node",
  cliEntry: "/opt/hreader/dist/cli.mjs",
  browsers: ["chrome"],
  ...over,
});

const manifestAt = (fake: FakeFs, dir: string): Record<string, unknown> =>
  JSON.parse(fake.textAt(`${dir}/${MANIFEST_FILE}`)) as Record<string, unknown>;

const CHROME_LINUX = `${HOME}/.config/google-chrome/NativeMessagingHosts`;
const EDGE_LINUX = `${HOME}/.config/microsoft-edge/NativeMessagingHosts`;
const CHROME_MAC = `${HOME}/Library/Application Support/Google/Chrome/NativeMessagingHosts`;
const EDGE_MAC = `${HOME}/Library/Application Support/Microsoft Edge/NativeMessagingHosts`;
const HOST_DIR = `${HOME}/.hreader/native-host`;

describe("installBrowserHost · manifests and launcher", () => {
  it("should write the exact manifest JSON for chrome on linux", async () => {
    const fake = fakeFs({});
    const { deps } = depsOf(fake);
    const result = await installBrowserHost(inputOf(), deps);
    const manifest = manifestAt(fake, CHROME_LINUX);
    expect(manifest).toEqual({
      name: "app.hreader.capture",
      description: "hReader capture host",
      path: result.launcher,
      type: "stdio",
      allowed_origins: [EXTENSION_ORIGIN],
    });
    expect(fake.textAt(`${CHROME_LINUX}/${MANIFEST_FILE}`).endsWith("}\n")).toBe(true);
    expect(result.files).toEqual([
      `${HOST_DIR}/hr-native-host.sh`,
      `${CHROME_LINUX}/${MANIFEST_FILE}`,
    ]);
  });

  it("should land manifests under the macOS and Edge dirs", async () => {
    const fake = fakeFs({});
    const { deps } = depsOf(fake);
    await installBrowserHost(inputOf({ platform: "darwin", browsers: ["chrome", "edge"] }), deps);
    expect(fake.state.files.has(`${CHROME_MAC}/${MANIFEST_FILE}`)).toBe(true);
    expect(fake.state.files.has(`${EDGE_MAC}/${MANIFEST_FILE}`)).toBe(true);
    await installBrowserHost(inputOf({ browsers: ["edge"] }), deps);
    expect(fake.state.files.has(`${EDGE_LINUX}/${MANIFEST_FILE}`)).toBe(true);
  });

  it("should chmod the POSIX launcher 0755 and write a sh exec line", async () => {
    const fake = fakeFs({});
    const { deps, chmods } = depsOf(fake);
    const result = await installBrowserHost(inputOf(), deps);
    expect(chmods).toEqual([`${result.launcher}:755`]);
    const script = fake.textAt(result.launcher);
    expect(script).toContain("#!/bin/sh");
    expect(script).toContain(`exec '/usr/bin/node' '/opt/hreader/dist/cli.mjs' native-host "$@"`);
  });

  it("should add the strip-types flag only for a .ts entry", async () => {
    const fake = fakeFs({});
    const { deps } = depsOf(fake);
    const ts = await installBrowserHost(inputOf({ cliEntry: "/repo/src/main.ts" }), deps);
    expect(fake.textAt(ts.launcher)).toContain(
      `exec '/usr/bin/node' '--experimental-strip-types' '/repo/src/main.ts' native-host "$@"`,
    );
    const mjs = await installBrowserHost(inputOf({ cliEntry: "/x/dist/cli.mjs" }), deps);
    expect(fake.textAt(mjs.launcher)).not.toContain("strip-types");
  });

  it("should single-quote paths with spaces, dollars and embedded quotes", async () => {
    const fake = fakeFs({});
    const { deps } = depsOf(fake);
    const evil = `/opt/hr ead$er's/cli.mjs`;
    const result = await installBrowserHost(inputOf({ execPath: evil, cliEntry: evil }), deps);
    const script = fake.textAt(result.launcher);
    expect(script).toContain(`'/opt/hr ead$er'"'"'s/cli.mjs'`);
  });

  it("should write a .cmd launcher, park the manifest under the host dir, and set registry keys on win32", async () => {
    const fake = fakeFs({});
    const { deps, chmods, regs } = depsOf(fake);
    const result = await installBrowserHost(
      inputOf({ platform: "win32", browsers: ["chrome", "edge"] }),
      deps,
    );
    expect(result.launcher.endsWith("hr-native-host.cmd")).toBe(true);
    expect(chmods).toEqual([]);
    const cmd = fake.textAt(result.launcher);
    expect(cmd).toContain('"/usr/bin/node"');
    expect(cmd).toContain("native-host %*");
    const manifest = manifestAt(fake, HOST_DIR);
    expect(manifest["path"]).toBe(result.launcher);
    expect(regs).toEqual([
      [
        "add",
        "add",
        `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\app.hreader.capture`,
        "/ve",
        "/t",
        "REG_SZ",
        "/d",
        `${HOST_DIR}/${MANIFEST_FILE}`,
        "/f",
      ],
      [
        "add",
        "add",
        `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\app.hreader.capture`,
        "/ve",
        "/t",
        "REG_SZ",
        "/d",
        `${HOST_DIR}/${MANIFEST_FILE}`,
        "/f",
      ],
    ]);
    expect(result.registryKeys.length).toBe(2);
  });

  it("should double % inside the .cmd launcher", async () => {
    const fake = fakeFs({});
    const { deps } = depsOf(fake);
    const result = await installBrowserHost(
      inputOf({ platform: "win32", execPath: "C:\\weird%dir%\\node.exe" }),
      deps,
    );
    expect(fake.textAt(result.launcher)).toContain(`"C:\\weird%%dir%%\\node.exe"`);
  });
});

describe("uninstallBrowserHost", () => {
  it("should remove exactly the installed files and be idempotent", async () => {
    const fake = fakeFs({});
    const { deps } = depsOf(fake);
    await installBrowserHost(inputOf({ browsers: ["chrome", "edge"] }), deps);
    const foreign = `${HOST_DIR}/keep.me`;
    fake.state.files.set(foreign, new TextEncoder().encode("x"));

    const result = await uninstallBrowserHost(
      { home: HOME, platform: "linux", browsers: ["chrome", "edge"] },
      deps,
    );
    expect(result.files).toEqual([
      `${HOST_DIR}/hr-native-host.sh`,
      `${HOST_DIR}/hr-native-host.cmd`,
      `${CHROME_LINUX}/${MANIFEST_FILE}`,
      `${EDGE_LINUX}/${MANIFEST_FILE}`,
    ]);
    for (const file of result.files) expect(fake.state.files.has(file)).toBe(false);
    expect(fake.state.files.has(foreign)).toBe(true);
    expect(fake.state.dirs.has(HOST_DIR)).toBe(true);

    // Second pass on a totally empty home: still quiet, same file list shape.
    const empty = fakeFs({});
    const { deps: emptyDeps } = depsOf(empty);
    const again = await uninstallBrowserHost(
      { home: HOME, platform: "linux", browsers: ["chrome"] },
      emptyDeps,
    );
    expect(again.files.length).toBe(3);
    expect(again.registryKeys).toEqual([]);
  });

  it("should rmdir the host dir when the uninstall leaves it empty", async () => {
    const fake = fakeFs({});
    const { deps } = depsOf(fake);
    await installBrowserHost(inputOf(), deps);
    await uninstallBrowserHost({ home: HOME, platform: "linux", browsers: ["chrome"] }, deps);
    expect(fake.state.dirs.has(HOST_DIR)).toBe(false);
  });

  it("should swallow an rmdir refusal on the host dir", async () => {
    const fake = fakeFs({});
    fake.fail("rmdir", new Error("EPERM"));
    const { deps } = depsOf(fake);
    const result = await uninstallBrowserHost(
      { home: HOME, platform: "linux", browsers: ["chrome"] },
      deps,
    );
    expect(result.launcher).toBe(`${HOST_DIR}/hr-native-host.sh`);
  });

  it("should delete the registry keys on win32", async () => {
    const fake = fakeFs({});
    const { deps, regs } = depsOf(fake);
    const result = await uninstallBrowserHost(
      { home: HOME, platform: "win32", browsers: ["chrome", "edge"] },
      deps,
    );
    expect(regs).toEqual([
      [
        "delete",
        "delete",
        `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\app.hreader.capture`,
        "/f",
      ],
      [
        "delete",
        "delete",
        `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\app.hreader.capture`,
        "/f",
      ],
    ]);
    expect(result.registryKeys.length).toBe(2);
    expect(result.launcher.endsWith("hr-native-host.cmd")).toBe(true);
  });
});

describe("browsersOf", () => {
  it("should map the flag and refuse garbage", async () => {
    expect(browsersOf("chrome")).toEqual(["chrome"]);
    expect(browsersOf("edge")).toEqual(["edge"]);
    expect(browsersOf("all")).toEqual(["chrome", "edge"]);
    expect(await codeOfAsync(() => Promise.resolve(browsersOf("firefox")))).toBe("invalid_input");
  });
});

describe("regRunnerOf", () => {
  const fakeSpawnOf = (
    behavior: (emit: (event: "error" | "close", arg: unknown) => void) => void,
  ): { readonly spawn: (argv: readonly string[]) => Spawned; readonly argvs: string[][] } => {
    const argvs: string[][] = [];
    return {
      argvs,
      spawn: (argv) => {
        argvs.push([...argv]);
        const listeners = new Map<string, (arg: unknown) => void>();
        const child = {
          on: (event: string, listener: (arg: unknown) => void) => {
            listeners.set(event, listener);
            return undefined;
          },
        } as unknown as Spawned;
        queueMicrotask(() => {
          behavior((event, arg) => listeners.get(event)?.(arg));
        });
        return child;
      },
    };
  };

  it("should resolve on exit code 0 with the argv verbatim", async () => {
    const { spawn, argvs } = fakeSpawnOf((emit) => {
      emit("close", 0);
    });
    const runner = regRunnerOf(spawn);
    await runner(["add", "HKCU\\k", "/ve", "/f"]);
    expect(argvs).toEqual([["add", "HKCU\\k", "/ve", "/f"]]);
  });

  it("should reject on a non-zero exit and on a spawn error", async () => {
    const { spawn } = fakeSpawnOf((emit) => {
      emit("close", 1);
    });
    await expect(regRunnerOf(spawn)(["delete", "k"])).rejects.toThrow("reg.exe 退出码 1");

    const { spawn: spawnErr } = fakeSpawnOf((emit) => {
      emit("error", new Error("ENOENT"));
    });
    await expect(regRunnerOf(spawnErr)(["delete", "k"])).rejects.toThrow("ENOENT");
  });

  it("should reject on a null exit code", async () => {
    const { spawn } = fakeSpawnOf((emit) => {
      emit("close", null);
    });
    await expect(regRunnerOf(spawn)(["add", "k"])).rejects.toThrow("退出码 null");
  });
});

describe("nodeInstallDeps", () => {
  it("should wire real seams (chmod works; reg.exe spawn is argv-only and fails cleanly off-Windows)", async () => {
    const deps = nodeInstallDeps();
    const dir = await mkdtempAt("hr-install-node-io-");
    try {
      const file = `${dir}/f.txt`;
      await writeTextAt(file, "x");
      await deps.chmod(file, 0o640);
      if (process.platform !== "win32") {
        await expect(deps.regAdd(["add", "HKCU\\k", "/f"])).rejects.toThrow();
        await expect(deps.regQuery(["query", "HKCU\\k", "/ve"])).rejects.toThrow();
      }
    } finally {
      await rmAt(dir);
    }
  });
});

describe("generated .sh launcher · real exec", () => {
  it("should exec the stub node with the hostile cliEntry path intact", async () => {
    const dir = await mkdtempAt("hr install $pace's-");
    try {
      // A stub "node" that prints every argv it receives, one per line.
      const stubNode = `${dir}/stub node.sh`;
      await writeTextAt(stubNode, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
      await realChmod(stubNode, 0o755);
      // The cliEntry path carries spaces, a quote and a $ — the launcher must quote it through.
      const cliEntry = `${dir}/we ird$'s/main.ts`;
      await mkdirAt(`${dir}/we ird$'s`);
      await writeTextAt(cliEntry, "// exists so the path is real\n");

      const fake = fakeFs({});
      const { deps } = depsOf(fake);
      const result = await installBrowserHost(
        {
          home: HOME,
          platform: "linux",
          execPath: stubNode,
          cliEntry,
          browsers: ["chrome"],
        },
        deps,
      );
      // Materialize the launcher script onto the real fs where the fake put it.
      const realLauncher = `${dir}/launch it.sh`;
      await writeTextAt(realLauncher, fake.textAt(result.launcher));
      await realChmod(realLauncher, 0o755);

      const out = execFileSync("/bin/sh", [realLauncher], { encoding: "utf8" })
        .split("\n")
        .filter((line) => line !== "");
      expect(out).toEqual(["--experimental-strip-types", cliEntry, "native-host"]);
    } finally {
      await rmAt(dir);
    }
  });
});
