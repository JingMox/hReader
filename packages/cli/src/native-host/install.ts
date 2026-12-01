// This layer: `hr install-browser-host` — write the Chrome/Edge native-host
// manifest, the tiny launcher script it points at, and (on Windows) the HKCU
// registry default value. Every write is anchored at the injected home, so a
// test with a temp home can verify the whole install shape without ever
// touching the real `~` or the real browser directories.

import { join } from "node:path";

import { HrError, type FileSystem } from "@hreader/core";

import { hostConfigPathOf, loadHostConfig, type HostWorkspace } from "./config";
import { EXTENSION_ORIGIN } from "./extension-id";

const HOST_NAME = "app.hreader.capture";
export const MANIFEST_FILE = `${HOST_NAME}.json`;

export type BrowserKind = "chrome" | "edge";

/** Injectable process seams: file ops go through the core FileSystem port; chmod and reg.exe arrive as runners (argv only, never a shell). */
export interface InstallDeps {
  readonly fs: FileSystem;
  /** POSIX launcher needs +x; on Windows a no-op is legitimate. */
  readonly chmod: (path: string, mode: number) => Promise<void>;
  /** `reg.exe add …` argv runner — injected in tests, never invoked off win32 by the caller anyway. */
  readonly regAdd: (argv: readonly string[]) => Promise<void>;
  /** `reg.exe delete …` argv runner. */
  readonly regDelete: (argv: readonly string[]) => Promise<void>;
  /** `reg.exe query …` argv runner resolving stdout text — the win32 manifest lookup for `--status` (POSIX never calls it). */
  readonly regQuery: (argv: readonly string[]) => Promise<string>;
}

export interface InstallInput {
  readonly home: string;
  readonly platform: string;
  /** Absolute node binary (`process.execPath` at the boundary). */
  readonly execPath: string;
  /** Absolute path of the CLI entry the launcher should exec. */
  readonly cliEntry: string;
  readonly browsers: readonly BrowserKind[];
}

export interface InstallResult {
  /** Every file the install wrote (manifest copies + launcher), absolute. */
  readonly files: readonly string[];
  /** HKCU keys written (win32 only). */
  readonly registryKeys: readonly string[];
  readonly launcher: string;
}

const isWindows = (platform: string): boolean => platform === "win32";

/**
 * POSIX single-quote: the only safe way to embed ANY path (spaces, quotes, `$`,
 * backslashes all survive verbatim) — the classic `'a'"'"'b'` splice for an
 * embedded quote.
 */
const shQuote = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;

/**
 * `.cmd` quoting: `%` must double inside a batch file (it expands even inside
 * double quotes); `"` can't appear in a Windows path so wrapping is enough.
 */
const cmdQuote = (value: string): string => `"${value.replaceAll("%", "%%")}"`;

const launcherName = (platform: string): string =>
  isWindows(platform) ? "hr-native-host.cmd" : "hr-native-host.sh";

/** `.ts` entries (a dev checkout) need node's type-stripping flag; the bundled `dist/cli.mjs` does not. */
const nodeArgs = (cliEntry: string): readonly string[] =>
  cliEntry.endsWith(".ts") ? ["--experimental-strip-types"] : [];

const launcherSh = (input: InstallInput): string =>
  [
    "#!/bin/sh",
    "# Written by `hr install-browser-host`; remove with `hr install-browser-host --uninstall`.",
    `exec ${[shQuote(input.execPath), ...nodeArgs(input.cliEntry).map(shQuote), shQuote(input.cliEntry), "native-host", '"$@"'].join(" ")}`,
    "",
  ].join("\n");

const launcherCmd = (input: InstallInput): string =>
  [
    "@echo off",
    "rem Written by `hr install-browser-host`; remove with `hr install-browser-host --uninstall`.",
    `${cmdQuote(input.execPath)} ${[...nodeArgs(input.cliEntry).map(cmdQuote), cmdQuote(input.cliEntry)].join(" ")} native-host %*`,
    "",
  ].join("\r\n");

const manifestJson = (launcher: string): Uint8Array =>
  new TextEncoder().encode(
    `${JSON.stringify(
      {
        name: HOST_NAME,
        description: "hReader capture host",
        path: launcher,
        type: "stdio",
        allowed_origins: [EXTENSION_ORIGIN],
      },
      null,
      2,
    )}\n`,
  );

/** Where each browser looks for the manifest; win32 parks it under the hReader config dir because the registry (not a dir scan) points at it. */
const manifestDirs = (home: string, platform: string, browser: BrowserKind): string => {
  if (isWindows(platform)) return join(home, ".hreader", "native-host");
  if (platform === "darwin") {
    return join(
      home,
      "Library",
      "Application Support",
      browser === "chrome" ? "Google/Chrome" : "Microsoft Edge",
      "NativeMessagingHosts",
    );
  }
  return join(
    home,
    ".config",
    browser === "chrome" ? "google-chrome" : "microsoft-edge",
    "NativeMessagingHosts",
  );
};

