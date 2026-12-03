// This layer: a fake FileSystem (in-memory files/dirs/links + fault injection + one-shot
// hooks); it never touches the real disk. Kept apart from harness.ts only so each "test
// helper" stays under 300 lines; usage is still `import ... from "./harness"`.

import type { Clock, FileSystem, OpenFile, PatchDeps } from "../../src/io/ports";

export type FsMethod =
  | "readFile"
  | "writeFile"
  | "writeFileAtomic"
  | "rename"
  | "link"
  | "unlink"
  | "mkdir"
  | "rmdir"
  | "lstat"
  | "readdir"
  | "readdirEntries"
  | "realpath"
  | "open"
  | "handleWrite";

export interface FakeState {
  readonly files: Map<string, Uint8Array>;
  readonly dirs: Set<string>;
  readonly mtimes: Map<string, number>;
  /** Fake symlinks: path → target; `lstat` reports link, `realpath` resolves the chain. */
  readonly links: Map<string, string>;
  readonly hooks: Hook[];
  readonly seededAt: number;
  readonly failures: Failure[];
  readonly log: string[];
}

interface Hook {
  readonly method: FsMethod;
  readonly match: (path: string) => boolean;
  readonly run: (path: string) => void;
}

interface Failure {
  readonly method: FsMethod;
  readonly error: unknown;
  readonly match: (path: string) => boolean;
}

export interface FakeFs {
  readonly port: FileSystem;
  readonly state: FakeState;
  fail: (method: FsMethod, error: unknown, match?: (path: string) => boolean) => void;
  /** One-shot side effect: fires after the method succeeds, to build races like "the file was swapped after the read". */
  once: (method: FsMethod, match: (path: string) => boolean, run: (path: string) => void) => void;
  textAt: (path: string) => string;
}

export const systemError = (code: string): Error => Object.assign(new Error(code), { code });

/** ext4/APFS NAME_MAX — the kernel refuses to mint a path component longer than this, in UTF-8 bytes. */
const NAME_MAX_BYTES = 255;
const nameEncoder = new TextEncoder();

/**
 * Ops that mint a new on-disk name; NAME_MAX applies to every component of the
 * resolved path. Lookup/removal ops are exempt: state is seeded directly, so
 * the model can hold names a foreign fs stores but this kernel never mints
 * (e.g. NTFS's 255 UTF-16 units can exceed 255 UTF-8 bytes).
 */
const MINT_METHODS: ReadonlySet<FsMethod> = new Set([
  "writeFile",
  "writeFileAtomic",
  "open",
  "handleWrite",
  "rename",
  "link",
  "mkdir",
]);

/** Minting a name checks every component first: an over-long one fails `ENAMETOOLONG` before the op itself runs. */
const assertNamesFit = (path: string): void => {
  for (const segment of path.split("/")) {
    if (nameEncoder.encode(segment).length > NAME_MAX_BYTES) throw systemError("ENAMETOOLONG");
  }
};

export const seedFakeFs = (seed: Readonly<Record<string, string>>): FakeState => ({
  files: new Map(
    Object.entries(seed).map(([path, text]) => [path, new TextEncoder().encode(text)]),
  ),
  dirs: new Set(Object.keys(seed).map((path) => path.slice(0, path.lastIndexOf("/")))),
  mtimes: new Map(),
  links: new Map(),
  hooks: [],
  seededAt: Date.now(),
  failures: [],
  log: [],
});

const takeFailure = (state: FakeState, method: FsMethod, path: string): Failure | undefined => {
  const index = state.failures.findIndex(
    (failure) => failure.method === method && failure.match(path),
  );
  if (index < 0) return undefined;
  const [failure] = state.failures.splice(index, 1);
  return failure;
};

const guard = (state: FakeState, method: FsMethod, path: string): void => {
  state.log.push(`${method}:${path}`);
  const failure = takeFailure(state, method, path);
  if (failure !== undefined) throw failure.error;
  if (MINT_METHODS.has(method)) assertNamesFit(path);
};

const runHooks = (state: FakeState, method: FsMethod, path: string): void => {
  const pending = state.hooks.filter((hook) => hook.method === method && hook.match(path));
  for (const hook of pending) {
    const index = state.hooks.indexOf(hook);
    if (index >= 0) state.hooks.splice(index, 1);
    hook.run(path);
  }
};

