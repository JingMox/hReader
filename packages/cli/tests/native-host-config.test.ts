// This layer covers the host registry `~/.hreader/browser-host.json`: load
// (fail-closed on missing/corrupt/prototype-keyed/symlinked), the workspace
// add/remove paths (realpath'd upsert, id suffixing, default hand-off,
// allowedOrigins preservation) — all over the fake fs, never the real home.

import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { nodePatchDeps, type FileSystem } from "@hreader/core";

import { fakeFs, systemError, type FakeFs } from "../../core/tests/io/harness.ts";
import {
  addWorkspace,
  allowedOriginsOf,
  hostConfigPathOf,
  loadHostConfig,
  removeWorkspace,
  workspaceFor,
  workspaceRootError,
  type HostConfig,
  type HostWorkspace,
} from "../src/native-host/config";
import { EXTENSION_ORIGIN } from "../src/native-host/extension-id";
import { fieldOf, withTempDir } from "./harness";

const HOME = "/home/test";
const CONFIG_PATH = hostConfigPathOf(HOME);

const seedConfig = (config: HostConfig | Record<string, unknown>): Record<string, string> => ({
  [CONFIG_PATH]: JSON.stringify(config),
});

const validConfig = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  workspaces: [{ id: "lib", path: "/ws/lib", realPath: "/ws/lib", label: "lib" }],
  defaultWorkspaceId: "lib",
  ...over,
});

const codeOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error: unknown) {
    return String(fieldOf(error, "code"));
  }
  return "<none>";
};

const rigOf = (seed: Record<string, string> = {}): FakeFs => {
  const fake = fakeFs(seed);
  fake.state.dirs.add("/home");
  fake.state.dirs.add(HOME);
  return fake;
};

describe("loadHostConfig · fail closed", () => {
  it("should read a well-formed config", async () => {
    const fake = rigOf(seedConfig(validConfig()));
    const config = await loadHostConfig(HOME, fake.port);
    expect(config.workspaces[0]?.id).toBe("lib");
    expect(config.defaultWorkspaceId).toBe("lib");
  });

  it("should refuse a missing config", async () => {
    const fake = rigOf();
    expect(await codeOf(() => loadHostConfig(HOME, fake.port))).toBe("not_configured");
  });

  it("should refuse a symlinked config without following it", async () => {
    const fake = rigOf();
    fake.state.links.set(CONFIG_PATH, "/elsewhere/browser-host.json");
    expect(await codeOf(() => loadHostConfig(HOME, fake.port))).toBe("not_configured");
  });

  it("should refuse a config path that is a directory", async () => {
    const fake = rigOf();
    fake.state.dirs.add(CONFIG_PATH);
    expect(await codeOf(() => loadHostConfig(HOME, fake.port))).toBe("not_configured");
  });

  it("should refuse non-UTF8 bytes", async () => {
    const fake = rigOf();
    fake.state.files.set(CONFIG_PATH, new Uint8Array([0xff, 0xfe]));
    expect(await codeOf(() => loadHostConfig(HOME, fake.port))).toBe("not_configured");
  });

  it("should refuse an unreadable config file", async () => {
    const fake = rigOf(seedConfig(validConfig()));
    fake.fail("readFile", new Error("denied"));
    expect(await codeOf(() => loadHostConfig(HOME, fake.port))).toBe("not_configured");
  });

  it("should refuse invalid JSON", async () => {
    const fake = rigOf({ [CONFIG_PATH]: "not json {" });
    expect(await codeOf(() => loadHostConfig(HOME, fake.port))).toBe("not_configured");
  });

  it("should refuse __proto__ keys at any depth", async () => {
    for (const payload of [
      '{"__proto__":{}}',
      '{"version":1,"workspaces":[],"a":{"__proto__":1}}',
      '{"version":1,"workspaces":[],"a":[{"constructor":1}]}',
    ]) {
      const fake = rigOf({ [CONFIG_PATH]: payload });
      expect(await codeOf(() => loadHostConfig(HOME, fake.port))).toBe("not_configured");
    }
  });

  it("should refuse malformed shapes", async () => {
    const bad: readonly string[] = [
      '"text"',
      "[]",
      "null",
      "{}",
      '{"version":2,"workspaces":[]}',
      '{"version":1,"workspaces":"x"}',
      '{"version":1,"workspaces":[7]}',
      '{"version":1,"workspaces":[[]]}',
      '{"version":1,"workspaces":[{}]}',
      '{"version":1,"workspaces":[{"id":"","path":"/a","label":"x"}]}',
      '{"version":1,"workspaces":[{"id":"a","path":"rel/x","label":"x"}]}',
      '{"version":1,"workspaces":[{"id":"a","path":"/a","label":""}]}',
      '{"version":1,"workspaces":[{"id":"a","path":"/a","label":"x"}]}',
      '{"version":1,"workspaces":[{"id":"a","path":"/a","realPath":"","label":"x"}]}',
      '{"version":1,"workspaces":[{"id":"a","path":"/a","realPath":"rel/x","label":"x"}]}',
      '{"version":1,"workspaces":[{"id":"a","path":"/a","realPath":7,"label":"x"}]}',
      '{"version":1,"workspaces":[],"defaultWorkspaceId":3}',
      '{"version":1,"workspaces":[],"defaultWorkspaceId":"ghost"}',
      '{"version":1,"workspaces":[],"allowedOrigins":"x"}',
      '{"version":1,"workspaces":[],"allowedOrigins":["x",3]}',
      '{"version":1,"workspaces":[],"allowedOrigins":[""]}',
    ];
    for (const payload of bad) {
      const fake = rigOf({ [CONFIG_PATH]: payload });
      expect(await codeOf(() => loadHostConfig(HOME, fake.port))).toBe("not_configured");
    }
  });

  it("should accept a config with dev allowedOrigins", async () => {
    const fake = rigOf(seedConfig(validConfig({ allowedOrigins: ["chrome-extension://dev/"] })));
    const config = await loadHostConfig(HOME, fake.port);
    expect(config.allowedOrigins).toEqual(["chrome-extension://dev/"]);
  });
});

