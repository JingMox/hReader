// This layer: theme locating and reading for the visual dimension (builtin `themes/` primary, user directory may override); no HTML transformation.

import { join } from "node:path";

import { HrError } from "../hr-error";
import { assertThemeSafe } from "./css";
import type { StyleDeps } from "./contracts";
import { assertStyleId } from "./id";
import {
  builtinThemeDir,
  existsOf,
  readOptionalText,
  styleIo,
  THEME_FILE,
  userThemePath,
} from "./resource";

/** User directory first, repo builtin as fallback: same "nearest override" accounting as the language dimension. */
const themeCandidates = (visualId: string, deps: StyleDeps): readonly string[] => [
  userThemePath(visualId, deps),
  join(builtinThemeDir(visualId, deps), THEME_FILE),
];

export const resolveThemePath = async (visualId: string, deps: StyleDeps): Promise<string> => {
  assertStyleId(visualId);
  for (const path of themeCandidates(visualId, deps)) {
    if (await existsOf(path, deps)) return path;
  }
  throw new HrError(
    "unknown_style",
    `找不到视觉主题：${visualId}（已查用户 ~/.hreader/styles 与内置 themes/）`,
  );
};

/** Pass the static defense line before injection: a theme can only be self-contained offline. */
export const readThemeCss = async (path: string, deps: StyleDeps): Promise<string> => {
  const css = await readOptionalText(path, deps);
  if (css === undefined) throw styleIo("读取主题", path, undefined);
  assertThemeSafe(css);
  return css;
};

/** Theme id → CSS: `applyStyle` doesn't take this path (it uses the `themePath` decided by `resolveStyle`). */
export const loadThemeCss = async (visualId: string, deps: StyleDeps): Promise<string> =>
  readThemeCss(await resolveThemePath(visualId, deps), deps);
