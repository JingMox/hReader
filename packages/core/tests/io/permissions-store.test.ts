// This layer: trust-table value grammar (which shapes round-trip through writes), the
// in-lock migration re-check, lock-file placement under `.hreader/locks/`, global-mode
// file layout, and failure-message wording; each case re-imports the module fresh so the
// assertions stand on the module's own definitions (mirrors what mutation runs cover).

import { beforeEach, describe, expect, it, vi } from "vitest";

import { encodeUtf8 } from "../../src/io/bytes";
import { resolveTarget } from "../../src/io/paths";
import { depsOf, fakeFs, fixedClock, recordingSleep, sha256Of, type FakeFs } from "./harness";

const loadPermissions = () => import("../../src/io/permissions");
type PermissionsModule = Awaited<ReturnType<typeof loadPermissions>>;

const WORKSPACE = "/ws";
const DOC = "doc.html";
const TRUST_PATH = `${WORKSPACE}/.hreader/trust.json`;
const TRUST_LOCK = `${WORKSPACE}/.hreader/locks/trust.lock`;
const HOME = "/home";
const SETTINGS_PATH = `${HOME}/.hreader/permissions.json`;
const SETTINGS_LOCK = `${HOME}/.hreader/locks/settings.lock`;

const DOC_BYTES = encodeUtf8("<div>foreign one</div>");

let perms: PermissionsModule;
beforeEach(async () => {
  vi.resetModules();
  perms = await loadPermissions();
});

interface World {
  readonly fs: FakeFs;
  readonly read: (bytes?: Uint8Array, doc?: string) => Promise<unknown>;
  readonly write: (grant: { scripts: boolean; network: boolean }) => Promise<unknown>;
  readonly patch: (
    patch: { readonly scripts?: boolean; readonly network?: boolean },
    bytes?: Uint8Array,
  ) => Promise<unknown>;
}

const worldOf = (seed: Readonly<Record<string, string>>): World => {
  const fs = fakeFs({ [`${WORKSPACE}/${DOC}`]: "seed", ...seed });
  const deps = depsOf(fs.port, fixedClock(0).clock, recordingSleep().sleep);
  const target = resolveTarget({ workspace: WORKSPACE, file: DOC }, fs.port);
  return {
    fs,
    read: async (bytes = DOC_BYTES) => perms.readDocGrant({ target: await target, bytes }, deps),
    write: async (grant) =>
      perms.patchDocGrant({ target: await target, patch: grant, bytes: DOC_BYTES }, deps),
    patch: async (patch, bytes = DOC_BYTES) =>
      perms.patchDocGrant({ target: await target, patch, bytes }, deps),
  };
};

const homeWorldOf = (seed: Readonly<Record<string, string>>) => {
  const fs = fakeFs({ [`${HOME}/keep`]: "", ...seed });
  const deps = depsOf(fs.port, fixedClock(0).clock, recordingSleep().sleep);
  return { fs, deps };
};

describe("readDocGrant · empty record is denied on both dimensions", () => {
  it("should return the explicit denied grant for a missing record", async () => {
    const world = worldOf({});

    expect(await world.read()).toEqual({ scripts: false, network: false });
  });
});

describe("trust table · value grammar survives a write round-trip", () => {
  it("should keep a legacy off key and drop a string value that is no legacy level", async () => {
    const legacyOffSha = "a".repeat(64);
    const bogusSha = "b".repeat(64);
    const world = worldOf({
      [TRUST_PATH]: JSON.stringify({ [legacyOffSha]: "off", [bogusSha]: "bogus" }),
    });

    await world.write({ scripts: true, network: true });

    const table: unknown = JSON.parse(world.fs.textAt(TRUST_PATH));
    expect(table).toMatchObject({
      [legacyOffSha]: "off",
      [DOC]: { scripts: true, network: true },
    });
    expect(Reflect.get(Object(table), bogusSha)).toBeUndefined();
  });
});

describe("readDocGrant · grant shape requires two boolean dimensions", () => {
  it.each([
    ["scripts is not a boolean", { scripts: "yes", network: false }],
    ["network is not a boolean", { scripts: false, network: "yes" }],
  ])("should fall back to denied when %s", async (_label, entry) => {
    const world = worldOf({ [TRUST_PATH]: JSON.stringify({ [DOC]: entry }) });

    expect(await world.read()).toEqual({ scripts: false, network: false });
  });
});

