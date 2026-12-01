// This layer: storage and synthesis of foreign HTML's two permission dimensions (scripts / network) —
// per-document grants live in workspace `.hreader/trust.json` (key = workspace-relative path, content edits don't invalidate),
// the global default mode lives in user-level `<home>/.hreader/permissions.json` (home is injected by the caller, never reads the real HOME).
// Legacy "content sha256 → off/local" records lazily migrate to path keys on read, judged by current bytes.
// Doesn't judge CSP, doesn't modify the document itself.

import { dirname, join } from "node:path";

import { mkdirOrFail, writeAtomic } from "./atomic";
import { decodeUtf8, encodeUtf8 } from "./bytes";
import type { PatchOptions } from "./contracts";
import { sha256Hex } from "./digest";
import { failureOf } from "./errors";
import { runLocked } from "./lock";
import type { ResolvedTarget } from "./paths";
import type { PatchDeps } from "./ports";

/** The global default's three-way level: `per-doc` = per-document switch (the default for both dimensions). */
export type PermissionMode = "allow" | "deny" | "per-doc";

/** Global default setting: one mode each for scripts and network, independent, not linked. */
export interface GlobalModes {
  readonly scripts: PermissionMode;
  readonly network: PermissionMode;
}

/** A per-document grant's two switches; recorded by path, invalidated on rename/move (equivalent to a new address). */
export interface DocGrant {
  readonly scripts: boolean;
  readonly network: boolean;
}

/** The effective value and its provenance computed from global mode + per-document grant (only `per-doc`-mode dimensions take values from per-document records). */
export interface EffectivePermissions {
  readonly scripts: boolean;
  readonly network: boolean;
  readonly scriptsSource: "doc" | "global";
  readonly networkSource: "doc" | "global";
}

/** The outward compatibility face of legacy trust entries: `local` = scripts may run without network, now equivalent to grant {scripts:true, network:false}. */
export type TrustLevel = "off" | "local";

/**
 * Partial-update body for the global mode: fields optional; omitted dimensions keep current values.
 * `| undefined` is explicit-optional under `exactOptionalPropertyTypes` — zod's optional-field output has
 * the same shape.
 */
export interface GlobalModesPatch {
  readonly scripts?: PermissionMode | undefined;
  readonly network?: PermissionMode | undefined;
}

/**
 * Partial update shape for a doc grant: a missing dimension keeps the stored
 * value. Same explicit-optional convention as GlobalModesPatch.
 */
export interface DocGrantPatch {
  readonly scripts?: boolean | undefined;
  readonly network?: boolean | undefined;
}

/** `per-doc`-mode dimensions take grant values, global-mode dimensions take mode values; provenance only explains to the UI "who owns the switch". */
export const effectiveOf = (modes: GlobalModes, grant: DocGrant): EffectivePermissions => ({
  scripts: modes.scripts === "allow" ? true : modes.scripts === "deny" ? false : grant.scripts,
  network: modes.network === "allow" ? true : modes.network === "deny" ? false : grant.network,
  scriptsSource: modes.scripts === "per-doc" ? "doc" : "global",
  networkSource: modes.network === "per-doc" ? "doc" : "global",
});

export const levelOfScripts = (scripts: boolean): TrustLevel => (scripts ? "local" : "off");

// ---- Per-document grants: `<workspace>/.hreader/trust.json`, key = `ResolvedTarget.relative` ----

const STORE_FILE = "trust.json";
/** A dedicated lock for the cross-document shared table: the file name carries no docId-derived value, so it doesn't interfere with per-file `<sha1>.lock`. */
const LOCK_FILE = "trust.lock";

const trustPathOf = (storeDir: string): string => join(storeDir, STORE_FILE);
const trustLockOf = (storeDir: string): string => join(storeDir, "locks", LOCK_FILE);

/** Legacy-format grant value; sha keys vs new path keys are distinguished by value shape (string = legacy, object = new). */
type LegacyLevel = "off" | "local";

interface TrustTable {
  readonly grants: Record<string, DocGrant>;
  /** Old keys stay after migration: two identical-content documents share one sha grant; deleting it would strip the second document's grant. */
  readonly legacy: Record<string, LegacyLevel>;
}

const isLegacyLevel = (value: unknown): value is LegacyLevel =>
  value === "off" || value === "local";

