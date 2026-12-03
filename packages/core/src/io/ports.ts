// This layer: bare structural types for the IO ports (fs / clock / sleep); no implementations, doesn't touch the real system.

export interface FileStat {
  readonly isFile: () => boolean;
  readonly isSymbolicLink: () => boolean;
  readonly mtimeMs: number;
  /** Logical size (bytes); for capacity pre-check — the real length read is whatever readFile returns. */
  readonly size: number;
  /** The full `st_mode` (including file-type bits); absent = this fs doesn't provide it, callers must not chmod accordingly. */
  readonly mode?: number;
  /** Owner uid (POSIX stat); absent = the fs doesn't report ownership — callers must not invent it. */
  readonly uid?: number;
}

/** One `readdir` entry with its kind resolved by the listing itself (`withFileTypes`, a Dirent):
 *  the kind is free — no per-entry lstat — which is what keeps a directory-level walk cheap. */
export interface DirEntry {
  readonly name: string;
  readonly isDirectory: () => boolean;
}

export interface OpenFile {
  readonly write: (data: Uint8Array) => Promise<void>;
  readonly sync: () => Promise<void>;
}

/** A single port, not split into Reader/Writer: every fs method this card needs lands here. */
export interface FileSystem {
  readonly readFile: (path: string) => Promise<Uint8Array>;
  readonly writeFile: (path: string, data: Uint8Array) => Promise<void>;
  readonly rename: (from: string, to: string) => Promise<void>;
  /**
   * Hard link (`link(2)`): `EEXIST` when the target exists, never overwrites — the atomic gate for "create only if absent".
   * Optional: without it, implementations fall back to exclusive `open` create (which can leave a half-written file inside the crash window).
   */
  readonly link?: (from: string, to: string) => Promise<void>;
  readonly unlink: (path: string) => Promise<void>;
  readonly mkdir: (path: string) => Promise<void>;
  /** Remove an empty directory (`ENOTEMPTY` when it still holds entries): rollback pair for `mkdir`. */
  readonly rmdir: (path: string) => Promise<void>;
  readonly lstat: (path: string) => Promise<FileStat>;
  readonly readdir: (path: string) => Promise<readonly string[]>;
  /**
   * `readdir` with entry kinds (`withFileTypes`): one syscall per directory, no per-entry lstat.
   * Optional: an fs without it makes callers fall back to name + lstat when they need kinds.
   */
  readonly readdirEntries?: (path: string) => Promise<readonly DirEntry[]>;
  readonly realpath: (path: string) => Promise<string>;
  /** Exclusive creation: `EEXIST` if the file already exists — the lock file's mutual exclusion relies on exactly this semantic. */
  readonly open: (path: string) => Promise<OpenFile>;
  readonly close: (file: OpenFile) => Promise<void>;
  /**
   * The whole atomic write: same-directory tmp → fsync → reuse the original file's permission bits/owner →
   * rename. The real implementation delegates to write-file-atomic; workspace-safety re-checks live in the
   * caller (atomic.ts).
   */
  readonly writeFileAtomic: (path: string, data: Uint8Array) => Promise<void>;
  /**
   * `chmod(2)` permission bits. Optional: an fs without it leaves files at their
   * creation mode — callers that need a mode must treat a missing chmod as
   * "not applied", never as proof of the target mode.
   */
  readonly chmod?: (path: string, mode: number) => Promise<void>;
}

export interface Clock {
  readonly now: () => Date;
}

export interface PatchDeps {
  readonly fs: FileSystem;
  readonly clock: Clock;
  readonly sleep: (ms: number) => Promise<void>;
}
