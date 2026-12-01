// This layer: per-file mutual-exclusion locks (single open(wx) writing the full payload + CAS takeover); not history or writes.

import { dirname } from "node:path";

import { HrError } from "../hr-error";
import { mkdirOrFail } from "./atomic";
import { decodeUtf8, encodeUtf8 } from "./bytes";
import { nonce as randomNonce } from "./digest";
import { failureOf, ioFailure, isExists, isMissing, unlinkQuiet } from "./errors";
import type { FileSystem, PatchDeps } from "./ports";
import { isProcessAlive } from "./process";

export const LOCK_RETRY_MS = 25;
export const DEFAULT_LOCK_TIMEOUT_MS = 2000;

/** A lock whose content can't be parsed must be "older than this age" to possibly be crash residue: a just-opened lock body hasn't been written yet. */
const STALE_UNPARSABLE_MS = 5_000;

/** Holder alive but beyond this age: probably wedged between write and rename — takeover allowed. */
const STALE_LIVE_MS = 120_000;

interface LockHandle {
  readonly release: () => Promise<void>;
}

interface LockPayload {
  readonly pid: number;
  readonly nonce: string;
  readonly at: number;
}

/** `pid <= 0` is judged invalid outright: `process.kill(-1, 0)` would probe the entire process group. */
const payloadOf = (value: unknown): LockPayload | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const pid: unknown = Reflect.get(value, "pid");
  const nonce: unknown = Reflect.get(value, "nonce");
  const at: unknown = Reflect.get(value, "at");
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
  if (typeof nonce !== "string" || nonce.length === 0) return undefined;
  if (typeof at !== "number" || !Number.isFinite(at)) return undefined;
  return { pid, nonce, at };
};

/**
 * Only "the lock is already gone" (ENOENT) counts as absent; EACCES/EISDIR are infrastructure failures —
 * treating them as "absent" would snatch someone else's lock outright. Corrupt/non-JSON content still
 * counts as "unparseable".
 */
const readPayloadOf = async (fsApi: FileSystem, path: string): Promise<LockPayload | undefined> => {
  let bytes: Uint8Array;
  try {
    bytes = await fsApi.readFile(path);
  } catch (error: unknown) {
    if (isMissing(error)) return undefined;
    throw ioFailure("读取锁文件", path, error);
  }
  try {
    return payloadOf(JSON.parse(decodeUtf8(bytes, path)));
  } catch {
    return undefined;
  }
};

/**
 * If the age can't be read we can't claim it's "old": return 0 so `isStale` takes "not stale",
 * otherwise an lstat ENOENT/EACCES becomes `MAX_SAFE_INTEGER`, judging a just-created lock stale and
 * snatching it (losing writes).
 */
const ageOf = async (deps: PatchDeps, path: string): Promise<number> => {
  try {
    const stat = await deps.fs.lstat(path);
    return deps.clock.now().getTime() - stat.mtimeMs;
  } catch {
    return 0;
  }
};

const isStale = (payload: LockPayload | undefined, age: number): boolean => {
  if (payload === undefined) return age > STALE_UNPARSABLE_MS;
  if (!isProcessAlive(payload.pid)) return true;
  return age > STALE_LIVE_MS;
};

/** One `open(wx)` + one write: the file's content is complete JSON the moment it appears — no "empty lock body" window. */
const tryCreate = async (deps: PatchDeps, path: string, payload: Uint8Array): Promise<boolean> => {
  try {
    const file = await deps.fs.open(path);
    try {
      await file.write(payload);
      await file.sync();
    } finally {
      await deps.fs.close(file);
    }
    return true;
  } catch (error: unknown) {
    if (isExists(error)) return false;
    throw failureOf("创建锁文件", path, error);
  }
};

/** Takeover is CAS: between judging stale and moving it away, a "new holder" may have swapped it — re-verify it's the same lock before rename. */
const trySteal = async (deps: PatchDeps, path: string, nonce: string): Promise<boolean> => {
  const payload = await readPayloadOf(deps.fs, path);
  if (!isStale(payload, await ageOf(deps, path))) return false;
  const again = await readPayloadOf(deps.fs, path);
  if (again?.nonce !== payload?.nonce) return false;
  const stealPath = `${path}.steal-${nonce}`;
  try {
    await deps.fs.rename(path, stealPath);
  } catch {
    // Someone else took over first / the holder released it itself: return to the main loop and retry open — not a failure.
    return false;
  }
  const moved = await readPayloadOf(deps.fs, stealPath);
  if (moved?.nonce === payload?.nonce) {
    await unlinkQuiet(deps.fs, stealPath);
    return true;
  }
  // A CAS mismatch means the path now holds someone else's fresh lock: drop our moved-away old copy and never write it back (writing back would overwrite the new lock).
  await unlinkQuiet(deps.fs, stealPath);
  return false;
};

/** If it can't be read we can't prove the lock is ours: keep it (await stale takeover), and release itself must never throw. */
const releaseLock = async (fsApi: FileSystem, path: string, nonce: string): Promise<void> => {
  let payload: LockPayload | undefined;
  try {
    payload = await readPayloadOf(fsApi, path);
  } catch {
    return;
  }
  if (payload?.nonce !== nonce) return;
  await unlinkQuiet(fsApi, path);
};

/** The orchestration layer's only locking entry: `finally` releases, so a throwing body never leaves the lock on disk. */
export const runLocked = async <T>(
  target: { readonly lockPath: string },
  deps: PatchDeps,
  options: { readonly lockTimeoutMs?: number },
  work: () => Promise<T>,
): Promise<T> => {
  const lock = await acquireLock(
    { path: target.lockPath, timeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS },
    deps,
  );
  try {
    return await work();
  } finally {
    await lock.release();
  }
};

export const acquireLock = async (
  input: { readonly path: string; readonly timeoutMs: number },
  deps: PatchDeps,
): Promise<LockHandle> => {
  const deadline = deps.clock.now().getTime() + input.timeoutMs;
  const nonce = randomNonce();
  const payload = encodeUtf8(
    JSON.stringify({ pid: process.pid, nonce, at: deps.clock.now().getTime() }),
  );
  await mkdirOrFail(deps, dirname(input.path));
  for (;;) {
    if (await tryCreate(deps, input.path, payload)) {
      // Between creation and start of work it may also be taken over (another process judges us stale): if the nonce isn't ours, back off — retry rather than write concurrently.
      const held = await readPayloadOf(deps.fs, input.path).catch(() => undefined);
      if (held?.nonce !== nonce) {
        throw new HrError("locked", `锁在取得后即被接管：${input.path}`, {
          paths: [input.path],
        });
      }
      return { release: () => releaseLock(deps.fs, input.path, nonce) };
    }
    if (await trySteal(deps, input.path, nonce)) continue;
    if (deps.clock.now().getTime() >= deadline) {
      throw new HrError(
        "locked",
        `文件被其他进程占用（等锁 ${String(input.timeoutMs)}ms）：${input.path}`,
        { paths: [input.path] },
      );
    }
    await deps.sleep(LOCK_RETRY_MS);
  }
};
