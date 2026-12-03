// This layer: directory-level file watching (chokidar-normalized add/change/unlink + 100ms debounce); doesn't read files, doesn't parse content.
// Self-write echo isn't judged at this layer: a time window can't tell "our echo" from "another process's write" (MCP/CLI changes landing inside the window
// would be swallowed whole) — byte-sha dedup happens downstream in `publishChanged`; that's the content-level judgment.

import * as nodePath from "node:path";
import { basename, dirname, join, relative, sep } from "node:path";

import { watch, type MatchFunction } from "chokidar";

import { isTmpFileName } from "../io/atomic";
import type { FileStat, FileSystem } from "../io/ports";

export const DEBOUNCE_MS = 100;

/** Bound on one ready-reconcile's entry walk: a doc library is human-scale, so a pathological
 *  tree past this cap keeps its already-found attach set but stops walking — the source's own
 *  recursion still covers the subtree from every attached dir downward. */
const RECONCILE_MAX_ENTRIES = 50_000;

/** Blind-window reconcile heartbeat: between mount and ready the event source sees no writes; reconcile watched files on a fixed interval
 *  (sha dedup is downstream); stops on the first real event or on ready. Ready can take tens of seconds
 *  under a saturated CPU — waiting only for reconcile-at-ready stretches the blind window across the whole mount. */
export const RECONCILE_MS = 250;
/** Post-ready sweep cadence for whole-directory mounts: the same silent fs.watch loss the ready
 *  reconcile covers at mount time can drop a directory event at any later moment too, and a missed
 *  `addDir` leaves the folder unwatched forever — so a directory-level reconcile re-runs on this
 *  cadence. A safety net, not a poll: passes never overlap and never stat leaves. */
const RECONCILE_SWEEP_MS = 30_000;

/** Fresh-stamp slack under the mount-start instant: `Date.now` is wall-clock ms, but some
 *  filesystems store mtimes at a far coarser quantum — FAT-era 2 s, HFS+ 1 s, fuse/overlay
 *  rounding — so a write landing inside the blind window can stamp a tick BEFORE the mount
 *  start, and a bare `>=` drops it forever. The slack only widens which leaves the ready
 *  pass re-emits; a leaf stamped on the wrong side costs one re-read that sha dedupe drops. */
const FRESH_STAMP_SLACK_MS = 2_000;

export interface Watcher {
  /** `file` undefined watches the whole directory (the library dir); otherwise only that file name matters. */
  readonly add: (dir: string, file: string | undefined) => void;
  readonly close: () => void;
}

/** One directory-listing entry for the ready-reconcile walk — Dirent-shaped. */
interface WalkEntry {
  readonly name: string;
  /** lstat mtime (ms) when the listing source knows it — the fresh-leaf stamp the
   *  file-level reconcile compares against the mount's start. Absent on injected
   *  listings that cannot stat: absent means "cannot prove it landed in the window". */
  readonly mtimeMs?: number;
  readonly isDirectory: () => boolean;
}

/** Directory-ness over the fs port: lstat reports a symlink itself, so a linked dir stays a leaf and is never descended. */
const isDirStat = (stat: FileStat): boolean => !stat.isFile() && !stat.isSymbolicLink();

/** Directory listing over the fs port — the only node:fs touch is io/node-fs.ts, so the walk gets names from readdir and entry kinds from per-name lstat. */
const listDirOf =
  (fs: FileSystem) =>
  async (dir: string): Promise<readonly WalkEntry[]> => {
    const names = await fs.readdir(dir);
    return Promise.all(
      names.map(async (name) => {
        const stat = await fs.lstat(join(dir, name));
        return { name, mtimeMs: stat.mtimeMs, isDirectory: () => isDirStat(stat) };
      }),
    );
  };

/** Kinds-only directory listing for the sweep pass: one `readdir` with entry kinds per directory
 *  when the fs port can list them — no per-leaf stat. A port without a kinds channel falls back
 *  to the same name + lstat walk the ready pass uses (the leaf mtime is read but ignored). */
const sweepListDirOf = (fs: FileSystem) => {
  const fallback = listDirOf(fs);
  return async (dir: string): Promise<readonly WalkEntry[]> =>
    (await fs.readdirEntries?.(dir)) ?? fallback(dir);
};

