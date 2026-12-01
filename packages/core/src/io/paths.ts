// This layer: resolving (workspace, file) into a real path inside the workspace (lexical + realpath double validation); doesn't read or write content.

import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { HrError } from "../hr-error";
import { sha1Hex } from "./digest";
import { codeOf, failureOf } from "./errors";
import type { FileStat, FileSystem } from "./ports";

/** hreader's own storage root: history / locks live inside, and it itself can't be patched. */
const STORE_DIR = ".hreader";

export interface ResolvedTarget {
  /** The symlink-dereferenced path; all subsequent reads and writes use it. */
  readonly realPath: string;
  /** Forward-slash path relative to workspace: both history directory names and lock file names derive from it. */
  readonly relative: string;
  /** The workspace's real path: atomic writes re-check the parent directory against it before every landing. */
  readonly workspace: string;
  readonly storeDir: string;
  /** This file's lock-file path: the orchestration layer locks on it; lock granularity is "one file". */
  readonly lockPath: string;
}

const outside = (reason: string, file: string): HrError =>
  new HrError("path_outside_workspace", `${reason}：${file}`, { paths: [file] });

/** The boundary check is pure string arithmetic: only "strictly under base" counts; base itself doesn't. */
export const isInside = (base: string, candidate: string): boolean => {
  const rel = relative(base, candidate);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** Directory re-check must allow "is the workspace itself" (a file directly at root has a parent equal to workspace). */
export const isInsideOrSelf = (base: string, candidate: string): boolean =>
  candidate === base || isInside(base, candidate);

/** Any fs-call failure lands on a frozen error code: keeping it in one catch means the test covering it covers every call site. */
const callOf = async <T>(action: string, path: string, op: () => Promise<T>): Promise<T> => {
  try {
    return await op();
  } catch (error: unknown) {
    throw failureOf(action, path, error);
  }
};

const realpathOf = (fsApi: FileSystem, path: string): Promise<string> =>
  callOf("realpath", path, () => fsApi.realpath(path));

const statOf = (fsApi: FileSystem, path: string): Promise<FileStat> =>
  callOf("lstat", path, () => fsApi.lstat(path));

const storeErrorOf = (relativePath: string, file: string): HrError | undefined => {
  if (relativePath === STORE_DIR || relativePath.startsWith(`${STORE_DIR}/`)) {
    return outside("`.hreader/**` 是 hreader 自己的存储目录，不可 patch", file);
  }
  return undefined;
};

/**
 * The two validations each stop one class of escape: lexical stops `..`/absolute paths (must hold even when
 * the file doesn't exist), realpath stops "parent directory is a symlink pointing outside the workspace"
 * (lexically invisible). This is only the first pass; the two re-checks before landing are in `atomic.ts`.
 *
 * `file` is also `serve`'s docId, the path parameter of `/api/doc/:docId/*`: these three rules are its
 * entire legal surface (not a workspace absolute path, no `..` escape, not inside `.hreader/**`); `a.html`
 * in a flat directory is legal — "at least two directory levels" isn't required.
 */
export const resolveTarget = async (
  input: { readonly workspace: string; readonly file: string },
  fsApi: FileSystem,
): Promise<ResolvedTarget> => {
  // NUL never passes any fs call anyway (ERR_INVALID_ARG_VALUE isn't an HrError and would fall through to 500):
  // Reject bad input before touching disk. Shares the lexical gates with `resolveNewTarget` — see `lexicalTargetOf`.
  const { workspaceAbs, lexical } = lexicalTargetOf(input);
  const workspaceReal = await realpathOf(fsApi, workspaceAbs);
  const realPath = await realpathOf(fsApi, lexical);
  if (!isInside(workspaceReal, realPath)) throw outside("真实路径落在 workspace 外", input.file);
  const relativePath = relative(workspaceReal, realPath).split(sep).join("/");
  const storeError = storeErrorOf(relativePath, input.file);
  if (storeError !== undefined) throw storeError;
  const stat = await statOf(fsApi, realPath);
  if (!stat.isFile()) {
    throw new HrError("not_a_file", `不是普通文件：${input.file}`, { paths: [input.file] });
  }
  const storeDir = join(workspaceReal, STORE_DIR);
  const key = sha1Hex(relativePath);
  return {
    realPath,
    relative: relativePath,
    workspace: workspaceReal,
    storeDir,
    lockPath: join(storeDir, "locks", `${key}.lock`),
  };
};

export const historyDirOf = (target: ResolvedTarget): string =>
  join(target.storeDir, "history", sha1Hex(target.relative));

export interface ResolvedNewTarget {
  /** Landing path: realpath of the nearest existing ancestor plus the not-yet-existing tail. Used for both writing and ownership checks. */
  readonly absolute: string;
  /** Forward-slash path relative to the real workspace root. */
  readonly relative: string;
  /** The workspace's real path. */
  readonly workspace: string;
  /** Same lock key `resolveTarget` mints for an existing file — a create serializes against patches on the path it claims. */
  readonly lockPath: string;
}

/**
 * The target may not exist yet: walk realpath up level by level to the nearest existing ancestor;
 * the root always resolves, so the loop only exits via return.
 * Must call bare `fsApi.realpath`: `realpathOf`'s wrapper already translates ENOENT into `not_a_file`,
 * leaving no "missing" signal to walk on — the raw code is the fallback trigger.
 */
export const realpathOfAncestor = async (
  fsApi: FileSystem,
  candidate: string,
): Promise<{ readonly real: string; readonly tail: readonly string[] }> => {
  const tail: string[] = [];
  for (;;) {
    try {
      return { real: await fsApi.realpath(candidate), tail };
    } catch (error: unknown) {
      const code = codeOf(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw failureOf("realpath", candidate, error);
      }
      const parent = dirname(candidate);
      tail.unshift(candidate.slice(parent.length + 1));
      candidate = parent;
    }
  }
};

const lexicalTargetOf = (input: {
  readonly workspace: string;
  readonly file: string;
}): { readonly workspaceAbs: string; readonly lexical: string } => {
  if (!isAbsolute(input.workspace)) {
    throw new HrError("invalid_input", `workspace 必须是绝对路径：${input.workspace}`, {
      paths: [input.workspace],
    });
  }
  if (input.file.length === 0) throw new HrError("not_a_file", "file 不能为空");
  if (input.file.includes("\0")) throw new HrError("invalid_request", "file 不能含 NUL 字节");
  if (isAbsolute(input.file)) throw outside("不接受绝对路径", input.file);
  const workspaceAbs = resolve(input.workspace);
  const lexical = resolve(workspaceAbs, input.file);
  if (!isInside(workspaceAbs, lexical)) {
    throw new HrError(
      "path_outside_workspace",
      `\`file\` 逃出了 workspace：${lexical}（workspace 是 ${workspaceAbs}；先 cd 到文档所在目录，或用 --workspace <dir>）`,
      { paths: [lexical, workspaceAbs] },
    );
  }
  return { workspaceAbs, lexical };
};

/**
 * `resolveTarget`'s create variant: same lexical gates (relative path, NUL, `..`, `.hreader/**`),
 * but the target need not exist — the boundary check lands on the **nearest existing ancestor**:
 * when the target exists its own realpath is compared (must be strictly inside the workspace);
 * when it does not, the ancestor is compared (the ancestor may be the workspace itself). Symlink escapes are still caught.
 */
export const resolveNewTarget = async (
  input: { readonly workspace: string; readonly file: string },
  fsApi: FileSystem,
): Promise<ResolvedNewTarget> => {
  const { workspaceAbs, lexical } = lexicalTargetOf(input);
  const workspaceReal = await realpathOf(fsApi, workspaceAbs);
  const ancestor = await realpathOfAncestor(fsApi, lexical);
  if (!isInsideOrSelf(workspaceReal, ancestor.real)) {
    throw outside("真实路径落在 workspace 外", input.file);
  }
  const absolute = join(ancestor.real, ...ancestor.tail);
  const relativePath = relative(workspaceReal, absolute).split(sep).join("/");
  const storeError = storeErrorOf(relativePath, input.file);
  if (storeError !== undefined) throw storeError;
  const lockPath = join(workspaceReal, STORE_DIR, "locks", `${sha1Hex(relativePath)}.lock`);
  return { absolute, relative: relativePath, workspace: workspaceReal, lockPath };
};
