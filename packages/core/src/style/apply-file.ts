// This layer: `hr_apply_style`'s landing orchestration (read theme → lock → swap only the style block → atomic write); no CSS generation.

import { writeAtomic } from "../io/atomic";
import { decodeUtf8, encodeUtf8, readBytes } from "../io/bytes";
import type { PatchOptions } from "../io/contracts";
import { pruneSnapshots, writeSnapshot } from "../io/history";
import { runLocked } from "../io/lock";
import { historyDirOf, resolveTarget, type ResolvedTarget } from "../io/paths";
import { replaceTheme } from "./apply";
import type { ApplyStyleInput, ApplyStyleResult, StyleDeps } from "./contracts";
import { resolveStyle } from "./load";
import { readThemeCss } from "./theme";

const applyToFile = async (
  target: ResolvedTarget,
  css: string,
  deps: StyleDeps,
): Promise<ApplyStyleResult> => {
  const original = await readBytes(deps.fs, target.realPath);
  const outcome = replaceTheme(decodeUtf8(original, target.realPath), css);
  if (!outcome.changed) {
    return { path: target.realPath, bytes: original.length, changed: false };
  }
  // Same chain as patch: snapshot before write, prune after — a style application is also undoable.
  const historyDir = historyDirOf(target);
  await writeSnapshot({ dir: historyDir, workspace: target.workspace, data: original }, deps);
  const bytes = encodeUtf8(outcome.html);
  await writeAtomic({ path: target.realPath, workspace: target.workspace, data: bytes }, deps);
  await pruneSnapshots(deps, historyDir);
  return { path: target.realPath, bytes: bytes.length, changed: true };
};

/** Reuses patch's lock and atomic write: no new write path added, no tmp left on failure. */
export const applyStyle = async (
  input: ApplyStyleInput,
  deps: StyleDeps,
  options: PatchOptions = {},
): Promise<ApplyStyleResult> => {
  const style = await resolveStyle({ id: input.visualId }, deps);
  const css = await readThemeCss(style.themePath, deps);
  const target = await resolveTarget({ workspace: input.workspace, file: input.file }, deps.fs);
  return runLocked(target, deps, options, () => applyToFile(target, css, deps));
};
