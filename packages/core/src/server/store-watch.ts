// This layer: store-change events. Watcher hits under `.hreader/` — writes from any
// process (hr meta CLI, MCP tools, another editor, this server's own HTTP routes) —
// are re-read through the existing store readers, diffed against in-memory content
// fingerprints, and published as `doc.meta`/`doc.annotations` frames carrying only
// docIds. Dedupe is on content, never on "who wrote it": the HTTP dispatch folds its
// own results into the same snapshots (`noteWritten`), so an echo reads as no change.
// Corrupt, over-cap, unreadable or escaping store files keep the last good snapshot
// and publish nothing — the next clean read diffs against what survived.

import { basename, dirname, join } from "node:path";

import type { DocMetaRecord } from "../docmeta";
import { annotationFileOf } from "../io/annotation-store";
import { decodeUtf8 } from "../io/bytes";
import { META_STORE_FILE, readDocMetaAt, type DocMetaFile } from "../io/doc-meta-store";
import { isMissing } from "../io/errors";
import { isInside } from "../io/paths";
import type { FileStat, PatchDeps } from "../io/ports";
import { sha256Hex } from "../io/digest";
import { jsonObject, parseJson } from "../schema";
import type { Written } from "./handlers";
import type { Hub } from "./hub";

const STORE_DIR = ".hreader";
const SIDECAR_DIR = "annotations";

/** Sidecar names are `<sha1 of the doc's relative path>.json`, flat under annotations/. */
const SIDECAR_NAME = /^[0-9a-f]{40}\.json$/u;

export interface StoreWatch {
  /**
   * Adopt the current table as the diff baseline (runs before mounts attach, so the
   * baseline is silent). Records already folded in via `noteWritten` are newer than
   * anything this read can see — they are never overwritten by the seed.
   */
  readonly seed: () => Promise<void>;
  /** `.hreader/meta.json` was touched: resolves once the reconcile has run. */
  readonly onMetaFile: () => Promise<void>;
  /** A path under `.hreader/annotations/` was touched: resolves once it is reconciled. */
  readonly onSidecarFile: (path: string) => Promise<void>;
  /** The HTTP write path's just-committed result, folded into the snapshots. */
  readonly noteWritten: (written: Written) => void;
}

/** What the panel shows per doc: tags and the source link (provenance never moves). */
const fingerprintOf = (record: DocMetaRecord): string =>
  JSON.stringify({ t: record.tags, u: record.sourceUrl ?? null });

/** `undefined` on any failure — ports may throw synchronously or reject, both mean unreadable. */
const attempt = async <T>(run: () => Promise<T>): Promise<T | undefined> => {
  try {
    return await run();
  } catch {
    return undefined;
  }
};

/**
 * A contained read of one store file: lstat refuses links and non-files outright,
 * realpath refuses anything resolving outside the workspace (a symlinked `.hreader`
 * included), and the store reader carries the size cap plus corrupt-table handling.
 * `undefined` = unreadable right now — keep the snapshot; a missing file is a real
 * state (an empty table), not a failure.
 */
