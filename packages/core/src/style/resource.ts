// This layer: style-resource location and reading (`style.yaml`/`theme.css` probing + error-code mapping); doesn't parse content.

import { join } from "node:path";

import { HrError } from "../hr-error";
import { decodeUtf8 } from "../io/bytes";
import { isMissing } from "../io/errors";
import type { StyleDeps } from "./contracts";

export const STYLE_FILE = "style.yaml";

export const THEME_FILE = "theme.css";

/** Same value as `io/paths.ts`'s `STORE_DIR`: hreader's storage root must agree in both places. */
const PROJECT_DIR = ".hreader";

const USER_STYLES = "styles";

/** An unreadable style resource ≠ an unreadable document: a dedicated code lets callers say "your style file is broken". */
export const styleIo = (action: string, path: string, error: unknown): HrError =>
  new HrError("style_io_failure", `${action}失败：${path}`, { cause: error, paths: [path] });

export const projectStylePath = (deps: StyleDeps): string =>
  join(deps.projectRoot, PROJECT_DIR, STYLE_FILE);

export const userStyleDir = (id: string, deps: StyleDeps): string =>
  join(deps.home, PROJECT_DIR, USER_STYLES, id);

export const userStylesRoot = (deps: StyleDeps): string =>
  join(deps.home, PROJECT_DIR, USER_STYLES);

export const userThemePath = (id: string, deps: StyleDeps): string =>
  join(userStyleDir(id, deps), THEME_FILE);

export const builtinThemeDir = (id: string, deps: StyleDeps): string => join(deps.stylesRoot, id);

/** Missing file returns `undefined` ("absent at this level" is a normal path); everything else is `style_io_failure`. */
export const readOptionalText = async (
  path: string,
  deps: StyleDeps,
): Promise<string | undefined> => {
  try {
    return decodeUtf8(await deps.fs.readFile(path), path);
  } catch (error: unknown) {
    if (isMissing(error)) return undefined;
    throw styleIo("读取风格资源", path, error);
  }
};

/** Missing file = `false` ("absent at this level" is normal); all other errors are `style_io_failure`. */
export const existsOf = async (path: string, deps: StyleDeps): Promise<boolean> => {
  try {
    await deps.fs.lstat(path);
    return true;
  } catch (error: unknown) {
    if (isMissing(error)) return false;
    throw styleIo("探测风格资源", path, error);
  }
};

/** Missing directory = empty set; a real `readdir` failure still bubbles into `style_io_failure`. */
export const listDirsOrEmpty = async (dir: string, deps: StyleDeps): Promise<readonly string[]> => {
  try {
    return await deps.fs.readdir(dir);
  } catch (error: unknown) {
    if (isMissing(error)) return [];
    throw styleIo("读风格目录", dir, error);
  }
};
