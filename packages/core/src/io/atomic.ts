// This layer: the domain orchestration of atomic writes (writable bit, in-workspace re-check, target not a link, stale-tmp reclamation) plus reclamation by ownership;
// the generic `tmp → fsync → reuse permission bits → rename` section is delegated to `FileSystem.writeFileAtomic`; no content validation.

import { basename, dirname, join } from "node:path";

import { HrError } from "../hr-error";
import { failureOf, ioFailure, unlinkQuiet } from "./errors";
import { isInsideOrSelf } from "./paths";
import type { PatchDeps } from "./ports";
import { isProcessAlive } from "./process";

/** Legacy tmp prefix (`.hr-tmp.<pid>.<nonce>.<name>`): the server filters watch noise by it, and old leftovers are identified by it. */
export const TMP_PREFIX = ".hr-tmp.";

const TMP_STALE_MS = 5 * 60_000;

const TMP_PATTERN = /^\.hr-tmp\.(\d+)\.([0-9a-f]+)\./u;

/**
 * write-file-atomic's crash residue is `<target name>.<decimal digits>`: the digit segment requires 6+
 * digits, so user files like `report.html.2024` aren't mistaken for tmp.
 */
const RESIDUE_SUFFIX = /\.\d{6,}$/u;

/** For watch-noise filtering: not bound to a target name, only the ending shape is checked — same accounting as leftover reclamation. */
export const isTmpFileName = (name: string): boolean =>
  name.startsWith(TMP_PREFIX) || RESIDUE_SUFFIX.test(name);

const isResidueName = (name: string, targetName: string): boolean =>
  name.startsWith(`${targetName}.`) && RESIDUE_SUFFIX.test(name.slice(targetName.length));

const pidOfTmp = (name: string): number | undefined => {
  const matched = TMP_PATTERN.exec(name);
  return matched === null ? undefined : Number(matched[1]);
};

const statQuiet = async (
  deps: PatchDeps,
  path: string,
): Promise<{ alive: boolean; age: number }> => {
  try {
    const stat = await deps.fs.lstat(path);
    return { alive: true, age: deps.clock.now().getTime() - stat.mtimeMs };
  } catch {
    return { alive: false, age: 0 };
  }
};

/**
 * Legacy format: the name carries a pid; only touch ones whose "pid is dead or older than 5min" — never a
 * blanket prefix sweep. The new format (`<target>.<digits>`) carries no ownership info, so it can only relax
 * to "reclaim when old enough".
 */
const isRemovableTmp = async (
  deps: PatchDeps,
  dir: string,
  name: string,
  targetName: string,
): Promise<boolean> => {
  const pid = pidOfTmp(name);
  if (pid === undefined && !isResidueName(name, targetName)) return false;
  const stat = await statQuiet(deps, join(dir, name));
  if (!stat.alive) return false;
  if (pid !== undefined) return !isProcessAlive(pid) || stat.age > TMP_STALE_MS;
  return stat.age > TMP_STALE_MS;
};

export const removeStaleTmp = async (
  deps: PatchDeps,
  dir: string,
  targetName: string,
): Promise<void> => {
  const names = await deps.fs.readdir(dir);
  for (const name of names) {
    if (await isRemovableTmp(deps, dir, name, targetName)) {
      await unlinkQuiet(deps.fs, join(dir, name));
    }
  }
};

/** Re-check the parent's real path once before writing tmp and once before landing; stop if the parent was swapped for an external link mid-way. */
export const assertParentInside = async (
  deps: PatchDeps,
  dir: string,
  workspace: string,
): Promise<void> => {
  let real: string;
  try {
    real = await deps.fs.realpath(dir);
  } catch (error: unknown) {
    // fail-closed: if it can't be resolved, there's no proof the landing point is still inside the workspace — treat it as escape and refuse.
    throw new HrError("path_outside_workspace", `父目录已无法解析，拒绝写入：${dir}`, {
      cause: error,
      paths: [dir],
    });
  }
  if (!isInsideOrSelf(workspace, real)) {
    throw new HrError("path_outside_workspace", `父目录真实路径已跑出 workspace：${real}`, {
      paths: [real],
    });
  }
};

const assertTargetNotLink = async (deps: PatchDeps, path: string): Promise<void> => {
  try {
    const stat = await deps.fs.lstat(path);
    if (stat.isSymbolicLink()) {
      throw new HrError(
        "path_outside_workspace",
        `rename 目标已变成符号链接，拒绝写入：${path}`,
        { paths: [path] },
      );
    }
  } catch (error: unknown) {
    if (error instanceof HrError) throw error;
    // Target not existing (ENOENT) is the normal path: writing the file creates it.
  }
};

interface AtomicInput {
  readonly path: string;
  readonly workspace: string;
  readonly data: Uint8Array;
}

const OWNER_WRITE = 0o200;

/** The mode when the target already exists; `undefined` = doesn't exist (newly created, permissions left to umask). */
const targetModeOf = async (deps: PatchDeps, path: string): Promise<number | undefined> => {
  try {
    return (await deps.fs.lstat(path)).mode;
  } catch {
    // Only "doesn't exist" counts as new; other failures surface with accurate messages at write/rename — don't pre-judge them here.
    return undefined;
  }
};

/**
 * Temp-file + rename bypasses the target's own read-only bit: a 444 file still gets rewritten, while the
 * user thought read-only made it safe. Only block "owner write bit = 0", ignoring group/other — that's an
 * established shared-directory convention this layer shouldn't reinterpret.
 */
const assertWritable = (path: string, mode: number | undefined): void => {
  if (mode === undefined || (mode & OWNER_WRITE) !== 0) return;
  throw new HrError("io_failure", `文件是只读的，拒绝改写：${path}（先 chmod +w ${path}）`, {
    paths: [path],
  });
};

/**
 * Order is the guarantee: refuse read-only/escape first, then clean stale leftovers of the same file, and
 * finally compress both re-checks to just before the landing call. Landing itself (tmp + fsync + permission
 * reuse + rename + cleanup) is done by the port in one shot; on mid-way failure it cleans tmp and throws a
 * system error, which is uniformly translated to `io_failure` here.
 */
export const writeAtomic = async (input: AtomicInput, deps: PatchDeps): Promise<void> => {
  const dir = dirname(input.path);
  const mode = await targetModeOf(deps, input.path);
  try {
    assertWritable(input.path, mode);
    await assertParentInside(deps, dir, input.workspace);
    await removeStaleTmp(deps, dir, basename(input.path));
    await assertTargetNotLink(deps, input.path);
    await assertParentInside(deps, dir, input.workspace);
    await deps.fs.writeFileAtomic(input.path, input.data);
  } catch (error: unknown) {
    throw error instanceof HrError ? error : ioFailure("原子写", input.path, error);
  }
};

/** Directory-creation failure reports with the same accounting as file writes. */
export const mkdirOrFail = async (deps: PatchDeps, path: string): Promise<void> => {
  try {
    await deps.fs.mkdir(path);
  } catch (error: unknown) {
    throw failureOf("建目录", path, error);
  }
};