describe("persistMigration · the in-lock re-read honors a grant that just appeared", () => {
  it("should not overwrite a path grant that landed between the two reads", async () => {
    const world = worldOf({
      [TRUST_PATH]: JSON.stringify({ [sha256Of(DOC_BYTES)]: "local" }),
    });
    // Another writer commits the path grant while this read waits on the migration lock:
    // re-reading inside the lock must see it and leave it alone.
    world.fs.once(
      "readFile",
      (path) => path === TRUST_PATH,
      () => {
        world.fs.state.files.set(
          TRUST_PATH,
          encodeUtf8(
            JSON.stringify({
              [sha256Of(DOC_BYTES)]: "local",
              [DOC]: { scripts: false, network: true },
            }),
          ),
        );
      },
    );

    expect(await world.read()).toEqual({ scripts: true, network: false });
    const table: unknown = JSON.parse(world.fs.textAt(TRUST_PATH));
    expect(Reflect.get(Object(table), DOC)).toEqual({ scripts: false, network: true });
  });
});

describe("patchDocGrant · merge base", () => {
  it("should merge onto denied, not onto an invented local grant", async () => {
    const world = worldOf({});

    const merged = await world.patch({ network: true });

    expect(merged).toEqual({ scripts: false, network: true });
  });

  it("should keep network denied when the merge base is a pending legacy local grant", async () => {
    const world = worldOf({
      [TRUST_PATH]: JSON.stringify({ [sha256Of(DOC_BYTES)]: "local" }),
    });

    const merged = await world.patch({ scripts: true });

    // A legacy `local` grant means scripts-on/network-off: patching only scripts must not
    // quietly lift the network side.
    expect(merged).toEqual({ scripts: true, network: false });
  });
});

describe("permissions · the shared-table lock lives under .hreader/locks", () => {
  it("should take .hreader/locks/trust.lock for a doc-grant write", async () => {
    const world = worldOf({});

    await world.write({ scripts: true, network: false });

    expect(world.fs.state.log).toContain(`open:${TRUST_LOCK}`);
    expect(world.fs.state.log.some((line) => line.startsWith("writeFileAtomic:"))).toBe(true);
    expect(world.fs.textAt(TRUST_PATH)).toContain('"scripts":true');
  });
});

describe("readGlobalModes · stored modes are returned verbatim", () => {
  it("should read the modes out of <home>/.hreader/permissions.json", async () => {
    const { deps } = homeWorldOf({
      [SETTINGS_PATH]: JSON.stringify({ scripts: "deny", network: "allow" }),
    });

    expect(await perms.readGlobalModes(HOME, deps)).toEqual({
      scripts: "deny",
      network: "allow",
    });
  });
});

describe("writeGlobalModes · settings lock and realpath failure", () => {
  it("should take .hreader/locks/settings.lock for a mode write", async () => {
    const { fs, deps } = homeWorldOf({});

    await perms.writeGlobalModes({ home: HOME, modes: { scripts: "deny" } }, deps);

    expect(fs.state.log).toContain(`open:${SETTINGS_LOCK}`);
    expect(await perms.readGlobalModes(HOME, deps)).toEqual({
      scripts: "deny",
      network: "per-doc",
    });
  });

  it("should name the home-resolution action in the failure message", async () => {
    const { deps } = homeWorldOf({});

    const failure = await perms
      .writeGlobalModes({ home: "/missing-home", modes: { scripts: "allow" } }, deps)
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(Reflect.get(Object(failure), "code")).toBe("not_a_file");
    expect(String(Reflect.get(Object(failure), "message"))).toContain("解析用户配置根");
  });
});

describe("effectiveOf / levelOfScripts · pure derivations", () => {
  it("should derive the effective view and the legacy trust level", () => {
    expect(
      perms.effectiveOf(
        { scripts: "allow", network: "per-doc" },
        { scripts: false, network: true },
      ),
    ).toEqual({
      scripts: true,
      network: true,
      scriptsSource: "global",
      networkSource: "doc",
    });
    expect(perms.levelOfScripts(true)).toBe("local");
    expect(perms.levelOfScripts(false)).toBe("off");
  });
});