describe("allowedOriginsOf / workspaceFor", () => {
  const config: HostConfig = {
    version: 1,
    workspaces: [
      { id: "a", path: "/p/a", realPath: "/p/a", label: "A" },
      { id: "b", path: "/p/b", realPath: "/p/b", label: "B" },
    ],
    defaultWorkspaceId: "b",
  };

  it("should always include the built-in origin, with dev extras after", () => {
    expect(allowedOriginsOf(config)).toEqual([EXTENSION_ORIGIN]);
    expect(allowedOriginsOf({ ...config, allowedOrigins: [] })).toEqual([EXTENSION_ORIGIN]);
    expect(allowedOriginsOf({ ...config, allowedOrigins: ["o1"] })).toEqual([
      "o1",
      EXTENSION_ORIGIN,
    ]);
  });

  it("should pick the default for undefined/'' and match id or path", () => {
    expect(workspaceFor(config, undefined)?.id).toBe("b");
    expect(workspaceFor(config, "")?.id).toBe("b");
    expect(workspaceFor(config, "a")?.id).toBe("a");
    expect(workspaceFor(config, "/p/b")?.id).toBe("b");
    expect(workspaceFor(config, "ghost")).toBeUndefined();
    expect(
      workspaceFor({ version: config.version, workspaces: config.workspaces }, undefined),
    ).toBeUndefined();
  });
});

