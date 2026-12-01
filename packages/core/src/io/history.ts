// This layer: snapshots of original file bytes (write/list/prune/fetch the most recent); no path validation, no locking.

import { join } from "node:path";

import { mkdirOrFail, writeAtomic } from "./atomic";
import { failureOf, isMissing, unlinkOf } from "./errors";
import { sha256Hex } from "./digest";
import type { PatchDeps } from "./ports";

export const HISTORY_LIMIT = 10;

/** `<first 16 of sha256>-<ts>-<seq>.html`: the hash goes into the name so undo can self-verify "this snapshot wasn't truncated". */
const SNAPSHOT_PATTERN = /^([0-9a-f]{16})-(\d{4}-\d{2}-\d{2}T[\d:.]+Z)-(\d+)\.html$/u;

interface Snapshot {
  readonly name: string;
  readonly hash: string;
  readonly at: string;
  readonly seq: number;
}

const snapshotOf = (name: string): Snapshot | undefined => {
  const matched = SNAPSHOT_PATTERN.exec(name);
  if (matched === null) return undefined;
  return { name, hash: String(matched[1]), at: String(matched[2]), seq: Number(matched[3]) };
};

const sortKey = (snapshot: Snapshot): string =>
  `${snapshot.at}\u0000${String(snapshot.seq).padStart(6, "0")}`;

/** The history directory doesn't exist before the first write: a missing directory means "no snapshots", not a failure. */
const readdirOrEmpty = async (deps: PatchDeps, dir: string): Promise<readonly string[]> => {
  try {
    return await deps.fs.readdir(dir);
  } catch (error: unknown) {
    if (isMissing(error)) return [];
    throw failureOf("读历史目录", dir, error);
  }
};

const nextSeq = (snapshots: readonly Snapshot[], at: string): number => {
  let max = 0;
  for (const snapshot of snapshots) {
    if (snapshot.at === at && snapshot.seq > max) max = snapshot.seq;
  }
  return max + 1;
};

/** Ascending (old → new): the last entry is the one undo restores. */
export const listSnapshots = async (deps: PatchDeps, dir: string): Promise<readonly Snapshot[]> => {
  const snapshots: Snapshot[] = [];
  for (const name of await readdirOrEmpty(deps, dir)) {
    const snapshot = snapshotOf(name);
    if (snapshot !== undefined) snapshots.push(snapshot);
  }
  return snapshots.sort((left, right) => (sortKey(left) < sortKey(right) ? -1 : 1));
};

export const latestOf = (snapshots: readonly Snapshot[]): Snapshot | undefined =>
  snapshots[snapshots.length - 1];

export const writeSnapshot = async (
  input: { readonly dir: string; readonly workspace: string; readonly data: Uint8Array },
  deps: PatchDeps,
): Promise<string> => {
  await mkdirOrFail(deps, input.dir);
  const at = deps.clock.now().toISOString();
  const seq = nextSeq(await listSnapshots(deps, input.dir), at);
  const path = join(input.dir, `${sha256Hex(input.data).slice(0, 16)}-${at}-${String(seq)}.html`);
  await writeAtomic({ path, workspace: input.workspace, data: input.data }, deps);
  return path;
};

/** Keep only the most recent `HISTORY_LIMIT`; prune oldest-to-newest by time order. */
export const pruneSnapshots = async (deps: PatchDeps, dir: string): Promise<void> => {
  const snapshots = await listSnapshots(deps, dir);
  for (const snapshot of snapshots.slice(0, Math.max(0, snapshots.length - HISTORY_LIMIT))) {
    await unlinkOf(deps.fs, join(dir, snapshot.name));
  }
};
