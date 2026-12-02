// This layer: style resolution and discovery (explicit path > project > user > builtin; same id replaces whole); doesn't compile, doesn't change HTML.

import { dirname, join } from "node:path";

import { HrError } from "../hr-error";
import { errorPathsOf } from "../io/path-display";
import type {
  LoadedStyle,
  LoadStyleInput,
  StyleDeps,
  StyleDiagnostic,
  StyleDiscovery,
  StyleSource,
  StyleSpec,
} from "./contracts";
import { assertStyleId } from "./id";
import { DEFAULT_STYLE_ID, findBuiltinStyle } from "./presets";
import {
  existsOf,
  listDirsOrEmpty,
  projectStylePath,
  readOptionalText,
  STYLE_FILE,
  THEME_FILE,
  userStyleDir,
  userStylesRoot,
} from "./resource";
import { parseStyleText } from "./spec";
import { messageOf } from "./text";
import { resolveThemePath } from "./theme";

/** A `theme.css` in the style file's own directory wins; otherwise fall back to `inherits_visual`. */
const themePathOf = async (
  spec: StyleSpec,
  ownDir: string | undefined,
  deps: StyleDeps,
): Promise<string> => {
  if (ownDir !== undefined && (await existsOf(join(ownDir, THEME_FILE), deps))) {
    return join(ownDir, THEME_FILE);
  }
  return resolveThemePath(spec.inheritsVisual, deps);
};

const loadFrom = async (
  path: string,
  deps: StyleDeps,
  source: StyleSource,
): Promise<LoadedStyle | undefined> => {
  const text = await readOptionalText(path, deps);
  if (text === undefined) return undefined;
  const spec = parseStyleText(text, path);
  return { spec, source, themePath: await themePathOf(spec, dirname(path), deps) };
};

const unknownStyleOf = (id: string): HrError =>
  new HrError("unknown_style", `四个来源都找不到风格：${id}（显式路径/项目/用户/内置）`);

const explicitStyleOf = async (
  path: string,
  id: string | undefined,
  deps: StyleDeps,
): Promise<LoadedStyle> => {
  const found = await loadFrom(path, deps, "explicit");
  if (found === undefined) {
    throw new HrError("not_a_file", `显式风格文件不存在：${path}`, { paths: [path] });
  }
  if (id !== undefined && id !== found.spec.id) {
    throw new HrError(
      "invalid_style",
      `显式路径里的 id（${found.spec.id}）与请求的 id（${id}）不一致`,
    );
  }
  return found;
};

/** A project-level file only overrides at "same id": its id winning mustn't topple another style the user wanted. */
const projectStyleOf = async (id: string, deps: StyleDeps): Promise<LoadedStyle | undefined> => {
  const found = await loadFrom(projectStylePath(deps), deps, "project");
  return found?.spec.id === id ? found : undefined;
};

const userStyleOf = async (id: string, deps: StyleDeps): Promise<LoadedStyle | undefined> => {
  const found = await loadFrom(join(userStyleDir(id, deps), STYLE_FILE), deps, "user");
  if (found !== undefined && found.spec.id !== id) {
    throw new HrError("invalid_style", `目录名 ${id} 与文件里的 id ${found.spec.id} 不一致`);
  }
  return found;
};

/**
 * The single resolution chain: both `loadStyle` (language dimension) and `applyStyle` (visual dimension)
 * must go through here — otherwise "loadable styles" and "reskinnable styles" would diverge.
 */
export const resolveStyle = async (
  input: LoadStyleInput,
  deps: StyleDeps,
): Promise<LoadedStyle> => {
  const { path } = input;
  if (path !== undefined) return explicitStyleOf(path, input.id, deps);
  const id = input.id ?? DEFAULT_STYLE_ID;
  assertStyleId(id);
  const project = await projectStyleOf(id, deps);
  if (project !== undefined) return project;
  const user = await userStyleOf(id, deps);
  if (user !== undefined) return user;
  const builtin = findBuiltinStyle(id);
  if (builtin === undefined) throw unknownStyleOf(id);
  return {
    spec: builtin,
    source: "builtin",
    themePath: await resolveThemePath(builtin.inheritsVisual, deps),
  };
};

/** The public entry of style loading (same behavior as `resolveStyle`, separate signature so two names don't point at one value). */
export const loadStyle = (input: LoadStyleInput, deps: StyleDeps): Promise<LoadedStyle> =>
  resolveStyle(input, deps);

interface DiscoveryState {
  readonly styles: StyleSpec[];
  readonly diagnostics: StyleDiagnostic[];
}

/** One bad file mustn't take down all: each file becomes its own diagnostic. */
const collectFrom = async (path: string, deps: StyleDeps, state: DiscoveryState): Promise<void> => {
  try {
    const text = await readOptionalText(path, deps);
    if (text === undefined) return;
    state.styles.push(parseStyleText(text, path));
  } catch (error: unknown) {
    const diagnostic: StyleDiagnostic = {
      path,
      reason: messageOf(error),
      paths: errorPathsOf(error),
    };
    // `reason` may embed `path`; the error's declarations ride along (non-enumerable) so a presentation
    // boundary can substitute them — same contract as `HrError.paths` / `TemplateDiagnostic.paths`.
    Object.defineProperty(diagnostic, "paths", { enumerable: false });
    state.diagnostics.push(diagnostic);
  }
};

export const discoverStyles = async (deps: StyleDeps): Promise<StyleDiscovery> => {
  const state: DiscoveryState = { styles: [], diagnostics: [] };
  await collectFrom(projectStylePath(deps), deps, state);
  const root = userStylesRoot(deps);
  const names = [...(await listDirsOrEmpty(root, deps))].sort();
  for (const name of names) {
    await collectFrom(join(root, name, STYLE_FILE), deps, state);
  }
  return { styles: state.styles, diagnostics: state.diagnostics };
};