describe("addWorkspace", () => {
  it("should create a fresh config with the workspace as default", async () => {
    const fake = rigOf();
    fake.state.dirs.add("/lib");
    const { entry, added } = await addWorkspace(HOME, "/lib", fake.port);
    expect(added).toBe(true);
    expect(entry).toEqual({ id: "lib", path: "/lib", realPath: "/lib", label: "lib" });
    const config = await loadHostConfig(HOME, fake.port);
    expect(config.defaultWorkspaceId).toBe("lib");
  });

  it("should realpath-check the dir and refuse a missing one", async () => {
    const fake = rigOf();
    expect(await codeOf(() => addWorkspace(HOME, "/ghost", fake.port))).toBe("not_a_file");
  });

  it("should store the canonical path (realpath'd)", async () => {
    const fake = rigOf();
    fake.state.dirs.add("/real/lib");
    fake.state.links.set("/alias", "/real/lib");
    const { entry } = await addWorkspace(HOME, "/alias", fake.port);
    expect(entry.path).toBe("/real/lib");
  });

  it("should refresh in place when the same path is re-added", async () => {
    const fake = rigOf();
    fake.state.dirs.add("/lib");
    const first = await addWorkspace(HOME, "/lib", fake.port);
    const second = await addWorkspace(HOME, "/lib", fake.port);
    expect(second.added).toBe(false);
    expect(second.entry.id).toBe(first.entry.id);
    const config = await loadHostConfig(HOME, fake.port);
    expect(config.workspaces.length).toBe(1);
  });

  it("should suffix the id only when a different path owns the slug", async () => {
    const fake = rigOf();
    fake.state.dirs.add("/a/lib");
    fake.state.dirs.add("/b/lib");
    fake.state.dirs.add("/c/lib");
    const first = await addWorkspace(HOME, "/a/lib", fake.port);
    const second = await addWorkspace(HOME, "/b/lib", fake.port);
    expect(first.entry.id).toBe("lib");
    expect(second.entry.id).toBe("lib-2");
    const third = await addWorkspace(HOME, "/c/lib", fake.port);
    expect(third.entry.id).toBe("lib-3");
  });

  it("should fall back to 'ws' when the dir has no basename segments", async () => {
    const fake = rigOf();
    fake.state.dirs.add("/");
    const { entry } = await addWorkspace(HOME, "/", fake.port);
    expect(entry.id).toBe("ws");
  });

  it("should keep a still-valid defaultWorkspaceId and repair a stale one", async () => {
    const fake = rigOf(
      seedConfig({
        version: 1,
        workspaces: [{ id: "old", path: "/p/old", realPath: "/p/old", label: "old" }],
        defaultWorkspaceId: "old",
      }),
    );
    fake.state.dirs.add("/new");
    await addWorkspace(HOME, "/new", fake.port);
    expect((await loadHostConfig(HOME, fake.port)).defaultWorkspaceId).toBe("old");

    const fakeStale = rigOf(
      seedConfig({
        version: 1,
        workspaces: [{ id: "old", path: "/p/old", realPath: "/p/old", label: "old" }],
        defaultWorkspaceId: "ghost",
      }),
    );
    fakeStale.state.dirs.add("/new");
    const { entry } = await addWorkspace(HOME, "/new", fakeStale.port);
    expect((await loadHostConfig(HOME, fakeStale.port)).defaultWorkspaceId).toBe(entry.id);
  });

  it("should repair a corrupt config into a fresh one", async () => {
    const fake = rigOf({ [CONFIG_PATH]: "corrupt {" });
    fake.state.dirs.add("/lib");
    const { added } = await addWorkspace(HOME, "/lib", fake.port);
    expect(added).toBe(true);
    expect((await loadHostConfig(HOME, fake.port)).workspaces.length).toBe(1);
  });

  it("should preserve dev allowedOrigins across add/remove", async () => {
    const fake = rigOf(
      seedConfig({
        version: 1,
        workspaces: [],
        allowedOrigins: ["chrome-extension://dev/"],
      }),
    );
    fake.state.dirs.add("/lib");
    await addWorkspace(HOME, "/lib", fake.port);
    expect((await loadHostConfig(HOME, fake.port)).allowedOrigins).toEqual([
      "chrome-extension://dev/",
    ]);
    await removeWorkspace(HOME, "lib", fake.port);
    expect((await loadHostConfig(HOME, fake.port)).allowedOrigins).toEqual([
      "chrome-extension://dev/",
    ]);
  });
});

describe("removeWorkspace", () => {
  const two: Record<string, unknown> = {
    version: 1,
    workspaces: [
      { id: "a", path: "/p/a", realPath: "/p/a", label: "A" },
      { id: "b", path: "/p/b", realPath: "/p/b", label: "B" },
    ],
    defaultWorkspaceId: "a",
  };

  it("should refuse when no config exists", async () => {
    const fake = rigOf();
    expect(await codeOf(() => removeWorkspace(HOME, "a", fake.port))).toBe("not_configured");
  });

  it("should refuse an unknown id", async () => {
    const fake = rigOf(seedConfig(two));
    expect(await codeOf(() => removeWorkspace(HOME, "ghost", fake.port))).toBe("not_found");
  });

  it("should hand the default to the next entry when the default is removed", async () => {
    const fake = rigOf(seedConfig(two));
    const removed = await removeWorkspace(HOME, "a", fake.port);
    expect(removed.id).toBe("a");
    const config = await loadHostConfig(HOME, fake.port);
    expect(config.workspaces.map((w) => w.id)).toEqual(["b"]);
    expect(config.defaultWorkspaceId).toBe("b");
  });

  it("should drop the default key when the last workspace goes", async () => {
    const fake = rigOf(
      seedConfig({
        version: 1,
        workspaces: [{ id: "a", path: "/p/a", realPath: "/p/a", label: "A" }],
        defaultWorkspaceId: "a",
      }),
    );
    await removeWorkspace(HOME, "a", fake.port);
    const config = await loadHostConfig(HOME, fake.port);
    expect(config.defaultWorkspaceId).toBeUndefined();
  });

  it("should keep the default when a non-default entry is removed", async () => {
    const fake = rigOf(seedConfig(two));
    await removeWorkspace(HOME, "b", fake.port);
    const config = await loadHostConfig(HOME, fake.port);
    expect(config.defaultWorkspaceId).toBe("a");
  });

  it("should keep a missing defaultWorkspaceId missing", async () => {
    const fake = rigOf(
      seedConfig({
        version: 1,
        workspaces: [
          { id: "a", path: "/p/a", realPath: "/p/a", label: "A" },
          { id: "b", path: "/p/b", realPath: "/p/b", label: "B" },
        ],
      }),
    );
    await removeWorkspace(HOME, "b", fake.port);
    const config = await loadHostConfig(HOME, fake.port);
    expect(config.defaultWorkspaceId).toBeUndefined();
    expect(config.workspaces.map((w) => w.id)).toEqual(["a"]);
  });
});

