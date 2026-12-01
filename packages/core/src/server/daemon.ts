// This layer: read/write/delete of `~/.hreader/daemon.json` (atomic write + 0600) and the "is anyone listening" probe; not HTTP.

import { chmod } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, join } from "node:path";

import { z } from "zod";

import { encodeUtf8, decodeUtf8 } from "../io/bytes";
import { mkdirOrFail } from "../io/atomic";
import { nonce } from "../io/digest";
import { failureOf, ioFailure, isMissing } from "../io/errors";
import type { PatchDeps } from "../io/ports";
import { isProcessAlive } from "../io/process";
import { parseJson } from "../schema";

const STORE_DIR = ".hreader";
const DAEMON_FILE = "daemon.json";

export const daemonFileOf = (home: string): string => join(home, STORE_DIR, DAEMON_FILE);

const positiveInt = z.number().int().positive();
const nonEmpty = z.string().min(1);

/** `daemon.json`'s shape: both the CLI and the browser get the port and one-time token from it. */
const daemonSchema = z.object({
  port: positiveInt,
  token: nonEmpty,
  pid: positiveInt,
  workspace: nonEmpty,
});

export type DaemonInfo = Readonly<z.infer<typeof daemonSchema>>;

/** Wrong field types count as "no daemon": a corrupt file must neither block a new process nor be mistaken for ours. */
export const parseDaemon = (text: string): DaemonInfo | undefined => {
  const parsed = daemonSchema.safeParse(parseJson(text));
  return parsed.success ? parsed.data : undefined;
};

export const readDaemonOf = async (
  home: string,
  deps: PatchDeps,
): Promise<DaemonInfo | undefined> => {
  const file = daemonFileOf(home);
  let bytes: Uint8Array;
  try {
    bytes = await deps.fs.readFile(file);
  } catch (error: unknown) {
    if (isMissing(error)) return undefined;
    throw ioFailure("读取 daemon.json", file, error);
  }
  return parseDaemon(decodeUtf8(bytes, file));
};

/** Land in a same-directory tmp then rename: readers either see no file or a complete JSON — never a half-written one. */
export const writeDaemonOf = async (
  info: DaemonInfo,
  home: string,
  deps: PatchDeps,
): Promise<string> => {
  const file = daemonFileOf(home);
  const dir = dirname(file);
  await mkdirOrFail(deps, dir);
  const tmp = `${file}.${String(process.pid)}.${nonce()}.tmp`;
  try {
    await deps.fs.writeFile(tmp, encodeUtf8(JSON.stringify(info)));
    await chmod(tmp, 0o600);
    await deps.fs.rename(tmp, file);
  } catch (error: unknown) {
    // Any failed step among write/chmod/rename must not leave the tmp: a 0600 token file lying in the directory is a leak.
    await deps.fs.unlink(tmp).catch(() => undefined);
    throw failureOf("写 daemon.json", tmp, error);
  }
  return file;
};

/** Only delete what we wrote: a changed pid means another daemon took over — deleting would hurt them. */
export const removeDaemonOf = async (
  home: string,
  pid: number,
  deps: PatchDeps,
): Promise<boolean> => {
  const file = daemonFileOf(home);
  const info = await readDaemonOf(home, deps);
  if (info?.pid !== pid) return false;
  try {
    await deps.fs.unlink(file);
    return true;
  } catch (error: unknown) {
    if (isMissing(error)) return false;
    throw ioFailure("删除 daemon.json", file, error);
  }
};

export const daemonAlive = (info: DaemonInfo): boolean => isProcessAlive(info.pid);

/**
 * Stale = the record's holder is gone (`EPERM` counts as alive): such a file is just garbage — delete and
 * continue. `isAlive` is injectable so tests can cover the alive/dead/no-permission triad with a fake pid.
 */
export const staleDaemonOf = (
  info: DaemonInfo,
  isAlive: (pid: number) => boolean = isProcessAlive,
): boolean => !isAlive(info.pid);

/** Liveness probing uses a real connection: the pid may be a reused unrelated process — only a connectable port counts as "a daemon is listening". */
export const portOpen = (port: number, timeoutMs: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (open: boolean): void => {
      socket.destroy();
      resolve(open);
    };
    const timer = setTimeout(() => {
      finish(false);
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      finish(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      finish(false);
    });
  });
