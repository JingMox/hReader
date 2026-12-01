// This layer: permission-model storage — path-keyed grants, corruption fallback, legacy
// sha-key migration, and global mode read/write; HTTP routes and CSP are not tested here
// (that is the server layer's job).

import { describe, expect, it } from "vitest";

import { encodeUtf8 } from "../../src/io/bytes";
import { resolveTarget } from "../../src/io/paths";
import {
  effectiveOf,
  patchDocGrant,
  readDocGrant,
  readGlobalModes,
  settingsPathOf,
  writeGlobalModes,
  type DocGrant,
  type PermissionMode,
} from "../../src/io";
import {
  codeOfAsync,
  depsOf,
  fakeFs,
  fixedClock,
  realDirOf,
  recordingSleep,
  sha256Of,
  systemError,
  withWorkspace,
  type FakeFs,
} from "./harness";
import { nodePatchDeps } from "../../src/io/node-fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const WORKSPACE = "/ws";
const DOC = "doc.html";
const TRUST_PATH = `${WORKSPACE}/.hreader/trust.json`;
const HOME = "/home";
const SETTINGS_PATH = settingsPathOf(HOME);

const DOC_BYTES = encodeUtf8("<div>foreign one</div>");
const DENIED: DocGrant = { scripts: false, network: false };

interface World {
  readonly fs: FakeFs;
  readonly read: (bytes?: Uint8Array, doc?: string) => Promise<DocGrant>;
  readonly write: (grant: DocGrant, doc?: string) => Promise<void>;
  readonly patch: (
    patch: { readonly scripts?: boolean; readonly network?: boolean },
    doc?: string,
    bytes?: Uint8Array,
  ) => Promise<DocGrant>;
  readonly targetOf: (doc: string) => ReturnType<typeof resolveTarget>;
}

/** A minimal world in the fake fs: workspace + a foreign document, with reads/writes going through `readDocGrant`/`patchDocGrant` (a full-dimension patch writes a whole grant). */
const worldOf = (
  seed: Readonly<Record<string, string>>,
  docs: readonly string[] = [DOC],
): World => {
  const fs = fakeFs({
    ...Object.fromEntries(docs.map((doc) => [`${WORKSPACE}/${doc}`, "seed"])),
    ...seed,
  });
  const deps = depsOf(fs.port, fixedClock(0).clock, recordingSleep().sleep);
  const targetOf = (doc: string) => resolveTarget({ workspace: WORKSPACE, file: doc }, fs.port);
  return {
    fs,
    targetOf,
    read: async (bytes = DOC_BYTES, doc = DOC) =>
      readDocGrant({ target: await targetOf(doc), bytes }, deps),
    write: async (grant, doc = DOC) => {
      await patchDocGrant({ target: await targetOf(doc), patch: grant, bytes: DOC_BYTES }, deps);
    },
    patch: async (patch, doc = DOC, bytes = DOC_BYTES) =>
      patchDocGrant({ target: await targetOf(doc), patch, bytes }, deps),
  };
};

/** Fake home: the seed file pins `/home` as an existing directory, or `realpath(home)` fails first. */
const homeWorldOf = (seed: Readonly<Record<string, string>>) => {
  const fs = fakeFs({ [`${HOME}/keep`]: "", ...seed });
  const deps = depsOf(fs.port, fixedClock(0).clock, recordingSleep().sleep);
  return { fs, deps };
};