interface MountListings {
  /** Ready-pass listing — leaf mtimes power the blind-window stamp verdict. */
  readonly stamped: (dir: string) => Promise<readonly WalkEntry[]>;
  /** Sweep-pass listing — directory kinds only, never a leaf stamp. */
  readonly kinds: (dir: string) => Promise<readonly WalkEntry[]>;
}

/** Both reconcile listings from one provenance: an injected `listDir` serves both passes;
 *  the fs port gives the ready pass name + lstat and the sweep pass readdir-with-kinds.
 *  Neither source → the mount cannot reconcile at all. */
const listingsOf = (input: WatcherInput): MountListings | undefined => {
  if (input.listDir !== undefined) return { stamped: input.listDir, kinds: input.listDir };
  if (input.fs === undefined) return undefined;
  return { stamped: listDirOf(input.fs), kinds: sweepListDirOf(input.fs) };
};

interface WatcherInput {
  /** `probe` = blind-window reconcile heartbeat (not a real event): downstream only content-compares active documents — inactive paths mustn't publish on it. */
  readonly onFileChange: (path: string, probe?: boolean) => void;
  /** The fs port the ready-reconcile walk lists through (runtime always passes it). */
  readonly fs?: FileSystem;
  /** Directory listing for the ready-reconcile walk — injected in tests for the failure paths; defaults to the fs port when present. */
  readonly listDir?: (dir: string) => Promise<readonly WalkEntry[]>;
  /** Entry budget for one ready-reconcile walk — tests inject a small number so the truncation path is covered without walking 50k entries. */
  readonly reconcileMaxEntries?: number;
  /** Post-ready sweep cadence (ms) — the directory-level safety-net reconcile; tests inject a
   *  small number so a pass lands inside a frame budget without touching the product default. */
  readonly reconcileSweepMs?: number;
  /** Clock for the mount-start stamp the ready reconcile compares leaf mtimes against — tests inject a fixed instant; defaults to Date.now. */
  readonly now?: () => number;
  /** Server diagnostics outlet — the same channel bind/daemon diagnostics use. */
  readonly diagnose?: (message: string) => void;
}

/** The handle only needs to be closable: chokidar's `close()` returns a Promise, an injected `fs.watch` substitute returns void — both satisfy.
 *  `ready` is optional reporting: source-ready = mount blind window ends (chokidar 'ready' fires after the initial scan).
 *  `reconcile` is the source-level attach bookkeeping the ready-reconcile needs: which directories are actually
 *  watched, and the way to attach one the source missed — both-or-neither, absent on sources that cannot say. */
interface WatchHandle {
  readonly close: () => void;
  readonly ready?: (handler: () => void) => void;
  readonly reconcile?: {
    readonly watchedDirs: () => readonly string[];
    readonly add: (dir: string) => void;
  };
}

/** `recursive` is true only for whole-directory mounts; a watched-file mount stays shallow — it filters a single file by name. */
export interface WatchOptions {
  readonly recursive: boolean;
}

export type WatchFn = (
  dir: string,
  onEvent: (event: string, name: string | undefined) => void,
  options: WatchOptions,
) => WatchHandle;

/**
 * File-event whitelist; directory events (addDir/unlinkDir) don't count as "file changed". Filtering lives
 * in attach, so injected sources get normalized too. "rename" must count: the injected `fs.watch`
 * substitute reports "file was swapped" via rename.
 */
const FILE_EVENTS: ReadonlySet<string> = new Set(["add", "change", "unlink", "rename"]);

/** Internal directory segment names, lower-cased: hitting any segment disqualifies a path as library content. `.hreader` carries
 *  history/locks/trust; `.git`/`node_modules` are common large sibling directories — both avoids broadcast noise and lets `ignored`
 *  prune whole subtrees from traversal. */
const INTERNAL_SEGMENTS: ReadonlySet<string> = new Set([".hreader", ".git", "node_modules"]);

/** The store root segment, the one table file and the one subdirectory that carry live
 *  document state: everything else under `.hreader/` (history, locks, trust, thumbs,
 *  index, corrupt-backups) stays noise. Kept as literals — INTERNAL_SEGMENTS treats
 *  `.hreader` as a segment anywhere while the store scope is top-level only. */