const readContained = async (
  path: string,
  root: string,
  deps: PatchDeps,
): Promise<DocMetaFile | undefined> => {
  let stat: FileStat;
  try {
    stat = await deps.fs.lstat(path);
  } catch (error: unknown) {
    if (!isMissing(error)) return undefined;
    return attempt(() => readDocMetaAt(path, deps));
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
  const real = await attempt(() => deps.fs.realpath(path));
  if (real === undefined || !isInside(root, real)) return undefined;
  return attempt(() => readDocMetaAt(path, deps));
};

/** The sidecar file's own `path` field is the docId it belongs to; anything else declares nothing. */
const docIdOfSidecar = (bytes: Uint8Array): string | undefined => {
  let text: string;
  try {
    text = decodeUtf8(bytes, "sidecar");
  } catch {
    return undefined;
  }
  const payload = jsonObject.safeParse(parseJson(text));
  if (!payload.success) return undefined;
  const docId: unknown = payload.data["path"];
  return typeof docId === "string" ? docId : undefined;
};

interface SidecarEntry {
  readonly docId?: string;
  readonly fp: string;
}

export const createStoreWatch = (input: {
  readonly deps: PatchDeps;
  readonly hub: Hub;
  readonly root: () => string;
}): StoreWatch => {
  const { deps, hub, root } = input;
  const storeDirOf = (): string => join(root(), STORE_DIR);
  const metaPathOf = (): string => join(storeDirOf(), META_STORE_FILE);
  const sidecarDirOf = (): string => join(storeDirOf(), SIDECAR_DIR);

  // Meta snapshot: docId -> fingerprint of (tags, sourceUrl). A Map — `__proto__.html`
  // is a legal docId and would poison an object's property bag.
  let metaFps = new Map<string, string>();
  // Sidecar snapshot: file path -> last seen content hash + the docId the file
  // declared (learned lazily; the only way an unlink can still name its doc).
  const sidecars = new Map<string, SidecarEntry>();

  // Reconciles serialize through one chain: a burst of events can't interleave reads
  // against a half-updated snapshot, and a failed reconcile can't poison the queue.
  let tail: Promise<void> = Promise.resolve();
  const enqueue = (work: () => Promise<void>): Promise<void> => {
    tail = tail.then(work, work);
    return tail;
  };

  const adopt = (file: DocMetaFile): Map<string, string> => {
    const next = new Map<string, string>();
    for (const [docId, record] of file.docs) next.set(docId, fingerprintOf(record));
    return next;
  };

  const reconcileMeta = async (): Promise<void> => {
    const file = await readContained(metaPathOf(), root(), deps);
    // Unreadable keeps the snapshot; a corrupt table reads as corrupt, never as empty.
    if (file === undefined || file.corrupt) return;
    const next = adopt(file);
    const changed: string[] = [];
    for (const [docId, fp] of next) {
      if (metaFps.get(docId) !== fp) changed.push(docId);
    }
    for (const docId of metaFps.keys()) {
      if (!next.has(docId)) changed.push(docId);
    }
    metaFps = next;
    for (const docId of changed) hub.publish("doc.meta", { docId });
  };

  const reconcileSidecar = async (path: string): Promise<void> => {
    if (dirname(path) !== sidecarDirOf() || !SIDECAR_NAME.test(basename(path))) return;
    let stat: FileStat;
    try {
      stat = await deps.fs.lstat(path);
    } catch (error: unknown) {
      // Gone is a real event too: a file the store once knew loses its doc's sidecar.
      if (!isMissing(error)) return;
      const entry = sidecars.get(path);
      sidecars.delete(path);
      if (entry?.docId !== undefined) {
        hub.publish("doc.annotations", { docId: entry.docId });
      }
      return;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) return;
    const real = await attempt(() => deps.fs.realpath(path));
    if (real === undefined || !isInside(root(), real)) return;
    const bytes = await attempt(() => deps.fs.readFile(path));
    if (bytes === undefined) return;
    const fp = sha256Hex(bytes);
    const prev = sidecars.get(path);
    if (prev?.fp === fp) return;
    // The docId comes from the file itself; only unparseable content falls back to
    // what was learned before (and a never-seen unparseable file publishes nothing).
    const docId = docIdOfSidecar(bytes) ?? prev?.docId;
    sidecars.set(path, { fp, ...(docId === undefined ? {} : { docId }) });
    if (docId !== undefined) hub.publish("doc.annotations", { docId });
  };

  return {
    // The seed shares the reconcile chain: a wedged table read wedges only store
    // events, and a meta event arriving while the seed is in flight queues behind
    // it instead of racing the baseline merge.
    seed: () =>
      enqueue(async () => {
        const file = await readContained(metaPathOf(), root(), deps);
        if (file === undefined || file.corrupt) return;
        const seeded = adopt(file);
        for (const [docId, fp] of seeded) {
          if (!metaFps.has(docId)) metaFps.set(docId, fp);
        }
      }),
    onMetaFile: () => enqueue(reconcileMeta),
    onSidecarFile: (path) => enqueue(() => reconcileSidecar(path)),
    noteWritten: (written) => {
      if (written.meta !== undefined) {
        metaFps.set(written.target.relative, fingerprintOf(written.meta));
      }
      if (written.sidecarRevision !== undefined) {
        sidecars.set(annotationFileOf(written.target), {
          docId: written.target.relative,
          fp: written.sidecarRevision,
        });
      }
    },
  };
};