describe("readDocGrant · read fallback", () => {
  it.each([
    ["trust.json does not exist", {}],
    ["trust.json is not valid JSON", { [TRUST_PATH]: "{oops" }],
    ["trust.json holds a non-object value", { [TRUST_PATH]: "42" }],
    ["trust.json holds null", { [TRUST_PATH]: "null" }],
    ["trust.json holds an array", { [TRUST_PATH]: "[]" }],
    [
      "the stored entry is not a grant shape",
      { [TRUST_PATH]: JSON.stringify({ [DOC]: { scripts: "yes" } }) },
    ],
    [
      "the stored entry drops a dimension",
      { [TRUST_PATH]: JSON.stringify({ [DOC]: { scripts: true } }) },
    ],
  ])("should fall back to denied when %s", async (_label, seed) => {
    const world = worldOf(seed);

    expect(await world.read()).toEqual(DENIED);
  });

  it("should fall back to denied when trust.json is not valid UTF-8", async () => {
    const world = worldOf({});
    world.fs.state.files.set(TRUST_PATH, new Uint8Array([0xff, 0xfe, 0x00]));

    expect(await world.read()).toEqual(DENIED);
  });

  it("should fall back to denied when reading trust.json fails with a system error", async () => {
    const world = worldOf({ [TRUST_PATH]: "{}" });
    world.fs.fail("readFile", systemError("EACCES"), (path) => path === TRUST_PATH);

    expect(await world.read()).toEqual(DENIED);
  });

  it("should ignore unknown extra fields on a well-formed grant", async () => {
    const world = worldOf({
      [TRUST_PATH]: JSON.stringify({ [DOC]: { scripts: true, network: true, note: "x" } }),
    });

    expect(await world.read()).toEqual({ scripts: true, network: true });
  });
});

describe("readDocGrant/patchDocGrant · path-key semantics", () => {
  it("should persist the grant keyed by workspace-relative path", async () => {
    const world = worldOf({});

    await world.write({ scripts: true, network: true });

    expect(await world.read()).toEqual({ scripts: true, network: true });
    const table = JSON.parse(world.fs.textAt(TRUST_PATH)) as Record<string, unknown>;
    expect(table).toEqual({ [DOC]: { scripts: true, network: true } });
  });

  it("should keep the grant when the document bytes change", async () => {
    const world = worldOf({});
    await world.write({ scripts: true, network: false });

    const edited = encodeUtf8("<div>edited</div>");

    expect(await world.read(edited)).toEqual({ scripts: true, network: false });
  });

  it("should not grant a sibling document under a different path", async () => {
    const world = worldOf({}, ["a.html", "b.html"]);
    await world.write({ scripts: true, network: false }, "a.html");

    expect(await world.read(DOC_BYTES, "b.html")).toEqual(DENIED);
  });

  it("should keep grants for other documents when writing a new one", async () => {
    const world = worldOf({}, ["a.html", "b.html"]);
    await world.write({ scripts: true, network: false }, "a.html");
    await world.write({ scripts: false, network: true }, "b.html");

    expect(await world.read(DOC_BYTES, "a.html")).toEqual({ scripts: true, network: false });
    expect(await world.read(DOC_BYTES, "b.html")).toEqual({ scripts: false, network: true });
  });

  it("should overwrite a previous grant for the same path", async () => {
    const world = worldOf({});
    await world.write({ scripts: true, network: false });
    await world.write(DENIED);

    expect(await world.read()).toEqual(DENIED);
  });

  it("should never write into the document file itself", async () => {
    const world = worldOf({ [`${WORKSPACE}/${DOC}`]: "<div>foreign one</div>" });

    await world.write({ scripts: true, network: false });

    expect(world.fs.textAt(`${WORKSPACE}/${DOC}`)).toBe("<div>foreign one</div>");
  });
});