const registryKey = (browser: BrowserKind): string =>
  browser === "chrome"
    ? `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`
    : `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`;

const hostDir = (home: string): string => join(home, ".hreader", "native-host");

const unlinkQuiet = async (fsApi: FileSystem, path: string): Promise<void> => {
  try {
    await fsApi.unlink(path);
  } catch {
    // Already absent — uninstall stays idempotent.
  }
};

const rmdirQuiet = async (fsApi: FileSystem, path: string): Promise<void> => {
  try {
    await fsApi.rmdir(path);
  } catch {
    // Shared or non-empty: the dir itself isn't ours to remove.
  }
};

export const installBrowserHost = async (
  input: InstallInput,
  deps: InstallDeps,
): Promise<InstallResult> => {
  const dir = hostDir(input.home);
  const launcher = join(dir, launcherName(input.platform));
  const files: string[] = [];
  await deps.fs.mkdir(dir);
  await deps.fs.writeFileAtomic(
    launcher,
    new TextEncoder().encode(isWindows(input.platform) ? launcherCmd(input) : launcherSh(input)),
  );
  files.push(launcher);
  if (!isWindows(input.platform)) await deps.chmod(launcher, 0o755);
  const registryKeys: string[] = [];
  for (const browser of input.browsers) {
    const manifestDir = manifestDirs(input.home, input.platform, browser);
    const manifestPath = join(manifestDir, MANIFEST_FILE);
    await deps.fs.mkdir(manifestDir);
    await deps.fs.writeFileAtomic(manifestPath, manifestJson(launcher));
    files.push(manifestPath);
    if (isWindows(input.platform)) {
      const key = registryKey(browser);
      await deps.regAdd(["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"]);
      registryKeys.push(key);
    }
  }
  return { files, registryKeys, launcher };
};

/**
 * Recompute the exact install set and remove it: both launcher spellings plus
 * every browser manifest, then the registry keys on win32, then the (now
 * usually empty) host dir. Removing a name we never wrote is harmless — the
 * unlink is ENOENT-tolerant.
 */
export const uninstallBrowserHost = async (
  input: Pick<InstallInput, "home" | "platform" | "browsers">,
  deps: Pick<InstallDeps, "fs" | "regDelete">,
): Promise<InstallResult> => {
  const dir = hostDir(input.home);
  const files: string[] = [];
  for (const name of ["hr-native-host.sh", "hr-native-host.cmd"]) {
    const path = join(dir, name);
    await unlinkQuiet(deps.fs, path);
    files.push(path);
  }
  const registryKeys: string[] = [];
  for (const browser of input.browsers) {
    const manifestPath = join(manifestDirs(input.home, input.platform, browser), MANIFEST_FILE);
    await unlinkQuiet(deps.fs, manifestPath);
    files.push(manifestPath);
    if (isWindows(input.platform)) {
      const key = registryKey(browser);
      await deps.regDelete(["delete", key, "/f"]);
      registryKeys.push(key);
    }
  }
  await rmdirQuiet(deps.fs, dir);
  return { files, registryKeys, launcher: join(dir, launcherName(input.platform)) };
};

export const browsersOf = (browser: string): readonly BrowserKind[] => {
  if (browser === "chrome") return ["chrome"];
  if (browser === "edge") return ["edge"];
  if (browser === "all") return ["chrome", "edge"];
  throw new HrError("invalid_input", `--browser 必须是 chrome | edge | all，收到：${browser}`);
};

/** One browser's install state for `--status`. */
export interface BrowserStatus {
  /** Manifest exists at the installer's own location AND pins the built-in extension origin. */
  readonly installed: boolean;
  /** The manifest's `path` names an existing executable launcher. */
  readonly launcherOk: boolean;
}

/** The `--status` report: ids and labels only — a host path in here would leak through `--json` consumers. */
export interface BrowserHostStatus {
  readonly browsers: { readonly chrome: BrowserStatus; readonly edge: BrowserStatus };
  readonly workspaces: readonly { readonly id: string; readonly label: string }[];
  readonly defaultWorkspaceId: string | null;
  /** absent (`missing`) vs present-but-unreadable-by-the-loader (`invalid`). */
  readonly registry: "ok" | "missing" | "invalid";
  /** Whether `input.workspace`'s real path is a registry entry — computed here because host paths never leave the report. */
  readonly workspaceRegistered: boolean;
}

/**
 * Where the status probe looks for each browser's manifest: POSIX reads the
 * per-browser dir the installer wrote; win32 asks HKCU through the injected
 * `reg query` seam (the registry default value — not a dir scan — is what
 * points at the manifest there). `undefined` = the probe can't locate one —
 * reported as not installed, never as an error.
 */