const STORE_ROOT = ".hreader";
const STORE_TABLE = "meta.json";
const STORE_SIDECARS = "annotations";

/**
 * Mount-relative segments inside the store scope: `.hreader` itself (the scope's
 * descendable root), `.hreader/meta.json`, and everything under `.hreader/annotations/`
 * — the only internal paths whose events may publish (`doc.meta`/`doc.annotations`
 * downstream; tmp-shaped sidecar leaves are filtered by the reconcile, not here).
 */
const inStoreScope = (segments: readonly string[]): boolean =>
  segments[0] === STORE_ROOT &&
  (segments.length === 1 ||
    segments[1] === STORE_SIDECARS ||
    (segments.length === 2 && segments[1] === STORE_TABLE));

/** The `node:path` surface `isLibraryPath` needs — injectable so tests can run `win32` rules (absolute cross-drive `relative` results, `\` separators) on any host. */
interface PathOps {
  readonly basename: (path: string) => string;
  readonly isAbsolute: (path: string) => boolean;
  readonly relative: (from: string, to: string) => string;
  readonly sep: string;
}

const platformPathOps: PathOps = nodePath;

/** Internal segments hit in any casing: `.GIT`, `Node_Modules`, `.HReader` are the same noise. Shared by
 *  isLibraryPath (event-level silence) and `ignored` (descent pruning) so the two layers cannot disagree. */
function hasInternalSegment(segments: readonly string[]): boolean {
  return segments.some((segment) => INTERNAL_SEGMENTS.has(segment.toLowerCase()));
}

/** The "library content" path accounting: inside the watch root, not crossing an internal directory segment, leaf name not an atomic-write/editor temp name.
 *  The tmp rule looks only at the leaf — `drafts.202410/`, `backup~/` directory names look alike but their contents are still library content.
 *  `root` itself is always true: chokidar applies `ignored` to the watch root too — ignoring the root silences the whole table. */
export const isLibraryPath = (
  root: string,
  path: string,
  pathOps: PathOps = platformPathOps,
): boolean => {
  const rel = pathOps.relative(root, path);
  if (rel === "") return true;
  // Cross-drive on Windows: `relative` then returns the target unchanged — still absolute, so still outside.
  if (pathOps.isAbsolute(rel)) return false;
  const segments = rel.split(pathOps.sep);
  if (segments[0] === ".." || hasInternalSegment(segments)) {
    return false;
  }
  const name = pathOps.basename(path);
  return !isTmpFileName(name) && !name.endsWith("~");
};

/** The ignore rule the mount and the ready-reconcile walk share: internal segments prune whole
 *  subtrees except the store scope (`.hreader` itself, its table file, everything under
 *  `annotations/`); a directory is otherwise descended, while a leaf additionally passes the
 *  tmp/backup name rule through isLibraryPath. */
const ignoredPath = (dir: string, path: string, isDirectory: boolean): boolean => {
  const segments = relative(dir, path).split(sep);
  if (hasInternalSegment(segments)) {
    // Store scope stays open: `.hreader` descends so meta.json and annotations/**
    // reach the event stream; every other internal segment is pruned whole.
    return !inStoreScope(segments);
  }
  if (isDirectory) return false;
  return !isLibraryPath(dir, path);
};

/**
 * The default event source. chokidar normalizes platform differences (editor rename-style atomic saves,
 * unlink→add flicker) into add/change/unlink; `ignoreInitial` skips the existing-state scan. Whole-dir
 * mounts open `depth` recursion; single-file mounts stay depth 0. `followSymlinks: false`: link entries
 * themselves still report, but we never follow a link into watching an outside-workspace directory —
 * escape and cycles are both impossible. `ignored` shares isLibraryPath's accounting, differing only in
 * that directories (and mount entries not yet stat'd) prune by internal segments only: content under a
 * tmp-looking directory name is still library; the leaf-name rule applies only to paths stats proved are
 * files.
 * The `error` event has no up-propagation channel: a watch failure just means "no more change reports" —
 * an empty handler avoids EventEmitter crashing the process on an unlistened error.
 */