describe("loadHostConfig · file permissions", () => {
  // Inject the mode/uid fields the fake fs doesn't model.
  const statPort = (fake: FakeFs, over: { mode?: number; uid?: number }): FileSystem => ({
    ...fake.port,
    lstat: async (path: string) => ({ ...(await fake.port.lstat(path)), ...over }),
  });

  it.each([0o666, 0o664, 0o620])(
    "should refuse a group/world-writable config (%o) on POSIX",
    async (mode) => {
      const fake = rigOf(seedConfig(validConfig()));
      expect(
        await codeOf(() =>
          loadHostConfig(HOME, statPort(fake, { mode }), { platform: "darwin", uid: 1 }),
        ),
      ).toBe("not_configured");
    },
  );

  it("should accept a 0600 config", async () => {
    const fake = rigOf(seedConfig(validConfig()));
    const config = await loadHostConfig(HOME, statPort(fake, { mode: 0o600 }), {
      platform: "darwin",
    });
    expect(config.workspaces.length).toBe(1);
  });

  it("should skip the mode check on win32", async () => {
    const fake = rigOf(seedConfig(validConfig()));
    const config = await loadHostConfig(HOME, statPort(fake, { mode: 0o666 }), {
      platform: "win32",
    });
    expect(config.workspaces.length).toBe(1);
  });

  it("should refuse a config owned by another uid and accept the owner's", async () => {
    const fake = rigOf(seedConfig(validConfig()));
    expect(await codeOf(() => loadHostConfig(HOME, statPort(fake, { uid: 999 }), { uid: 1 }))).toBe(
      "not_configured",
    );
    const config = await loadHostConfig(HOME, statPort(fake, { uid: 1 }), { uid: 1 });
    expect(config.workspaces.length).toBe(1);
  });
});

describe("workspaceRootError", () => {
  const ws: HostWorkspace = { id: "lib", path: "/w", realPath: "/w", label: "l" };

  it("should pass a real, unswapped directory", async () => {
    const fake = rigOf();
    fake.state.dirs.add("/w");
    expect(await workspaceRootError(ws, fake.port)).toBeUndefined();
  });

  it("should refuse a root that vanished, became a symlink or became a file", async () => {
    const missing = rigOf();
    expect(String(fieldOf(await workspaceRootError(ws, missing.port), "code"))).toBe(
      "not_configured",
    );

    const linked = rigOf();
    linked.state.dirs.add("/out");
    linked.state.links.set("/w", "/out");
    expect(String(fieldOf(await workspaceRootError(ws, linked.port), "code"))).toBe(
      "not_configured",
    );

    const asFile = rigOf();
    asFile.state.files.set("/w", new Uint8Array([120]));
    expect(String(fieldOf(await workspaceRootError(ws, asFile.port), "code"))).toBe(
      "not_configured",
    );
  });

  it("should refuse when the root's stat or realpath cannot be read", async () => {
    const statFail = rigOf();
    statFail.state.dirs.add("/w");
    statFail.fail("lstat", systemError("EIO"), (path) => path === "/w");
    expect(String(fieldOf(await workspaceRootError(ws, statFail.port), "code"))).toBe(
      "not_configured",
    );

    const realFail = rigOf();
    realFail.state.dirs.add("/w");
    realFail.fail("realpath", systemError("EIO"), (path) => path === "/w");
    expect(String(fieldOf(await workspaceRootError(ws, realFail.port), "code"))).toBe(
      "not_configured",
    );
  });

  it("should refuse when the live realpath drifts from the registered one", async () => {
    const fake = rigOf();
    fake.state.dirs.add("/w");
    const moved = await workspaceRootError({ ...ws, realPath: "/elsewhere" }, fake.port);
    expect(String(fieldOf(moved, "code"))).toBe("not_configured");
  });
});

describe("saveHostConfig permissions", () => {
  it("should chmod the registry to 0600 on write", async () => {
    const fake = rigOf();
    fake.state.dirs.add("/lib");
    const calls: [string, number][] = [];
    const port: FileSystem = {
      ...fake.port,
      chmod: async (path: string, mode: number) => {
        calls.push([path, mode]);
        await Promise.resolve();
      },
    };
    await addWorkspace(HOME, "/lib", port);
    expect(calls).toEqual([[CONFIG_PATH, 0o600]]);
  });

  it("should apply 0600 on the real filesystem", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "f");
      writeFileSync(file, "x", { mode: 0o644 });
      if (nodePatchDeps.fs.chmod === undefined) throw new Error("port must provide chmod");
      await nodePatchDeps.fs.chmod(file, 0o600);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    });
  });
});