const manifestPathOf = async (
  home: string,
  platform: string,
  browser: BrowserKind,
  deps: Pick<InstallDeps, "regQuery">,
): Promise<string | undefined> => {
  if (!isWindows(platform)) {
    return join(manifestDirs(home, platform, browser), MANIFEST_FILE);
  }
  let out: string;
  try {
    out = await deps.regQuery(["query", registryKey(browser), "/ve"]);
  } catch {
    return undefined;
  }
  for (const line of out.split(/\r?\n/u)) {
    // `    (默认)    REG_SZ    <path>` — the manifest path is the tail after the type column.
    const tail = /REG_SZ\s+(.+?)\s*$/u.exec(line);
    if (tail?.[1] !== undefined) return tail[1];
  }
  return undefined;
};

/** Manifest bytes → parsed JSON; unreadable or non-JSON bytes both mean the origins check below fails closed. */
const readManifest = async (fsApi: FileSystem, path: string | undefined): Promise<unknown> => {
  if (path === undefined) return undefined;
  try {
    return JSON.parse(new TextDecoder().decode(await fsApi.readFile(path)));
  } catch {
    return undefined;
  }
};

/** `installed` per the contract: a manifest is only ours when `allowed_origins` pins the built-in extension origin. */
const manifestInstalled = (manifest: unknown): boolean => {
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return false;
  const origins = (manifest as Readonly<Record<string, unknown>>)["allowed_origins"];
  return Array.isArray(origins) && origins.some((origin) => origin === EXTENSION_ORIGIN);
};

/**
 * `launcherOk`: the manifest's `path` names a regular, non-symlink file, with
 * the POSIX exec bit checked only when the fs reports a mode (win32 launchers
 * are `.cmd` — no exec-bit concept).
 */
const launcherOkOf = async (
  fsApi: FileSystem,
  platform: string,
  manifest: unknown,
): Promise<boolean> => {
  const path =
    typeof manifest === "object" && manifest !== null && !Array.isArray(manifest)
      ? (manifest as Readonly<Record<string, unknown>>)["path"]
      : undefined;
  if (typeof path !== "string" || path === "") return false;
  let stat: Awaited<ReturnType<FileSystem["lstat"]>>;
  try {
    stat = await fsApi.lstat(path);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  if (!isWindows(platform) && stat.mode !== undefined && (stat.mode & 0o111) === 0) return false;
  return true;
};

/**
 * Is `workspace` (the caller's cwd) one of the registered roots? The config
 * stores each root's realpath at add time, so compare realpath to realpath —
 * a different folder that merely shares the basename stays unregistered. A
 * workspace that cannot be resolved answers `false`: status never throws.
 */
const workspaceRegisteredOf = async (
  workspaces: readonly HostWorkspace[],
  workspace: string | undefined,
  fsApi: FileSystem,
): Promise<boolean> => {
  if (workspace === undefined) return false;
  let real: string;
  try {
    real = await fsApi.realpath(workspace);
  } catch {
    return false;
  }
  return workspaces.some((entry) => entry.path === real);
};

const registryStatusOf = async (
  home: string,
  platform: string,
  fsApi: FileSystem,
  workspace: string | undefined,
): Promise<
  Pick<BrowserHostStatus, "workspaces" | "defaultWorkspaceId" | "registry" | "workspaceRegistered">
> => {
  try {
    await fsApi.lstat(hostConfigPathOf(home));
  } catch {
    return {
      registry: "missing",
      workspaces: [],
      defaultWorkspaceId: null,
      workspaceRegistered: false,
    };
  }
  try {
    const config = await loadHostConfig(home, fsApi, { platform });
    return {
      registry: "ok",
      workspaces: config.workspaces.map((entry) => ({
        id: entry.id,
        label: entry.label,
      })),
      defaultWorkspaceId: config.defaultWorkspaceId ?? null,
      workspaceRegistered: await workspaceRegisteredOf(config.workspaces, workspace, fsApi),
    };
  } catch {
    // Present but unreadable to the loader (corrupt, symlinked, dangerous keys, wrong owner/mode): "invalid".
    return {
      registry: "invalid",
      workspaces: [],
      defaultWorkspaceId: null,
      workspaceRegistered: false,
    };
  }
};

/**
 * The read-only `--status` probe: reports BOTH browsers unconditionally (a
 * half-installed pair shows as chrome:ok / edge:not-installed) plus the
 * registry's three states. Every lookup failure folds into the report —
 * status never throws, because the desktop shell diffs this to decide which
 * button to offer.
 */
export const browserHostStatus = async (
  input: Pick<InstallInput, "home" | "platform"> & { readonly workspace?: string | undefined },
  deps: Pick<InstallDeps, "fs" | "regQuery">,
): Promise<BrowserHostStatus> => {
  const statusOf = async (browser: BrowserKind): Promise<BrowserStatus> => {
    const manifest = await readManifest(
      deps.fs,
      await manifestPathOf(input.home, input.platform, browser, deps),
    );
    return {
      installed: manifestInstalled(manifest),
      launcherOk: await launcherOkOf(deps.fs, input.platform, manifest),
    };
  };
  const [chrome, edge, registry] = await Promise.all([
    statusOf("chrome"),
    statusOf("edge"),
    registryStatusOf(input.home, input.platform, deps.fs, input.workspace),
  ]);
  return { browsers: { chrome, edge }, ...registry };
};