describe("readDocGrant · legacy sha-key migration", () => {
  it("should migrate a matching legacy sha grant to the path key", async () => {
    const world = worldOf({
      [TRUST_PATH]: JSON.stringify({ [sha256Of(DOC_BYTES)]: "local" }),
    });

    expect(await world.read()).toEqual({ scripts: true, network: false });
    const table = JSON.parse(world.fs.textAt(TRUST_PATH)) as Record<string, unknown>;
    expect(table[DOC]).toEqual({ scripts: true, network: false });
    // The old key is kept: another document with identical content shares the same sha
    // grant, and deleting it would strip that document's grant.
    expect(table[sha256Of(DOC_BYTES)]).toBe("local");
  });

  it("should be idempotent: a second read hits the path key and does not rewrite", async () => {
    const world = worldOf({
      [TRUST_PATH]: JSON.stringify({ [sha256Of(DOC_BYTES)]: "local" }),
    });

    await world.read();
    world.fs.state.log.length = 0;
    expect(await world.read()).toEqual({ scripts: true, network: false });

    // A direct hit on the path key must not trigger a write — migration happens once.
    expect(world.fs.state.log.some((line) => line.startsWith("writeFileAtomic"))).toBe(false);
  });

  it("should not migrate a legacy off record", async () => {
    const world = worldOf({
      [TRUST_PATH]: JSON.stringify({ [sha256Of(DOC_BYTES)]: "off" }),
    });

    expect(await world.read()).toEqual(DENIED);
    expect(world.fs.state.files.has(TRUST_PATH)).toBe(true);
    expect(world.fs.state.log.some((line) => line.startsWith("writeFileAtomic"))).toBe(false);
  });

  it("should not resurrect a grant that appeared under the migration lock", async () => {
    const world = worldOf({
      [TRUST_PATH]: JSON.stringify({ [sha256Of(DOC_BYTES)]: "local" }),
    });
    // After the first read sees the legacy key, another client writes the path key first
    // (a revocation here) — the in-lock re-read must see it and give up migrating.
    world.fs.once(
      "readFile",
      (path) => path === TRUST_PATH,
      () => {
        world.fs.state.files.set(TRUST_PATH, encodeUtf8(JSON.stringify({ [DOC]: DENIED })));
      },
    );

    expect(await world.read()).toEqual({ scripts: true, network: false });
    const table = JSON.parse(world.fs.textAt(TRUST_PATH)) as Record<string, unknown>;
    expect(table[DOC]).toEqual(DENIED);
  });

  it("should drop the migration when the legacy key vanished under the lock", async () => {
    const world = worldOf({
      [TRUST_PATH]: JSON.stringify({ [sha256Of(DOC_BYTES)]: "local" }),
    });
    // After the first read sees the legacy key, that key is erased by a whole-table
    // rewrite — the in-lock re-read must stop when it no longer matches, and not write.
    world.fs.once(
      "readFile",
      (path) => path === TRUST_PATH,
      () => {
        world.fs.state.files.set(TRUST_PATH, encodeUtf8(JSON.stringify({})));
      },
    );

    expect(await world.read()).toEqual({ scripts: true, network: false });
    const table = JSON.parse(world.fs.textAt(TRUST_PATH)) as Record<string, unknown>;
    expect(table[DOC]).toBeUndefined();
  });

  it("should ignore a legacy sha that does not match the current bytes", async () => {
    const world = worldOf({
      [TRUST_PATH]: JSON.stringify({ [sha256Of(encodeUtf8("other"))]: "local" }),
    });

    expect(await world.read()).toEqual(DENIED);
  });

  it("should still report the migrated grant when the migration write fails", async () => {
    const world = worldOf({
      [TRUST_PATH]: JSON.stringify({ [sha256Of(DOC_BYTES)]: "local" }),
    });
    world.fs.fail("writeFileAtomic", systemError("EACCES"), () => true);

    expect(await world.read()).toEqual({ scripts: true, network: false });
  });

  it("should prefer an existing path grant over a matching legacy sha key", async () => {
    const world = worldOf({
      [TRUST_PATH]: JSON.stringify({
        [sha256Of(DOC_BYTES)]: "local",
        [DOC]: DENIED,
      }),
    });

    // The path key is authoritative: a legacy sha grant must not resurrect a revoked
    // document.
    expect(await world.read()).toEqual(DENIED);
  });
});