export const chokidarWatch: WatchFn = (dir, onEvent, options) => {
  const ignored: MatchFunction = (path, stats) =>
    ignoredPath(dir, path, stats === undefined || stats.isDirectory());
  const watcher = watch(dir, {
    // Under exactOptionalPropertyTypes, depth can only be "absent or a number" — never explicit undefined.
    ...(options.recursive ? {} : { depth: 0 }),
    ignoreInitial: true,
    followSymlinks: false,
    ignored,
  });
  watcher.on("all", (event, path) => {
    // Event names are uniformly "relative to watch root": basename under a shallow mount, subdirectory prefix preserved under recursion.
    onEvent(event, relative(dir, path));
  });
  watcher.on("raw", (_event, path, details) => {
    // chokidar's normalized stream is blind to a same-path symlink→file swap inside one
    // scan: the entry stays recorded under its old type in `previous`, so that path never
    // normalizes again (restoring a symlink to a plain file stops add/change forever), while
    // the raw stream keeps firing. Feed raw rename/change into the same debounce: healthy
    // paths just get one extra reconcile that merges to nothing, and wedged paths recover.
    // Raw also reports noise such as tmp names and lock files; downstream filters drop it
    // by name and isLibraryPath as usual.
    // Raw paths are not uniform: directory watchers report the child name (the real dir is
    // details.watchedPath), file watchers report watchedPath as the file itself (child name =
    // its basename). Normalize both to "relative to the mount root" before onEvent; polling
    // raw events without watchedPath cannot be located and are left to the normalized stream.
    // fs.watch can pass a null filename even though the type says string, so check unknown.
    const name: unknown = path;
    /* v8 ignore next 3 */ // a null filename / missing watchedPath only occurs on other fs backends, never under macOS fs.watch
    if (typeof name !== "string") return;
    const watched: unknown = (details as { watchedPath?: unknown }).watchedPath;
    if (typeof watched !== "string") return;
    const absolute = basename(watched) === name ? watched : join(watched, name);
    onEvent("rename", relative(dir, absolute));
  });
  watcher.on("error", () => undefined);
  return {
    close: () => void watcher.close(),
    ready: (handler) => {
      watcher.once("ready", handler);
    },
    reconcile: {
      watchedDirs: () => Object.keys(watcher.getWatched()),
      /* v8 ignore next 3 */ // attaching a missed dir only runs when the initial scan lost one — no deterministic way to starve real chokidar of an addDir in a test
      add: (path) => {
        watcher.add(path);
      },
    },
  };
};

interface Scheduler {
  readonly schedule: (path: string) => void;
  readonly clear: () => void;
}

