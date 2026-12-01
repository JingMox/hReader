// This layer: `~/.hreader/browser-host.json` — the registry of workspaces the
// extension may capture into, written only by `hr install-browser-host` (the
// extension itself can never write it). A missing/corrupt/prototype-keyed/
// symlinked config fails closed as `not_configured`: the host then answers
// every request with that code instead of guessing at a workspace.

import { dirname, isAbsolute, join } from "node:path";

import { HrError, slugOf, type FileStat, type FileSystem } from "@hreader/core";

import { EXTENSION_ORIGIN } from "./extension-id";

const HOST_CONFIG_VERSION = 1;

/** One capture destination the operator opted in. `path` is absolute and was realpath'd at add time. */
export interface HostWorkspace {
  readonly id: string;
  readonly path: string;
  /** realpath recorded at registration — a capture refuses when the live realpath drifts (ancestor swap, repointed link). */
  readonly realPath: string;
  readonly label: string;
}

export interface HostConfig {
  readonly version: 1;
  readonly workspaces: readonly HostWorkspace[];
  readonly defaultWorkspaceId?: string;
  /** Dev override: extra `chrome-extension://<dev-id>/` origins; absent = only the built-in id. */
  readonly allowedOrigins?: readonly string[];
}

export const hostConfigPathOf = (home: string): string =>
  join(home, ".hreader", "browser-host.json");

const notConfigured = (why: string): HrError =>
  new HrError("not_configured", `宿主配置不可用（${why}）：先跑 hr install-browser-host`);

/** Same key set the meta store treats as hostile: only own keys count — JSON.parse mints `__proto__` as own data. */
const DANGEROUS_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** Iterative own-key scan — recursion would let a deeply nested config blow the stack on this path too. */
const hasDangerousKey = (payload: unknown): boolean => {
  const pending: unknown[] = [payload];
  for (const node of pending) {
    if (Array.isArray(node)) {
      for (const item of node as readonly unknown[]) pending.push(item);
      continue;
    }
    if (typeof node !== "object" || node === null) continue;
    const record = node as Readonly<Record<string, unknown>>;
    for (const key of Object.keys(record)) {
      if (DANGEROUS_KEYS.has(key)) return true;
      pending.push(record[key]);
    }
  }
  return false;
};

const isPlainString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

const isStringList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && (value as readonly unknown[]).every(isPlainString);

const workspaceOf = (entry: unknown): HostWorkspace | undefined => {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
  const record = entry as Readonly<Record<string, unknown>>;
  const { id, path, realPath, label } = record;
  // `path`/`realPath` must be absolute — the add path realpath'd both already; a
  // hand-edited relative path or a missing anchor would silently retarget the
  // capture root (or disable the drift check entirely).
  if (
    !isPlainString(id) ||
    !isPlainString(path) ||
    !isAbsolute(path) ||
    !isPlainString(realPath) ||
    !isAbsolute(realPath) ||
    !isPlainString(label)
  ) {
    return undefined;
  }
  return { id, path, realPath, label };
};

const configOf = (payload: unknown): HostConfig | undefined => {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const record = payload as Readonly<Record<string, unknown>>;
  if (record["version"] !== HOST_CONFIG_VERSION || !Array.isArray(record["workspaces"])) {
    return undefined;
  }
  const workspaces = (record["workspaces"] as readonly unknown[]).map(workspaceOf);
  if (workspaces.some((workspace) => workspace === undefined)) return undefined;
  const { defaultWorkspaceId, allowedOrigins } = record;
  if (defaultWorkspaceId !== undefined && typeof defaultWorkspaceId !== "string") return undefined;
  if (
    defaultWorkspaceId !== undefined &&
    !(workspaces as readonly (HostWorkspace | undefined)[]).some(
      (workspace) => workspace?.id === defaultWorkspaceId,
    )
  ) {
    return undefined;
  }
  if (allowedOrigins !== undefined && !isStringList(allowedOrigins)) return undefined;
  return {
    version: HOST_CONFIG_VERSION,
    workspaces: workspaces as readonly HostWorkspace[],
    ...(defaultWorkspaceId === undefined ? {} : { defaultWorkspaceId }),
    ...(allowedOrigins === undefined ? {} : { allowedOrigins }),
  };
};

const strictDecode = new TextDecoder("utf-8", { fatal: true });

/** What the registry's trust decisions need from the host env — injectable so tests can play Windows/mixed-uid. */
interface HostEnv {
  readonly platform?: string;
  readonly uid?: number;
}

