// This layer: style-text landing (validate first → block out-of-bounds and overwrite → atomic write); doesn't generate content, doesn't read corpora.

import { dirname, isAbsolute, relative, resolve } from "node:path";

import { HrError } from "../hr-error";
import { writeAtomic } from "../io/atomic";
import { encodeUtf8 } from "../io/bytes";

import type { StyleDeps, StyleSpec } from "./contracts";
import { existsOf } from "./resource";
import { parseStyleText } from "./spec";

export interface SaveStyleTextInput {
  readonly path: string;
  readonly workspace: string;
  readonly text: string;
  readonly force: boolean;
}

export interface SavedStyle {
  readonly path: string;
  readonly spec: StyleSpec;
}

/** Same accounting as `withinWorkspace` in `packages/cli/src/run.ts`: an `--out` landing outside the workspace is always refused. */
const resolvedPathOf = (path: string, workspace: string): string => {
  const target = resolve(workspace, path);
  const rel = relative(workspace, target);
  // @internal Only reachable cross-drive on Windows (`relative` returns a drive-letter absolute path); this repo's CI only runs POSIX,
  // so real input can't reach this arm.
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new HrError(
      "path_outside_workspace",
      `风格只能写到 workspace 内：${target} 不在 ${workspace}`,
      { paths: [target, workspace] },
    );
  }
  return target;
};

/**
 * Validation before writing: a bad product on disk is worse than a failed write — every later `hr style`
 * would trip on it. Existing files are refused by default (`file_exists`); only `force` overwrites.
 * Parent directories aren't auto-created: a style directory's levels carry semantics
 * (`.hreader/styles/<id>/`), and `mkdir -p`-ing for the user would turn a mistyped path into a
 * legitimate-looking style.
 */
export const saveStyleText = async (
  input: SaveStyleTextInput,
  deps: StyleDeps,
): Promise<SavedStyle> => {
  const path = resolvedPathOf(input.path, input.workspace);
  const spec = parseStyleText(input.text, path);
  if (!input.force && (await existsOf(path, deps))) {
    throw new HrError("file_exists", `目标已存在：${path}（加 --force 覆盖）`, {
      paths: [path],
    });
  }
  if (!(await existsOf(dirname(path), deps))) {
    throw new HrError("invalid_input", `父目录不存在：${dirname(path)}`, {
      paths: [dirname(path)],
    });
  }
  await writeAtomic({ path, workspace: input.workspace, data: encodeUtf8(input.text) }, deps);
  return { path, spec };
};