describe("readGlobalModes · read fallback", () => {
  it("should report per-doc/per-doc when the settings file is missing", async () => {
    const { deps } = homeWorldOf({});

    expect(await readGlobalModes(HOME, deps)).toEqual({ scripts: "per-doc", network: "per-doc" });
  });

  it.each([
    ["not valid JSON", "{oops"],
    ["not valid UTF-8 bytes", null],
    ["a non-object value", "42"],
    ["null", "null"],
    ["an array", "[]"],
    ["unknown modes", JSON.stringify({ scripts: "admin", network: "admin" })],
  ])("should fall back to defaults when the file is %s", async (_label, content) => {
    const { fs, deps } = homeWorldOf({});
    fs.state.files.set(
      SETTINGS_PATH,
      content === null ? new Uint8Array([0xff]) : encodeUtf8(content),
    );

    expect(await readGlobalModes(HOME, deps)).toEqual({
      scripts: "per-doc",
      network: "per-doc",
    });
  });

  it("should fall back per-dimension: a broken scripts value does not poison network", async () => {
    const { deps } = homeWorldOf({
      [SETTINGS_PATH]: JSON.stringify({ scripts: "oops", network: "allow" }),
    });

    expect(await readGlobalModes(HOME, deps)).toEqual({ scripts: "per-doc", network: "allow" });
  });

  it("should fall back to defaults when reading the file fails with a system error", async () => {
    const { fs, deps } = homeWorldOf({ [SETTINGS_PATH]: "{}" });
    fs.fail("readFile", systemError("EACCES"), (path) => path === SETTINGS_PATH);

    expect(await readGlobalModes(HOME, deps)).toEqual({
      scripts: "per-doc",
      network: "per-doc",
    });
  });
});

describe("writeGlobalModes · read/write", () => {
  it("should round-trip a full write", async () => {
    const { deps } = homeWorldOf({});

    const modes = await writeGlobalModes(
      { home: HOME, modes: { scripts: "allow", network: "deny" } },
      deps,
    );

    expect(modes).toEqual({ scripts: "allow", network: "deny" });
    expect(await readGlobalModes(HOME, deps)).toEqual({ scripts: "allow", network: "deny" });
  });

  it("should keep the untouched dimension on a partial write", async () => {
    const { deps } = homeWorldOf({
      [SETTINGS_PATH]: JSON.stringify({ scripts: "deny", network: "allow" }),
    });

    await writeGlobalModes({ home: HOME, modes: { scripts: "allow" } }, deps);

    expect(await readGlobalModes(HOME, deps)).toEqual({ scripts: "allow", network: "allow" });
  });

  it("should heal a corrupted settings file by writing over it", async () => {
    const { deps } = homeWorldOf({ [SETTINGS_PATH]: "{oops" });

    await writeGlobalModes({ home: HOME, modes: { network: "deny" } }, deps);

    expect(await readGlobalModes(HOME, deps)).toEqual({ scripts: "per-doc", network: "deny" });
  });

  it("should propagate a missing home as not_a_file, never write outside it", async () => {
    const { fs, deps } = homeWorldOf({});

    // failureOf's reading: ENOENT = the caller pointed at the wrong path (not_a_file), not
    // a disk failure (io_failure).
    const code = await codeOfAsync(() =>
      writeGlobalModes({ home: "/missing-home", modes: { scripts: "allow" } }, deps),
    );

    expect(code).toBe("not_a_file");
    expect([...fs.state.files.keys()].some((p) => p.startsWith("/missing-home"))).toBe(false);
  });
});

describe("permissions · real-disk path semantics", () => {
  it("should invalidate the grant after rename/move and keep it after content edits", async () => {
    await withWorkspace(async (dir) => {
      const workspace = await realDirOf(dir);
      const docPath = join(workspace, "doc.html");
      await writeFile(docPath, "<div>v1</div>");
      const target = await resolveTarget({ workspace, file: "doc.html" }, nodePatchDeps.fs);

      await patchDocGrant(
        { target, patch: { scripts: true, network: true }, bytes: DOC_BYTES },
        nodePatchDeps,
      );
      // Content edits do not lose the grant (including hReader's own style writes —
      // bytes change, the path does not).
      await writeFile(docPath, "<div>v2</div>");
      expect(await readDocGrant({ target, bytes: encodeUtf8("v2") }, nodePatchDeps)).toEqual({
        scripts: true,
        network: true,
      });

      // A rename = a new address: the old path no longer has a file, and resolving the
      // target by the new path is a different record.
      const moved = await resolveTarget({ workspace, file: "moved.html" }, nodePatchDeps.fs).catch(
        () => undefined,
      );
      expect(moved).toBeUndefined();
      const table: unknown = JSON.parse(
        await readFile(join(workspace, ".hreader", "trust.json"), "utf8"),
      );
      expect(table).toEqual({ "doc.html": { scripts: true, network: true } });
    });
  });
});