const hostEnvOf = (): { platform: string; uid: number | undefined } => ({
  platform: process.platform,
  /* v8 ignore next -- getuid is absent only where the platform has no uids (win32) */
  uid: typeof process.getuid === "function" ? process.getuid() : undefined,
});

/** The registry grants write access into workspaces — owner-only, always. */
const CONFIG_REQUIRED_MODE = 0o600;

/**
 * Read + validate the config. `not_configured` is the ONLY error this raises —
 * missing file, unreadable bytes, bad JSON, wrong shape, dangerous keys and a
 * symlinked file all collapse to it so the caller's answer is uniform.
 */
export const loadHostConfig = async (
  home: string,
  fsApi: FileSystem,
  env: HostEnv = {},
): Promise<HostConfig> => {
  const { platform, uid } = { ...hostEnvOf(), ...env };
  const path = hostConfigPathOf(home);
  let stat: Awaited<ReturnType<FileSystem["lstat"]>>;
  try {
    stat = await fsApi.lstat(path);
  } catch {
    throw notConfigured("配置文件不存在");
  }
  // A symlinked config means someone redirected where the trust registry is
  // read from — fail closed rather than follow it (same call as the store files).
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw notConfigured("配置文件必须是普通文件（拒绝符号链接）");
  }
  // POSIX mode gate: a group/world-writable registry lets any local user mint a
  // workspace or an allowedOrigin. Skipped on win32 — Node reports synthesized
  // modes (0o666/0o777) there; ACLs, not mode bits, carry the real policy.
  if (platform !== "win32" && stat.mode !== undefined && (stat.mode & 0o022) !== 0) {
    throw notConfigured("配置文件权限必须 0600（拒绝组/他人可写）");
  }
  if (stat.uid !== undefined && uid !== undefined && stat.uid !== uid) {
    throw notConfigured("配置文件属主不是当前用户");
  }
  let text: string;
  try {
    text = strictDecode.decode(await fsApi.readFile(path));
  } catch {
    throw notConfigured("配置文件不是合法 UTF-8 或读不出来");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw notConfigured("配置文件不是合法 JSON");
  }
  if (hasDangerousKey(payload)) throw notConfigured("配置文件含 __proto__ 类键");
  const config = configOf(payload);
  if (config === undefined) throw notConfigured("配置文件结构不合法（version/workspaces）");
  return config;
};

/**
 * The origins the caller argv may claim: the built-in extension id plus any
 * dev-time extras the operator wrote by hand. Always at least the built-in.
 */
export const allowedOriginsOf = (config: HostConfig): readonly string[] =>
  config.allowedOrigins === undefined || config.allowedOrigins.length === 0
    ? [EXTENSION_ORIGIN]
    : [...config.allowedOrigins, EXTENSION_ORIGIN];

/** Pick a workspace by `id` first, then by its registered absolute path; `undefined` = the configured default. */
export const workspaceFor = (
  config: HostConfig,
  field: string | undefined,
): HostWorkspace | undefined => {
  if (field === undefined || field === "") {
    return config.workspaces.find((workspace) => workspace.id === config.defaultWorkspaceId);
  }
  return config.workspaces.find((workspace) => workspace.id === field || workspace.path === field);
};

/**
 * Capture-time re-verification of a registered root: lstat it (a symlink or a
 * non-dir is refused outright — realpath alone would follow a swap), then
 * compare the live realpath against the one recorded at registration so an
 * ancestor swap/repointed link can't retarget the capture. `undefined` = the
 * root still names the same real directory it did at `--workspace` time.
 */
export const workspaceRootError = async (
  workspace: HostWorkspace,
  fsApi: FileSystem,
): Promise<HrError | undefined> => {
  let stat: FileStat;
  try {
    stat = await fsApi.lstat(workspace.path);
  } catch {
    return notConfigured("workspace 路径已不可访问");
  }
  if (stat.isSymbolicLink() || stat.isFile()) {
    return notConfigured("workspace 路径已不是真实目录");
  }
  let real: string;
  try {
    real = await fsApi.realpath(workspace.path);
  } catch {
    return notConfigured("workspace 路径已不可访问");
  }
  return real === workspace.realPath ? undefined : notConfigured("workspace 路径的真实位置已变化");
};

const serializeConfig = (config: HostConfig): Uint8Array =>
  new TextEncoder().encode(`${JSON.stringify(config, null, 2)}\n`);