/** Resolve along the link chain: each hop takes the link entry of "self or the deepest linked ancestor" (kernel-consistent: links on intermediate dirs are followed as usual). */
const resolveLinks = (state: FakeState, path: string): string => {
  let current = path;
  for (let step = 0; step < 10; step += 1) {
    let next: string | undefined;
    for (let pivot = current; pivot.includes("/"); pivot = pivot.slice(0, pivot.lastIndexOf("/"))) {
      const target = state.links.get(pivot);
      if (target !== undefined) {
        next = target + current.slice(pivot.length);
        break;
      }
    }
    if (next === undefined || next === current) return current;
    current = next;
  }
  return current;
};

const readFileOf = (state: FakeState, path: string): Uint8Array => {
  const bytes = state.files.get(resolveLinks(state, path));
  if (bytes === undefined) throw systemError("ENOENT");
  return new Uint8Array(bytes);
};

const dirEntriesOf = (state: FakeState, dir: string): readonly string[] => {
  const resolved = resolveLinks(state, dir);
  if (!state.dirs.has(resolved)) throw systemError("ENOENT");
  const prefix = `${resolved}/`;
  // Link entries are children of the dir too: an escaping link can only be refused by the caller if it gets listed.
  const names = [...state.files.keys(), ...state.dirs, ...state.links.keys()].flatMap((path) => {
    if (!path.startsWith(prefix)) return [];
    const tail = path.slice(prefix.length);
    return tail.length === 0 || tail.includes("/") ? [] : [tail];
  });
  return [...new Set(names)];
};

const handleOf = (state: FakeState, path: string): OpenFile => ({
  write: (data: Uint8Array) => {
    guard(state, "handleWrite", path);
    state.files.set(path, new Uint8Array(data));
    return Promise.resolve();
  },
  sync: () => Promise.resolve(),
});

const readMethodsOf = (
  state: FakeState,
): Omit<FileSystem, "writeFile" | "writeFileAtomic" | "rename" | "unlink" | "mkdir" | "rmdir"> => ({
  readFile: (path) => {
    guard(state, "readFile", path);
    const bytes = readFileOf(state, path);
    runHooks(state, "readFile", path);
    return Promise.resolve(bytes);
  },
  lstat: (path) => {
    guard(state, "lstat", path);
    runHooks(state, "lstat", path);
    const mtimeMs = state.mtimes.get(path) ?? state.seededAt;
    if (state.links.has(path)) {
      return Promise.resolve({
        isFile: () => false,
        isSymbolicLink: () => true,
        mtimeMs,
        size: 0,
      });
    }
    // lstat does not resolve the final segment, but links on intermediate dirs are still followed (kernel-consistent).
    const resolved = resolveLinks(state, path);
    if (state.dirs.has(resolved))
      return Promise.resolve({
        isFile: () => false,
        isSymbolicLink: () => false,
        mtimeMs,
        size: 0,
      });
    if (state.files.has(resolved))
      return Promise.resolve({
        isFile: () => true,
        isSymbolicLink: () => false,
        mtimeMs,
        size: state.files.get(resolved)?.length ?? 0,
      });
    throw systemError("ENOENT");
  },
  readdir: (dir) => {
    guard(state, "readdir", dir);
    return Promise.resolve(dirEntriesOf(state, dir));
  },
  readdirEntries: (dir) => {
    guard(state, "readdirEntries", dir);
    const resolved = resolveLinks(state, dir);
    const names = dirEntriesOf(state, dir);
    return Promise.resolve(
      names.map((name) => {
        const path = `${resolved}/${name}`;
        // Dirent reports the entry's own type: a link to a directory is not a directory.
        return { name, isDirectory: () => state.dirs.has(path) };
      }),
    );
  },
  realpath: (path) => {
    guard(state, "realpath", path);
    const resolved = resolveLinks(state, path);
    if (state.files.has(resolved) || state.dirs.has(resolved)) return Promise.resolve(resolved);
    throw systemError("ENOENT");
  },
  open: (path) => {
    guard(state, "open", path);
    if (state.files.has(path)) throw systemError("EEXIST");
    return Promise.resolve(handleOf(state, path));
  },
  close: () => Promise.resolve(),
});