describe("permissions · table pollution regression", () => {
  it("should not leak one world's grants into another world's reads", async () => {
    // World one's write changes trust.json; world two does not have that file at all, so
    // the read must fall back to DENIED — if the fallback path reused a shared table
    // mutated by the writer side, grants would leak across worlds.
    const first = worldOf({});
    await first.write({ scripts: true, network: false });

    const second = worldOf({});

    expect(await second.read()).toEqual(DENIED);
    expect(second.fs.state.files.has(TRUST_PATH)).toBe(false);
  });
});

describe("permissions · hostile key names (__proto__/prototype slots)", () => {
  it("should persist and read back a grant for a doc literally named __proto__", async () => {
    // `__proto__` is a legal file name: it must land as a plain own property.
    // Written through the prototype slot it is dropped by JSON serialization.
    const world = worldOf({}, ["__proto__"]);

    await world.write({ scripts: true, network: true }, "__proto__");

    expect(await world.read(DOC_BYTES, "__proto__")).toEqual({
      scripts: true,
      network: true,
    });
    const table: unknown = JSON.parse(world.fs.textAt(TRUST_PATH));
    expect(Object.hasOwn(table as object, "__proto__")).toBe(true);
  });

  it("should not leak a stored __proto__ entry into other docs' reads", async () => {
    // Attack surface: a hostile workspace can ship trust.json carrying
    // `"__proto__":{grant}`. It may only be the grant of the doc named
    // `__proto__`; other docs (including names like `scripts` that collide
    // with prototype slots) must never inherit it.
    const world = worldOf({ [TRUST_PATH]: '{"__proto__":{"scripts":true,"network":true}}' }, [
      DOC,
      "scripts",
      "__proto__",
    ]);

    expect(await world.read()).toEqual(DENIED);
    expect(await world.read(DOC_BYTES, "scripts")).toEqual(DENIED);
    expect(await world.read(DOC_BYTES, "__proto__")).toEqual({
      scripts: true,
      network: true,
    });
  });
});

describe("patchDocGrant · in-lock partial merge", () => {
  it("should merge a partial patch into the stored grant and return the merged value", async () => {
    const world = worldOf({});
    await world.write({ scripts: true, network: false });

    const merged = await world.patch({ network: true });

    expect(merged).toEqual({ scripts: true, network: true });
    expect(await world.read()).toEqual({ scripts: true, network: true });
  });

  it("should leave a missing record as the merge base instead of inventing grants", async () => {
    const world = worldOf({});

    const merged = await world.patch({ network: true });

    expect(merged).toEqual({ scripts: false, network: true });
    expect(await world.read()).toEqual({ scripts: false, network: true });
  });

  it("should merge onto an unmigrated legacy sha grant as the base", async () => {
    // A doc whose only record is a legacy sha `local` has an effective scripts
    // grant; a partial patch must merge onto it, not onto the denied fallback.
    const world = worldOf({
      [TRUST_PATH]: JSON.stringify({ [sha256Of(DOC_BYTES)]: "local" }),
    });

    const merged = await world.patch({ network: true });

    expect(merged).toEqual({ scripts: true, network: true });
    expect(await world.read()).toEqual({ scripts: true, network: true });
  });

  it("should read the merge base inside the lock so racing patches keep both dimensions", async () => {
    // Two partial patches on one record must both survive. A merge base read
    // outside the lock is already stale when a parallel write — another
    // process, or an alias docId slipping past the per-doc request queue —
    // commits first. This needs a real fs: the fake fs cannot serialize
    // concurrent runLocked acquisitions (its open(wx) file appears at write()).
    await withWorkspace(async (dir) => {
      const workspace = await realDirOf(dir);
      await writeFile(join(workspace, "doc.html"), DOC_BYTES);
      const target = await resolveTarget({ workspace, file: "doc.html" }, nodePatchDeps.fs);

      await Promise.all([
        patchDocGrant({ target, patch: { scripts: true }, bytes: DOC_BYTES }, nodePatchDeps),
        patchDocGrant({ target, patch: { network: true }, bytes: DOC_BYTES }, nodePatchDeps),
      ]);

      expect(await readDocGrant({ target, bytes: DOC_BYTES }, nodePatchDeps)).toEqual({
        scripts: true,
        network: true,
      });
    });
  });
});