const saveHostConfig = async (
  home: string,
  config: HostConfig,
  fsApi: FileSystem,
): Promise<void> => {
  const path = hostConfigPathOf(home);
  await fsApi.mkdir(dirname(path));
  await fsApi.writeFileAtomic(path, serializeConfig(config));
  // The registry grants write access into workspaces — pin it to the owner only.
  await fsApi.chmod?.(path, CONFIG_REQUIRED_MODE);
};

/** A workspace id: slug of the dir basename, suffixed `-2`, `-3`, … only when a DIFFERENT path already holds it. */
const workspaceIdOf = (dir: string, existing: readonly HostWorkspace[]): string => {
  const base = dir
    .replaceAll(/[/\\]+$/gu, "")
    .split(/[\\/]/u)
    .filter((part) => part !== "")
    .pop();
  const slug = slugOf(base ?? "ws");
  let candidate = slug;
  for (let suffix = 2; existing.some((w) => w.id === candidate && w.path !== dir); suffix += 1) {
    candidate = `${slug}-${String(suffix)}`;
  }
  return candidate;
};

/** Load-tolerate-add-save: a missing/corrupt registry starts fresh (add repairs it); every other failure propagates. */
const loadOrFresh = async (home: string, fsApi: FileSystem): Promise<HostConfig> => {
  try {
    return await loadHostConfig(home, fsApi);
  } catch {
    return { version: HOST_CONFIG_VERSION, workspaces: [] };
  }
};

interface AddWorkspaceResult {
  readonly entry: HostWorkspace;
  /** `false` when the same path was already registered (the entry is refreshed, id preserved). */
  readonly added: boolean;
}

/**
 * Register (or refresh) a workspace: the path is realpath'd NOW so the config
 * stores the canonical spelling, then upserted by path — re-running
 * `--workspace` on the same dir never mints a second id.
 */
export const addWorkspace = async (
  home: string,
  dir: string,
  fsApi: FileSystem,
): Promise<AddWorkspaceResult> => {
  let real: string;
  try {
    real = await fsApi.realpath(dir);
  } catch (error: unknown) {
    throw new HrError("not_a_file", `--workspace 不存在或无法解析真实路径：${dir}`, {
      cause: error,
      paths: [dir],
    });
  }
  const config = await loadOrFresh(home, fsApi);
  const label =
    real
      .split(/[\\/]/u)
      .filter((part) => part !== "")
      .pop() ?? real;
  const existing = config.workspaces.find((workspace) => workspace.path === real);
  const entry: HostWorkspace = existing ?? {
    id: workspaceIdOf(real, config.workspaces),
    path: real,
    realPath: real,
    label,
  };
  const workspaces = [...config.workspaces.filter((workspace) => workspace.path !== real), entry];
  await saveHostConfig(
    home,
    {
      version: HOST_CONFIG_VERSION,
      workspaces,
      defaultWorkspaceId:
        config.defaultWorkspaceId !== undefined &&
        workspaces.some((workspace) => workspace.id === config.defaultWorkspaceId)
          ? config.defaultWorkspaceId
          : entry.id,
      ...(config.allowedOrigins === undefined ? {} : { allowedOrigins: config.allowedOrigins }),
    },
    fsApi,
  );
  return { entry, added: existing === undefined };
};

/** Remove a registered workspace id; a stale `defaultWorkspaceId` falls through to the next entry (or disappears with the last one). */
export const removeWorkspace = async (
  home: string,
  id: string,
  fsApi: FileSystem,
): Promise<HostWorkspace> => {
  const config = await loadHostConfig(home, fsApi);
  const removed = config.workspaces.find((workspace) => workspace.id === id);
  if (removed === undefined) {
    throw new HrError("not_found", `未登记的工作区 id：${JSON.stringify(id)}`);
  }
  const workspaces = config.workspaces.filter((workspace) => workspace.id !== id);
  const first = workspaces[0];
  await saveHostConfig(
    home,
    {
      version: HOST_CONFIG_VERSION,
      workspaces,
      ...(config.defaultWorkspaceId === id
        ? first === undefined
          ? {}
          : { defaultWorkspaceId: first.id }
        : config.defaultWorkspaceId === undefined
          ? {}
          : { defaultWorkspaceId: config.defaultWorkspaceId }),
      ...(config.allowedOrigins === undefined ? {} : { allowedOrigins: config.allowedOrigins }),
    },
    fsApi,
  );
  return removed;
};
