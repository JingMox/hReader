// This layer: the listTargets reply — the configured workspaces plus their
// directory trees, bounded two ways: depth ≤3 levels below each root and ≤500
// entries in total, then a byte fit so the whole answer stays inside the
// 1 MB outbound frame budget (flagged `truncated` either way). Everything the
// picker doesn't need is skipped: `.hreader`, `.git`, `node_modules`, symlinked
// dirs, files, and dirs we can't read — a successful `readdir` is itself the
// "is a real dir" proof, so files and permission-walled dirs simply vanish.

import { join } from "node:path";

import { isCaptureDirSegment, type FileSystem } from "@hreader/core";

import type { HostConfig, HostWorkspace } from "./config";

const TARGETS_DEPTH = 3;
export const TARGETS_ENTRIES = 500;
/** Chrome's native-messaging outbound budget is much larger, but replies are capped at 1 MB per the feature contract. */
export const REPLY_MAX_BYTES = 1024 * 1024;

const SKIP_DIRS: ReadonlySet<string> = new Set([".hreader", ".git", "node_modules"]);

/**
 * One listed directory. `path` is POSIX, relative to the workspace root
 * ("" = the root itself). `selectable` flags whether `path` would pass
 * writeCapture's dir rule as given — every `/`-separated segment NFC'd and
 * allowlisted — so the picker can grey out names writeCapture would refuse
 * (dot-bearing, control/format chars, unnormalizable whitespace). A child of
 * a non-selectable dir is still listed, and its flag judges its own full
 * path — a valid `a.b/ok` descendant can't rescue the picker into sending
 * a refused `dir`.
 */
export interface TargetDir {
  readonly name: string;
  readonly path: string;
  readonly children: TargetDir[];
  readonly selectable: boolean;
}

export interface TargetWorkspace {
  readonly id: string;
  readonly label: string;
  readonly dirs: TargetDir[];
}

interface ListTargets {
  readonly workspaces: TargetWorkspace[];
  truncated: boolean;
}

interface Budget {
  left: number;
  truncated: boolean;
}

/**
 * Scan `names` (the readdir result of `dirAbs`, shared so each dir costs one
 * listing, not two) into dir entries — deepest-first, name-sorted for a
 * stable reply. The budget is spent only on dirs that passed every gate, so
 * `truncated` flips exactly when a real dir couldn't be counted.
 */
const scan = async (
  dirAbs: string,
  dirRel: string,
  depth: number,
  names: readonly string[],
  fsApi: FileSystem,
  budget: Budget,
): Promise<TargetDir[]> => {
  const out: TargetDir[] = [];
  for (const name of [...names].sort()) {
    if (SKIP_DIRS.has(name)) continue;
    const childAbs = join(dirAbs, name);
    try {
      if ((await fsApi.lstat(childAbs)).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    let childNames: readonly string[];
    try {
      childNames = await fsApi.readdir(childAbs);
    } catch {
      continue;
    }
    if (budget.left <= 0) {
      budget.truncated = true;
      return out;
    }
    budget.left -= 1;
    const childRel = dirRel === "" ? name : `${dirRel}/${name}`;
    out.push({
      name,
      path: childRel,
      selectable: childRel
        .split("/")
        .every((segment) => isCaptureDirSegment(segment.normalize("NFC"))),
      children:
        depth >= TARGETS_DEPTH
          ? []
          : await scan(childAbs, childRel, depth + 1, childNames, fsApi, budget),
    });
  }
  return out;
};

/**
 * A workspace whose root can't be listed (deleted, dangling link, unreadable)
 * still shows in the picker with `dirs: []` — the registry said it exists; its
 * tree is just empty. Depth 1 starts at the root's children: the root row is
 * the workspace's own `dir: ""`.
 */
const targetsOfWorkspace = async (
  workspace: HostWorkspace,
  fsApi: FileSystem,
  budget: Budget,
): Promise<TargetWorkspace> => {
  let names: readonly string[];
  try {
    names = await fsApi.readdir(workspace.path);
  } catch {
    return { id: workspace.id, label: workspace.label, dirs: [] };
  }
  return {
    id: workspace.id,
    label: workspace.label,
    dirs: await scan(workspace.path, "", 1, names, fsApi, budget),
  };
};

/** Remove the rightmost deepest leaf across all workspaces; `false` = nothing left to drop. */
const dropLastLeaf = (workspaces: TargetWorkspace[]): boolean => {
  const dropFrom = (dirs: TargetDir[]): boolean => {
    const last = dirs[dirs.length - 1];
    return last !== undefined && (dropFrom(last.children) || dirs.pop() !== undefined);
  };
  for (let i = workspaces.length - 1; i >= 0; i -= 1) {
    const workspace = workspaces[i];
    if (workspace !== undefined && dropFrom(workspace.dirs)) return true;
  }
  return false;
};

const replySize = (workspaces: readonly TargetWorkspace[], truncated: boolean): number =>
  new TextEncoder().encode(JSON.stringify({ workspaces, truncated })).byteLength;

/**
 * The byte fit, extracted so the cap is testable without a giant fixture: drop
 * the deepest rightmost leaves until the serialized reply fits `maxBytes`.
 * `truncated` flips true the moment a single leaf has to go.
 */
export const fitTargets = (
  workspaces: TargetWorkspace[],
  truncated: boolean,
  maxBytes: number,
): ListTargets => {
  let out = truncated;
  while (replySize(workspaces, out) > maxBytes && dropLastLeaf(workspaces)) {
    out = true;
  }
  return { workspaces, truncated: out };
};

/**
 * Walk every configured workspace under the shared entry budget, then fit the
 * reply to the outbound byte cap. The reply carries ids/labels and workspace-
 * relative paths only — absolute host paths never leave the host.
 */
export const listTargets = async (config: HostConfig, fsApi: FileSystem): Promise<ListTargets> => {
  const budget: Budget = { left: TARGETS_ENTRIES, truncated: false };
  const workspaces: TargetWorkspace[] = [];
  for (const workspace of config.workspaces) {
    workspaces.push(await targetsOfWorkspace(workspace, fsApi, budget));
    if (budget.left <= 0) break;
  }
  return fitTargets(workspaces, budget.truncated, REPLY_MAX_BYTES);
};
