// This layer: `hr install-browser-host` — write the Chrome/Edge native-host
// manifest, the tiny launcher script it points at, and (on Windows) the HKCU
// registry default value. Every write is anchored at the injected home, so a
// test with a temp home can verify the whole install shape without ever
// touching the real `~` or the real browser directories.

import { join } from "node:path";

import { HrError, type FileSystem } from "@hreader/core";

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
