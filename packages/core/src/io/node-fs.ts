// This layer: the real port implementations (the only file in this package importing node:fs and write-file-atomic); no business rules at all.

import { existsSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import writeFileAtomic from "write-file-atomic";

import type { Clock, FileSystem, OpenFile, PatchDeps } from "./ports";

const handles = new WeakMap<OpenFile, FileHandle>();

const openExclusive = async (path: string): Promise<OpenFile> => {
  const handle = await open(path, "wx");
  const file: OpenFile = {
    write: async (data) => {
      await handle.write(data);
    },
    sync: async () => {
      await handle.sync();
    },
  };
  handles.set(file, handle);
  return file;
};

const closeExclusive = async (file: OpenFile): Promise<void> => {
  const handle = handles.get(file);
  if (handle === undefined) return;
  handles.delete(file);
  await handle.close();
};

const nodeFileSystem: FileSystem = {
  readFile: async (path) => readFile(path),
  writeFile: async (path, data) => {
    await writeFile(path, data);
  },
  rename: async (from, to) => {
    await rename(from, to);
  },
  link: async (from, to) => {
    await link(from, to);
  },
  unlink: async (path) => {
    await unlink(path);
  },
  mkdir: async (path) => {
    await mkdir(path, { recursive: true });
  },
  rmdir: async (path) => {
    await rmdir(path);
  },
  lstat: async (path) => lstat(path),
  readdir: async (path) => readdir(path),
  readdirEntries: async (path) => readdir(path, { withFileTypes: true }),
  realpath: async (path) => realpath(path),
  open: openExclusive,
  close: closeExclusive,
  writeFileAtomic: async (path, data) => {
    await writeFileAtomic(path, Buffer.from(data));
  },
  chmod: async (path, mode) => {
    await chmod(path, mode);
  },
};

const systemClock: Clock = { now: () => new Date() };

/** For default-deps assembly to synchronously probe whether a builtin-resource directory exists. */
export const nodePathExists = (path: string): boolean => existsSync(path);

/** Default deps used by the CLI and integration tests; tests that swap fs/clock/sleep assemble their own `PatchDeps`. */
export const nodePatchDeps: PatchDeps = {
  fs: nodeFileSystem,
  clock: systemClock,
  sleep: (ms) => delay(ms),
};
