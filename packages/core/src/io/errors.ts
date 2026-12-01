// This layer: translating system errors into frozen error codes (missing file vs. real failure kept apart, `cause` always preserved),
// plus a delete-port shell wearing the same translation; doesn't change message semantics.

import { HrError } from "../hr-error";
import type { FileSystem } from "./ports";

/**
 * Only take `code` out as-is, no type narrowing: the checks below are all equality against literals, and a
 * non-string is naturally unequal — saving the "not a string" branch that could never be tested.
 */
export const codeOf = (error: unknown): unknown => Reflect.get(Object(error), "code");

/** `ENOENT` means "the input points at the wrong path", everything else is an io failure: the two must carry different codes so tests can tell them apart. */
export const isMissing = (error: unknown): boolean => codeOf(error) === "ENOENT";

/** `EEXIST` is the lock's "held by someone else", not a failure: the caller retries on it. */
export const isExists = (error: unknown): boolean => codeOf(error) === "EEXIST";

/** `EACCES`/`EPERM` is insufficient permission, not broken disk or path: when the user sees internal paths like `.hreader/locks` they must know to fix permissions. */
const isDenied = (error: unknown): boolean =>
  codeOf(error) === "EACCES" || codeOf(error) === "EPERM";

const permissionHint = (error: unknown): string =>
  isDenied(error) ? "（权限不足：给该目录/文件写权限后重试，或先 chmod）" : "";

export const ioFailure = (action: string, path: string, error: unknown): HrError =>
  new HrError("io_failure", `${action}失败：${path}${permissionHint(error)}`, {
    cause: error,
    paths: [path],
  });

/** `ENAMETOOLONG`/`EINVAL` is "invalid name", not disk failure: same accounting as static.ts's BAD_NAME, handled as not_a_file. */
const BAD_NAME = new Set(["ENAMETOOLONG", "EINVAL"]);

/** Missing file/invalid name → `not_a_file` (caller pointed at the wrong path); everything else → `io_failure`. */
export const failureOf = (action: string, path: string, error: unknown): HrError => {
  const code = codeOf(error);
  if (isMissing(error) || (typeof code === "string" && BAD_NAME.has(code))) {
    return new HrError("not_a_file", `${action}时路径不存在：${path}`, {
      cause: error,
      paths: [path],
    });
  }
  return ioFailure(action, path, error);
};

export const unlinkOf = async (fsApi: FileSystem, path: string): Promise<void> => {
  try {
    await fsApi.unlink(path);
  } catch (error: unknown) {
    throw failureOf("删除", path, error);
  }
};

/** For cleanup: an undeletable tmp doesn't mean the original file is bad, so don't rethrow (it would mask the real failure). */
export const unlinkQuiet = async (fsApi: FileSystem, path: string): Promise<void> => {
  try {
    await fsApi.unlink(path);
  } catch {
    // The tmp may never have been created; the original file is unaffected at this point — the error is thrown by the call site.
  }
};

/** Same cleanup contract as `unlinkQuiet`, for the dirs a failed call created: an ENOTEMPTY just means something else put content there — leave it alone. */
export const rmdirQuiet = async (fsApi: FileSystem, path: string): Promise<void> => {
  try {
    await fsApi.rmdir(path);
  } catch {
    // The dir may never have been created or may now hold foreign entries: keep the original error.
  }
};