const writeMethodsOf = (
  state: FakeState,
): Pick<
  FileSystem,
  "writeFile" | "writeFileAtomic" | "rename" | "link" | "unlink" | "mkdir" | "rmdir"
> => ({
  writeFile: (path, data) => {
    guard(state, "writeFile", path);
    state.files.set(path, new Uint8Array(data));
    state.mtimes.set(path, state.seededAt);
    return Promise.resolve();
  },
  // The fake fs's single-step write is inherently "atomic": the tmp/rename details are the
  // real implementation's (write-file-atomic) own business.
  writeFileAtomic: (path, data) => {
    guard(state, "writeFileAtomic", path);
    state.files.set(path, new Uint8Array(data));
    state.mtimes.set(path, state.seededAt);
    return Promise.resolve();
  },
  rename: (from, to) => {
    guard(state, "rename", from);
    assertNamesFit(to);
    const resolvedFrom = resolveLinks(state, from);
    // Directory rename: re-home every file/link/dir under the old prefix (real fs moves the inode).
    if (state.dirs.has(resolvedFrom)) {
      const prefix = `${resolvedFrom}/`;
      const rehome = (key: string): string | undefined =>
        key === resolvedFrom || key.startsWith(prefix)
          ? to + key.slice(resolvedFrom.length)
          : undefined;
      for (const key of [...state.files.keys()]) {
        const moved = rehome(key);
        if (moved === undefined) continue;
        state.files.set(moved, state.files.get(key) ?? new Uint8Array());
        state.files.delete(key);
      }
      for (const key of [...state.links.keys()]) {
        const moved = rehome(key);
        if (moved === undefined) continue;
        state.links.set(moved, state.links.get(key) ?? "");
        state.links.delete(key);
      }
      for (const key of [...state.dirs]) {
        const moved = rehome(key);
        if (moved === undefined) continue;
        state.dirs.delete(key);
        state.dirs.add(moved);
      }
      return Promise.resolve();
    }
    state.files.set(to, new Uint8Array(readFileOf(state, resolvedFrom)));
    state.files.delete(resolvedFrom);
    return Promise.resolve();
  },
  link: (from, to) => {
    guard(state, "link", from);
    assertNamesFit(to);
    if (state.files.has(to) || state.dirs.has(to)) throw systemError("EEXIST");
    state.files.set(to, new Uint8Array(readFileOf(state, from)));
    return Promise.resolve();
  },
  unlink: (path) => {
    guard(state, "unlink", path);
    if (!state.files.delete(path)) throw systemError("ENOENT");
    return Promise.resolve();
  },
  mkdir: (path) => {
    guard(state, "mkdir", path);
    // `mkdir -p`: the real port passes {recursive:true}, so every missing ancestor segment lands too.
    let pivot = path;
    while (pivot.length > 1 && !state.dirs.has(pivot)) {
      state.dirs.add(pivot);
      pivot = pivot.slice(0, pivot.lastIndexOf("/")) || "/";
    }
    return Promise.resolve();
  },
  rmdir: (path) => {
    guard(state, "rmdir", path);
    const resolved = resolveLinks(state, path);
    if (!state.dirs.has(resolved)) throw systemError("ENOENT");
    if (dirEntriesOf(state, resolved).length > 0) throw systemError("ENOTEMPTY");
    state.dirs.delete(resolved);
    return Promise.resolve();
  },
});

const fileSystemOf = (state: FakeState): FileSystem => ({
  ...readMethodsOf(state),
  ...writeMethodsOf(state),
});

export const fakeFs = (seed: Readonly<Record<string, string>>): FakeFs => {
  const state = seedFakeFs(seed);
  return {
    port: fileSystemOf(state),
    state,
    fail: (method, error, match) => {
      state.failures.push({ method, error, match: match ?? (() => true) });
    },
    once: (method, match, run) => {
      state.hooks.push({ method, match, run });
    },
    textAt: (path) => new TextDecoder().decode(readFileOf(state, path)),
  };
};

export const depsOf = (
  fs: FileSystem,
  clock: Clock,
  sleep: (ms: number) => Promise<void>,
): PatchDeps => ({ fs, clock, sleep });