const schedulerOf = (input: WatcherInput): Scheduler => {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const schedule = (path: string): void => {
    const pending = timers.get(path);
    if (pending !== undefined) clearTimeout(pending);
    timers.set(
      path,
      setTimeout(() => {
        timers.delete(path);
        input.onFileChange(path);
      }, DEBOUNCE_MS),
    );
  };
  return {
    schedule,
    clear: () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
};

/**
 * One-shot reconcile for a whole-directory mount, run at source `ready`. The initial scan can
 * silently drop an `addDir` batch (the FSEvents loss a saturated CPU produces); with per-directory
 * fs.watch the folder then stays unwatched forever and every write inside it is invisible. The walk
 * applies the same ignore rules the source mount uses, attaches the top-most directories the source
 * never attached (a nested miss rides its missed ancestor's `add`, which re-scans the subtree), and
 * emits `add` through the normal event path for each leaf inside a missed dir so writes that already
 * landed are published once. The same window exists at file level inside attached directories: a
 * leaf written between its directory's scan and the watch arming is recorded as pre-existing — every
 * leaf stamped at/after `startedAt` is emitted once too, and the runtime's revision/sha dedupe drops
 * anything that did not really change. `seen` names what the source already delivered: no second
 * frame. Bounded by RECONCILE_MAX_ENTRIES, idempotent. The post-ready sweep re-runs the same walk
 * with no `startedAt` cutoff — a directory-level pass that attaches missed dirs and replays their
 * leaves only: a dropped `addDir` can leave a folder unwatched at any point in the mount's life,
 * not just at ready.
 */
const reconcileMount = async (
  dir: string,
  reconcile: NonNullable<WatchHandle["reconcile"]>,
  emit: (event: string, name: string | undefined) => void,
  listDir: (dir: string) => Promise<readonly WalkEntry[]>,
  isLive: () => boolean,
  maxEntries: number,
  startedAt: number | undefined,
  seen: ReadonlySet<string>,
  diagnose: ((message: string) => void) | undefined,
): Promise<void> => {
  try {
    const watched = new Set(reconcile.watchedDirs());
    // The root must report itself watched: a source that lost track of the mount itself can't
    // be trusted to diff — bail rather than re-attaching (and re-publishing) the whole tree.
    if (!watched.has(dir)) return;
    const missedDirs = new Set<string>();
    const contents = new Map<string, string[]>();
    // Window-stamped leaves anywhere in the tree: attached parents emit nothing
    // without them, and a missed parent's replay already covers its own.
    const fresh: string[] = [];
    const queue: string[] = [dir];
    let visited = 0;
    let truncatedAt: string | undefined;
    while (isLive()) {
      const current = queue.pop();
      if (current === undefined) break;
      if (!watched.has(current)) missedDirs.add(current);
      let entries: readonly WalkEntry[];
      try {
        entries = await listDir(current);
      } catch {
        // A vanished or unreadable dir simply contributes no subtree.
        continue;
      }
      const files: string[] = [];
      for (const entry of entries) {
        visited += 1;
        if (visited > maxEntries) {
          truncatedAt = current;
          break;
        }
        const abs = join(current, entry.name);
        const isDir = entry.isDirectory();
        // A symlinked dir lists isDirectory() false — it is a leaf, never descended.
        if (ignoredPath(dir, abs, isDir)) continue;
        if (isDir) queue.push(abs);
        else {
          files.push(abs);
          if (
            startedAt !== undefined &&
            entry.mtimeMs !== undefined &&
            entry.mtimeMs >= startedAt - FRESH_STAMP_SLACK_MS
          )
            fresh.push(abs);
        }
      }
      contents.set(current, files);
      if (visited > maxEntries) break;
    }
    if (truncatedAt !== undefined) {
      // One diagnostic, workspace-relative and bounded: the cap hit means some subtree past
      // this dir never entered the walk — its discovered attaches still landed, deeper ones did not.
      const shown = relative(dir, truncatedAt) || ".";
      diagnose?.(
        `watch: 就绪巡检在 ${shown.length > 160 ? `${shown.slice(0, 157)}...` : shown} 下达到 ${String(
          maxEntries,
        )} 条目上限，更深的子树未纳入监视`,
      );
    }
    if (!isLive()) return;
    for (const missed of missedDirs) {
      // Attach only the top-most misses: their add() re-scans the subtree, so nested misses
      // are covered without a second attach.
      if (watched.has(dirname(missed))) reconcile.add(missed);
    }
    for (const missed of missedDirs) {
      for (const file of contents.get(missed) ?? []) {
        const name = relative(dir, file);
        if (!seen.has(name)) emit("add", name);
      }
    }
    for (const file of fresh) {
      // A missed parent's replay already emitted it — the fresh pass covers only
      // leaves whose own directory stayed attached.
      if (missedDirs.has(dirname(file))) continue;
      const name = relative(dir, file);
      if (!seen.has(name)) emit("add", name);
    }
  } catch {
    // Best-effort: any failure leaves the mount exactly as it was before ready.
  }
};

export const createWatcher = (input: WatcherInput, watchFn: WatchFn = chokidarWatch): Watcher => {
  interface Entry {
    readonly handle: WatchHandle;
    readonly stop: () => void;
  }
  const watchers = new Map<string, Entry>();
  const scheduler = schedulerOf(input);
  let closed = false;
  return {
    add: (dir, file) => {
      // A mount after close() has no owner: handles are only closed once they are in the Map,
      // so a late add must be swallowed. Otherwise nobody closes the new watcher and its
      // handle pins the event loop (serve would not exit after SIGTERM).
      if (closed) return;
      const key = `${dir}\0${file ?? "*"}`;
      if (watchers.has(key)) return;
      let poll: ReturnType<typeof setInterval> | undefined;
      const stopPoll = (): void => {
        if (poll !== undefined) {
          clearInterval(poll);
          poll = undefined;
        }
      };
      let sweep: ReturnType<typeof setTimeout> | undefined;
      const stopSweep = (): void => {
        if (sweep !== undefined) {
          clearTimeout(sweep);
          sweep = undefined;
        }
      };
      // Delivery ledger: names the source has reported so the reconcile sweeps
      // never replay them — for an inactive path the runtime publishes
      // library.changed unconditionally, so a re-emit would surface as a duplicate
      // frame. "unlink" records absence, not content: it must not shield a later
      // recreate whose own add was dropped. File mounts don't reconcile: no ledger.
      const seen = new Set<string>();
      const onEvent = (event: string, name: string | undefined): void => {
        if (!FILE_EVENTS.has(event)) return;
        // An empty name is a referent-less event like "the root dir itself": join(dir,"") would report the root as a file — swallow it.
        if (name === undefined || name === "") return;
        if (file !== undefined && name !== file) return;
        // A real event for the watched file arriving = the blind window has ended — the reconcile heartbeat stops (debounce still queues).
        stopPoll();
        if (file === undefined && event !== "unlink") seen.add(name);
        scheduler.schedule(join(dir, name));
      };
      // Stamped BEFORE the source attaches: any leaf whose mtime is at/after this
      // instant landed inside the mount blind window and may have been swallowed.
      const startedAt = input.now?.() ?? Date.now();
      const handle = watchFn(dir, onEvent, { recursive: file === undefined });
      watchers.set(key, {
        handle,
        stop: () => {
          stopPoll();
          stopSweep();
        },
      });
      // Mount blind window: writes landing between watch() and source-ready are invisible to the source (the initial scan counts them as existing state).
      // Reconcile watched files on a fixed heartbeat (sha dedup downstream, same bytes → no event): the convergence period shrinks from
      // "wait for ready" to one heartbeat interval; stops when either a real event or ready arrives first.
      const target = file === undefined ? undefined : join(dir, file);
      if (target !== undefined && handle.ready !== undefined) {
        poll = setInterval(() => {
          input.onFileChange(target, true);
        }, RECONCILE_MS);
        poll.unref();
        handle.ready(() => {
          stopPoll();
          if (!watchers.has(key)) return;
          input.onFileChange(target, true);
        });
        return;
      }
      // A whole-directory watch has no single file to re-read: at ready it instead reconciles the
      // directories the initial scan missed — attaching them and publishing their library leaves —
      // so a dropped addDir batch cannot leave a folder unwatched forever.
      const reconcile = handle.reconcile;
      const listings = listingsOf(input);
      if (
        file === undefined &&
        handle.ready !== undefined &&
        reconcile !== undefined &&
        listings !== undefined
      ) {
        const sweepMs = input.reconcileSweepMs ?? RECONCILE_SWEEP_MS;
        handle.ready(() => {
          if (closed || !watchers.has(key)) return;
          // fs.watch can drop a directory event under load at any moment, and a
          // missed addDir leaves the folder unwatched forever — so after the
          // ready pass (full leaf-mtime scan), the walk keeps re-running as a
          // directory-level safety net on a slow cadence. Each pass arms the next
          // only after settling, so a slow walk never piles up overlapping sweeps.
          // `seen` keeps growing past ready so delivered names are never replayed;
          // the timer is unref'd — it never keeps the event loop alive on its own.
          const pass = (
            listing: (dir: string) => Promise<readonly WalkEntry[]>,
            stampCutoff: number | undefined,
          ): void => {
            void reconcileMount(
              dir,
              reconcile,
              onEvent,
              listing,
              () => watchers.has(key),
              input.reconcileMaxEntries ?? RECONCILE_MAX_ENTRIES,
              stampCutoff,
              seen,
              input.diagnose,
            ).finally(() => {
              if (closed || !watchers.has(key)) return;
              sweep = setTimeout(() => {
                pass(listings.kinds, undefined);
              }, sweepMs);
              sweep.unref();
            });
          };
          pass(listings.stamped, startedAt);
        });
      }
    },
    close: () => {
      closed = true;
      scheduler.clear();
      for (const entry of watchers.values()) {
        entry.stop();
        entry.handle.close();
      }
      watchers.clear();
    },
  };
};