const isGrantShape = (value: unknown): value is DocGrant =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "scripts") === "boolean" &&
  typeof Reflect.get(value, "network") === "boolean";

/**
 * Table keys come from untrusted disk contents and file names, so both maps
 * are prototype-free: on a plain object a `__proto__` key would swap the
 * prototype instead of landing as data (silently dropping the write) and
 * reads of slot-colliding names like `scripts` would return polluted values.
 */
const emptyTable = (): TrustTable => ({
  grants: Object.create(null) as Record<string, DocGrant>,
  legacy: Object.create(null) as Record<string, LegacyLevel>,
});

/**
 * Any read failure and any corrupt shape falls back to "no grants at all": trust is an explicit grant —
 * a missing/corrupt file must fall back to strictest all-off, not drag the whole service down.
 * The fallback must return a **new object** — the write side inserts grants into the returned table, and a
 * shared empty table would leak grants into the next world.
 */
const tableOf = async (deps: PatchDeps, path: string): Promise<TrustTable> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8(await deps.fs.readFile(path), path));
  } catch {
    return emptyTable();
  }
  if (typeof parsed !== "object" || parsed === null) return emptyTable();
  const table = emptyTable();
  for (const [key, value] of Object.entries(parsed)) {
    if (isGrantShape(value)) table.grants[key] = { scripts: value.scripts, network: value.network };
    else if (isLegacyLevel(value)) table.legacy[key] = value;
  }
  return table;
};

/** The empty grant: a document with no stored record is denied on both dimensions. */
export const DENIED: DocGrant = { scripts: false, network: false };

const serializeTable = (table: TrustTable): string =>
  // Old and new keys live in the same JSON: an old key can only read as legacy (value is a string), never as a grant.
  JSON.stringify({ ...table.legacy, ...table.grants });

/** Re-read inside the lock before landing: a grant may have been changed during migration or beaten by another migration — only migrate the row "still pending right now". */
const persistMigration = async (
  input: { readonly target: ResolvedTarget; readonly bytes: Uint8Array },
  deps: PatchDeps,
): Promise<void> => {
  const path = trustPathOf(input.target.storeDir);
  await runLocked({ lockPath: trustLockOf(input.target.storeDir) }, deps, {}, async () => {
    const table = await tableOf(deps, path);
    if (table.grants[input.target.relative] !== undefined) return;
    if (table.legacy[sha256Hex(input.bytes)] !== "local") return;
    table.grants[input.target.relative] = { scripts: true, network: false };
    await mkdirOrFail(deps, input.target.storeDir);
    await writeAtomic(
      {
        path,
        workspace: input.target.workspace,
        data: encodeUtf8(serializeTable(table)),
      },
      deps,
    );
  });
};

/**
 * Look up by path key first; on miss check "content sha == legacy key" (legacy trust file): on match,
 * migrate to this path as `{scripts:true, network:false}` and persist. A migration write failure doesn't
 * block the read — the grant value is already computed, and reading the legacy key next time retries
 * (idempotent).
 */
export const readDocGrant = async (
  input: { readonly target: ResolvedTarget; readonly bytes: Uint8Array },
  deps: PatchDeps,
): Promise<DocGrant> => {
  const table = await tableOf(deps, trustPathOf(input.target.storeDir));
  const direct = table.grants[input.target.relative];
  if (direct !== undefined) return direct;
  if (table.legacy[sha256Hex(input.bytes)] !== "local") return DENIED;
  await persistMigration(input, deps).catch(() => undefined);
  return { scripts: true, network: false };
};

/** Read-modify-write must run entirely inside the lock: merging outside the lock would lose grants just written by other documents (or another process). */
export const writeDocGrant = async (
  input: { readonly target: ResolvedTarget; readonly grant: DocGrant },
  deps: PatchDeps,
  options: PatchOptions = {},
): Promise<void> => {
  const path = trustPathOf(input.target.storeDir);
  await runLocked({ lockPath: trustLockOf(input.target.storeDir) }, deps, options, async () => {
    const table = await tableOf(deps, path);
    table.grants[input.target.relative] = input.grant;
    await mkdirOrFail(deps, input.target.storeDir);
    await writeAtomic(
      {
        path,
        workspace: input.target.workspace,
        data: encodeUtf8(serializeTable(table)),
      },
      deps,
    );
  });
};