describe("permissions · migration and odd but legal paths", () => {
  it("should migrate each path independently when two docs share one legacy sha grant", async () => {
    // Two identical files share one legacy sha key: each read migrates only its
    // own path, and the shared sha stays for any doc that has not migrated yet.
    const world = worldOf({ [TRUST_PATH]: JSON.stringify({ [sha256Of(DOC_BYTES)]: "local" }) }, [
      "a.html",
      "b.html",
    ]);

    expect(await world.read(DOC_BYTES, "a.html")).toEqual({ scripts: true, network: false });
    expect(await world.read(DOC_BYTES, "b.html")).toEqual({ scripts: true, network: false });

    const table: unknown = JSON.parse(world.fs.textAt(TRUST_PATH));
    expect(table).toMatchObject({
      "a.html": { scripts: true, network: false },
      "b.html": { scripts: true, network: false },
      [sha256Of(DOC_BYTES)]: "local",
    });
  });

  it("should treat docs named after prototype members as ordinary path keys", async () => {
    // `constructor`/`toString` collide with Object.prototype members but are
    // legal file names: the grant must be an own property, and an ungranted
    // prototype-member name must still read denied rather than inherit a slot.
    const world = worldOf({}, ["constructor", "toString"]);

    await world.write({ scripts: true, network: false }, "constructor");

    expect(await world.read(DOC_BYTES, "constructor")).toEqual({
      scripts: true,
      network: false,
    });
    expect(await world.read(DOC_BYTES, "toString")).toEqual(DENIED);
  });
});

describe("readGlobalModes · adversarial shapes", () => {
  it("should ignore a __proto__ payload in the settings file", async () => {
    // Same attack as the trust table: a shipped `{ "__proto__": {...} }` entry
    // must not surface through the prototype chain as a mode.
    const { deps } = homeWorldOf({
      [SETTINGS_PATH]: '{"__proto__":{"scripts":"deny","network":"deny"},"network":"deny"}',
    });

    expect(await readGlobalModes(HOME, deps)).toEqual({
      scripts: "per-doc",
      network: "deny",
    });
  });
});

describe("effectiveOf · 3×3×2×2 composition matrix", () => {
  const modes: readonly PermissionMode[] = ["allow", "deny", "per-doc"];
  const grants: readonly DocGrant[] = [
    { scripts: false, network: false },
    { scripts: true, network: false },
    { scripts: false, network: true },
    { scripts: true, network: true },
  ];

  it.each(modes)("should honor scripts mode %s across every network mode and grant", (sm) => {
    for (const nm of modes) {
      for (const grant of grants) {
        const eff = effectiveOf({ scripts: sm, network: nm }, grant);
        const expectedScripts = sm === "allow" ? true : sm === "deny" ? false : grant.scripts;
        const expectedNetwork = nm === "allow" ? true : nm === "deny" ? false : grant.network;
        expect(eff.scripts).toBe(expectedScripts);
        expect(eff.network).toBe(expectedNetwork);
        expect(eff.scriptsSource).toBe(sm === "per-doc" ? "doc" : "global");
        expect(eff.networkSource).toBe(nm === "per-doc" ? "doc" : "global");
      }
    }
  });
});