/**
 * Partial grant write where the merge base is read inside the lock: a caller
 * merging outside could only see a stale record once a parallel write —
 * another process, or an alias docId past the per-doc request queue —
 * commits first. The base honors a pending legacy sha grant just like
 * readDocGrant does, so a patch cannot silently drop an unmigrated scripts
 * grant. Returns the merged grant so callers skip a second read.
 */
export const patchDocGrant = async (
  input: {
    readonly target: ResolvedTarget;
    readonly patch: DocGrantPatch;
    readonly bytes: Uint8Array;
  },
  deps: PatchDeps,
  options: PatchOptions = {},
): Promise<DocGrant> => {
  const path = trustPathOf(input.target.storeDir);
  return await runLocked(
    { lockPath: trustLockOf(input.target.storeDir) },
    deps,
    options,
    async () => {
      const table = await tableOf(deps, path);
      const current: DocGrant =
        table.grants[input.target.relative] ??
        (table.legacy[sha256Hex(input.bytes)] === "local"
          ? { scripts: true, network: false }
          : DENIED);
      const merged: DocGrant = {
        scripts: input.patch.scripts ?? current.scripts,
        network: input.patch.network ?? current.network,
      };
      table.grants[input.target.relative] = merged;
      await mkdirOrFail(deps, input.target.storeDir);
      await writeAtomic(
        {
          path,
          workspace: input.target.workspace,
          data: encodeUtf8(serializeTable(table)),
        },
        deps,
      );
      return merged;
    },
  );
};

// ---- Global defaults: `<home>/.hreader/permissions.json`, home injected by the caller ----

const SETTINGS_DIR = ".hreader";
const SETTINGS_FILE = "permissions.json";
const SETTINGS_LOCK = "settings.lock";

export const settingsPathOf = (home: string): string => join(home, SETTINGS_DIR, SETTINGS_FILE);
const settingsLockOf = (home: string): string => join(home, SETTINGS_DIR, "locks", SETTINGS_LOCK);

const DEFAULT_MODES: GlobalModes = { scripts: "per-doc", network: "per-doc" };

const isMode = (value: unknown): value is PermissionMode =>
  value === "allow" || value === "deny" || value === "per-doc";

/** Each field falls back independently: one broken dimension doesn't take the other down with it. */
const modesOf = (parsed: unknown): GlobalModes => {
  if (typeof parsed !== "object" || parsed === null) return DEFAULT_MODES;
  const scripts: unknown = Reflect.get(parsed, "scripts");
  const network: unknown = Reflect.get(parsed, "network");
  return {
    scripts: isMode(scripts) ? scripts : "per-doc",
    network: isMode(network) ? network : "per-doc",
  };
};

/** Missing/corrupt/read-failure all fall back to double `per-doc`: the global level is a convenience facility, not the foundation of the safety gate. */
export const readGlobalModes = async (home: string, deps: PatchDeps): Promise<GlobalModes> => {
  const path = settingsPathOf(home);
  try {
    return modesOf(JSON.parse(decodeUtf8(await deps.fs.readFile(path), path)));
  } catch {
    return DEFAULT_MODES;
  }
};

/**
 * Partial update: given dimensions overwrite, ungiven ones keep current values; failure to write throws
 * (the caller translates 500 into a readable error; the service itself is unaffected). `workspace` receives
 * the real-ized `home` — `.hreader` sits under home, so the atomic write's "parent must not escape"
 * re-check runs as usual.
 */
export const writeGlobalModes = async (
  input: { readonly home: string; readonly modes: GlobalModesPatch },
  deps: PatchDeps,
  options: PatchOptions = {},
): Promise<GlobalModes> => {
  const path = settingsPathOf(input.home);
  let workspace: string;
  try {
    workspace = await deps.fs.realpath(input.home);
  } catch (error: unknown) {
    throw failureOf("解析用户配置根", input.home, error);
  }
  return await runLocked({ lockPath: settingsLockOf(input.home) }, deps, options, async () => {
    const current = await readGlobalModes(input.home, deps);
    const next: GlobalModes = {
      scripts: input.modes.scripts ?? current.scripts,
      network: input.modes.network ?? current.network,
    };
    await mkdirOrFail(deps, dirname(path));
    await writeAtomic({ path, workspace, data: encodeUtf8(JSON.stringify(next)) }, deps);
    return next;
  });
};
