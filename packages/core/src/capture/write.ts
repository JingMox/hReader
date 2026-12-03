// This layer: writeCapture — validate (dir charset, asset paths, byte caps) ->
// sanitize -> claim a fresh `<dir>/<slug>/` under the workspace capture lock ->
// land `assets/` files first and `index.html` as the exclusive create that
// publishes the page -> record doc meta. Any failure rolls back only the files
// and directories this call created, so a refused or interrupted capture leaves
// the filesystem as it was and a retry can succeed.

import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { sourceUrlOf } from "../docmeta";
import { HrError } from "../hr-error";
import { assertParentInside, mkdirOrFail } from "../io/atomic";
import { encodeUtf8 } from "../io/bytes";
import type { PatchOptions } from "../io/contracts";
import { createNewFile, createNewFiles } from "../io/create";
import { sha1Hex } from "../io/digest";
import { codeOf, failureOf, isMissing, rmdirQuiet, unlinkQuiet } from "../io/errors";
import { runLocked } from "../io/lock";
import { isInsideOrSelf, realpathOfAncestor } from "../io/paths";
import type { FileStat, PatchDeps } from "../io/ports";
import { setDocMeta } from "../ops/doc-meta-ops";
import { cutAtCodePoint } from "../text/truncate";
import { CAPTURE_LIMITS, type WriteCaptureInput, type WriteCaptureResult } from "./contracts";
import { isCaptureDirSegment, isReservedDirSegment } from "./dir-segment";
import { sanitizeCaptureHtml } from "./sanitize";
import { slugOf } from "./slug";

/** hreader's own store root: a `dir` that resolves into it is refused (matches `resolveTarget`'s gate). */
const STORE_DIR = ".hreader";

/** A caller string inside an error message is scrubbed and capped: hostile input must not repaint a terminal or write a novel into stderr/frames. */
const ECHO_MAX_CODEPOINTS = 80;
/* eslint-disable-next-line no-control-regex -- the scrub deliberately matches control characters. */
const ECHO_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu;

const echoOf = (value: string): string => {
  const scrubbed = value.replace(ECHO_CONTROL, "");
  const cut = cutAtCodePoint(scrubbed, ECHO_MAX_CODEPOINTS);
  return JSON.stringify(cut === scrubbed ? cut : `${cut}…`);
};

const invalidDir = (dir: string): HrError =>
  new HrError(
    "invalid_input",
    `dir 不合法：${echoOf(dir)}（分段只含文字/数字/组合记号、_、- 和单个内部空格，不含点号，最多 ${String(CAPTURE_LIMITS.dirSegments)} 段）`,
    { paths: [{ resolved: dir, embedded: echoOf(dir) }] },
  );

/**
 * `""`/`"."` mean the workspace root; anything else must be clean segments,
 * bounded in count and length. The whole `dir` is NFC-normalized once up
 * front — a caller holding the NFD spelling of a name targets the same
 * directory as the NFC spelling — then split and judged per segment by the
 * shared allowlist (`isCaptureDirSegment`), the same rule listTargets uses to
 * flag selectable dirs.
 */
const dirSegmentsOf = (dir: string): readonly string[] | undefined => {
  if (dir === "" || dir === ".") return [];
  const normalized = dir.normalize("NFC");
  if (Array.from(normalized).length > CAPTURE_LIMITS.dirCodePoints) return undefined;
  const segments = normalized.split("/");
  if (segments.length > CAPTURE_LIMITS.dirSegments) return undefined;
  for (const segment of segments) {
    if (!isCaptureDirSegment(segment)) return undefined;
  }
  return segments;
};

const invalidAssetPath = (path: string): HrError =>
  new HrError(
    "invalid_input",
    `资源路径不合法：${echoOf(path)}（必须是相对 POSIX 路径，无 .. / 绝对路径 / 反斜杠 / NUL，≤${String(CAPTURE_LIMITS.assetPathBytes)} 字节）`,
    { paths: [{ resolved: path, embedded: echoOf(path) }] },
  );

/**
 * Characters Windows names may never carry, all POSIX-legal: `<>:"|?*` (the
 * `:` names an NTFS alternate data stream), the C0 controls and DEL. A synced
 * workspace must not hold them either, so the refusal is unconditional.
 */
/* eslint-disable-next-line no-control-regex -- the C0/DEL match is the whole point of the check. */
const WINDOWS_ILLEGAL_ASSET_CHAR = /[<>:"|?*\u0000-\u001f\u007f]/u;

/**
 * An asset path is relative to the page's `assets/` dir: normalized segments
 * only — no `.`/`..`, no empties, no leading `/`, no NUL, no backslash. With
 * those gates the lexical join below is provably inside `assets/` (there is no
 * `..` left to climb out, and every parent inside the fresh slug dir was
 * created by this call, so no pre-existing symlink can be hit either). Three
 * Windows collisions are refused on every platform, same as `dir` (a synced
 * workspace must not hold them): a segment carrying a Windows-illegal
 * character; a segment whose stem — the part before the FIRST `.`, trimmed of
 * trailing spaces and dots — is a reserved device name (`con .txt` and
 * `aux. .css` still fold to the device); and a segment ending in `.` or ` `
 * (Windows strips the trailer, so `a.png.` and `a.png ` both name `a.png`).
 * Every segment is also byte-capped below NAME_MAX
 * (`CAPTURE_LIMITS.assetSegmentBytes`): the leaf's `createNewFile` staging
 * appends a tmp suffix — and writeFileAtomic another — that together push a
 * longer name past the kernel's 255-byte cap into `io_failure` mid-write.
 */
const assetSegmentsOf = (path: string): readonly string[] | undefined => {
  if (path.includes("\0") || path.includes("\\") || path.startsWith("/")) return undefined;
  if (encodeUtf8(path).length > CAPTURE_LIMITS.assetPathBytes) return undefined;
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") return undefined;
    if (encodeUtf8(segment).length > CAPTURE_LIMITS.assetSegmentBytes) return undefined;
    if (WINDOWS_ILLEGAL_ASSET_CHAR.test(segment)) return undefined;
    const stemEnd = segment.indexOf(".");
    const stem = stemEnd === -1 ? segment : segment.slice(0, stemEnd);
    if (isReservedDirSegment(stem.replace(/[. ]+$/u, ""))) return undefined;
    if (segment.endsWith(".") || segment.endsWith(" ")) return undefined;
  }
  return segments;
};

interface ResolvedDir {
  /** Real landing path of `dir` (nearest existing ancestor's realpath plus the missing tail). */
  readonly dirAbs: string;
  /** POSIX `dir` relative to the real workspace root; `""` for the root itself. */
  readonly dirRel: string;
  /** The workspace's lexical absolute path (for the under-lock re-check). */
  readonly workspaceAbs: string;
  /** The workspace's real path. */
  readonly workspace: string;
}

/**
 * The workspace root must stay a real directory — lstat it so a symlinked or
 * file-shaped root fails closed (realpath alone would silently follow a swap).
 * When `expectedReal` is given, the root's realpath must still match the one
 * the containment proofs were built on: an ancestor swapped under the lock
 * changes that value even though the path text is unchanged.
 */
const assertRealWorkspaceDir = async (
  workspaceAbs: string,
  deps: PatchDeps,
  expectedReal?: string,
): Promise<void> => {
  let stat: FileStat;
  try {
    stat = await deps.fs.lstat(workspaceAbs);
  } catch (error: unknown) {
    throw failureOf("检查 workspace 根", workspaceAbs, error);
  }
  if (stat.isSymbolicLink() || stat.isFile()) {
    throw new HrError(
      "not_a_file",
      `workspace 根必须是真实目录（不接受符号链接或文件）：${workspaceAbs}`,
      { paths: [workspaceAbs] },
    );
  }
  if (expectedReal !== undefined) {
    let realNow: string;
    try {
      realNow = await deps.fs.realpath(workspaceAbs);
    } catch (error: unknown) {
      throw failureOf("realpath", workspaceAbs, error);
    }
    if (realNow !== expectedReal) {
      throw new HrError(
        "not_a_file",
        `workspace 根的真实路径已变化（疑似被替换）：${workspaceAbs}`,
        { paths: [workspaceAbs] },
      );
    }
  }
};

/**
 * The lexical gates ran before this, so the only way out is a symlink on the
 * path: realpath the nearest existing ancestor and require it inside the real
 * workspace — the same ancestor rule `resolveNewTarget` enforces. A `dir` that
 * resolves INTO `.hreader/` through a link is refused too: the segment charset
 * can't spell it, but a symlink still can.
 */
const resolveDir = async (
  input: WriteCaptureInput,
  segments: readonly string[],
  deps: PatchDeps,
): Promise<ResolvedDir> => {
  if (!isAbsolute(input.workspaceRoot)) {
    throw new HrError(
      "invalid_input",
      `workspaceRoot 必须是绝对路径：${echoOf(input.workspaceRoot)}`,
      { paths: [{ resolved: input.workspaceRoot, embedded: echoOf(input.workspaceRoot) }] },
    );
  }
  if (input.workspaceRoot.includes("\0")) {
    throw new HrError("invalid_request", "workspaceRoot 不能含 NUL 字节");
  }
  const workspaceAbs = resolve(input.workspaceRoot);
  await assertRealWorkspaceDir(workspaceAbs, deps);
  let workspaceReal: string;
  try {
    workspaceReal = await deps.fs.realpath(workspaceAbs);
  } catch (error: unknown) {
    throw failureOf("realpath", workspaceAbs, error);
  }
  const lexical = join(workspaceAbs, ...segments);
  const ancestor = await realpathOfAncestor(deps.fs, lexical);
  if (!isInsideOrSelf(workspaceReal, ancestor.real)) {
    throw new HrError(
      "path_outside_workspace",
      `dir 真实路径落在 workspace 外：${echoOf(input.dir)}`,
      { paths: [{ resolved: input.dir, embedded: echoOf(input.dir) }] },
    );
  }
  const dirAbs = join(ancestor.real, ...ancestor.tail);
  const dirRel = relative(workspaceReal, dirAbs).split(sep).join("/");
  if (dirRel === STORE_DIR || dirRel.startsWith(`${STORE_DIR}/`)) {
    throw new HrError("path_outside_workspace", `dir 落在 .hreader 内部：${echoOf(input.dir)}`, {
      paths: [{ resolved: input.dir, embedded: echoOf(input.dir) }],
    });
  }
  return { dirAbs, dirRel, workspaceAbs, workspace: workspaceReal };
};

/** Which dirs on `dir`'s chain are absent — deepest-first, stopping at the first existing ancestor (same walk as `createFromTemplate`). */
const missingDirsOf = async (dir: string, deps: PatchDeps): Promise<string[]> => {
  const missing: string[] = [];
  let cursor: string | undefined = dir;
  while (cursor !== undefined) {
    try {
      await deps.fs.lstat(cursor);
      break;
    } catch (error: unknown) {
      const code = codeOf(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw failureOf("检查目录", cursor, error);
      }
    }
    missing.push(cursor);
    const parent = dirname(cursor);
    cursor = parent === cursor ? undefined : parent;
  }
  return missing;
};

const depthOf = (path: string): number => path.split(/[\\/]/u).length;

interface Landing {
  readonly slug: string;
  readonly slugDir: string;
  /** Present only when the capture carries assets — no empty `assets/` dir is minted otherwise. */
  readonly assetsDir: string | undefined;
}

/**
 * The exclusive claim: inside the capture lock, create `dir`'s missing chain
 * (each created segment recorded for rollback), then lstat-then-mkdir slug
 * candidates — `x`, `x-2`, `x-3`, … — until one was absent a breath ago and is
 * ours now. The check-and-create is atomic under the lock, so two captures of
 * the same title can never take the same name or overwrite each other.
 */
const claimSlugDir = async (
  resolved: ResolvedDir,
  slug: string,
  hasAssets: boolean,
  deps: PatchDeps,
  createdDirs: string[],
): Promise<Landing> => {
  const missing = await missingDirsOf(resolved.dirAbs, deps);
  for (const segment of [...missing].reverse()) {
    // Re-prove each missing segment's parent is inside the workspace before
    // creating it: a swapped ancestor between resolveDir and the mkdir must not
    // redirect the create (same re-check createNewFile does at the file level).
    await assertParentInside(deps, dirname(segment), resolved.workspace);
    await mkdirOrFail(deps, segment);
    createdDirs.push(segment);
  }
  await assertParentInside(deps, resolved.dirAbs, resolved.workspace);
  for (let attempt = 1; attempt <= CAPTURE_LIMITS.slugAttempts; attempt += 1) {
    const name = attempt === 1 ? slug : `${slug}-${String(attempt)}`;
    const candidate = join(resolved.dirAbs, name);
    try {
      await deps.fs.lstat(candidate);
      continue;
    } catch (error: unknown) {
      if (!isMissing(error)) throw failureOf("检查目录", candidate, error);
    }
    await mkdirOrFail(deps, candidate);
    createdDirs.push(candidate);
    return {
      slug: name,
      slugDir: candidate,
      assetsDir: hasAssets ? join(candidate, "assets") : undefined,
    };
  }
  throw new HrError(
    "file_exists",
    `同名目录候选已用尽：${slug}（${String(CAPTURE_LIMITS.slugAttempts)} 个候选全部被占用）`,
  );
};

interface PlannedAsset {
  readonly segments: readonly string[];
  readonly data: Uint8Array;
}

/** The write phase under the lock: asset dirs -> asset files -> the exclusive `index.html` create -> doc meta. */
const writeAll = async (
  input: WriteCaptureInput,
  planned: readonly PlannedAsset[],
  resolved: ResolvedDir,
  landing: Landing,
  data: Uint8Array,
  deps: PatchDeps,
  options: PatchOptions,
  createdDirs: string[],
  createdFiles: string[],
): Promise<void> => {
  const assetsDir = landing.assetsDir;
  if (assetsDir !== undefined) {
    const assetFiles = planned.map((asset) => ({
      path: join(assetsDir, ...asset.segments),
      data: asset.data,
    }));
    const pending = [...new Set([assetsDir, ...assetFiles.map((file) => dirname(file.path))])].sort(
      (a, b) => depthOf(a) - depthOf(b),
    );
    for (const dir of pending) {
      await mkdirOrFail(deps, dir);
      createdDirs.push(dir);
    }
    await createNewFiles(assetFiles, deps, resolved.workspace);
    createdFiles.push(...assetFiles.map((file) => file.path));
  }
  const indexAbs = join(landing.slugDir, "index.html");
  await createNewFile(indexAbs, data, deps, resolved.workspace);
  createdFiles.push(indexAbs);
  const relDoc = [resolved.dirRel, landing.slug, "index.html"]
    .filter((part) => part !== "")
    .join("/");
  const url = input.sourceUrl === undefined ? undefined : sourceUrlOf(input.sourceUrl);
  if (url !== undefined) {
    await setDocMeta(
      { workspace: resolved.workspace, file: relDoc, patch: { sourceUrl: url }, by: "clipper" },
      deps,
      options,
    );
  }
};

export const writeCapture = async (
  input: WriteCaptureInput,
  deps: PatchDeps,
  options: PatchOptions = {},
): Promise<WriteCaptureResult> => {
  if (input.assets.length > CAPTURE_LIMITS.assets) {
    throw new HrError(
      "too_large",
      `资源数 ${String(input.assets.length)} 超过 ${String(CAPTURE_LIMITS.assets)} 上限`,
    );
  }
  const seenPaths = new Set<string>();
  const planned = input.assets.map((asset) => {
    if (seenPaths.has(asset.path)) {
      throw new HrError("invalid_input", `资源路径重复：${echoOf(asset.path)}`, {
        paths: [{ resolved: asset.path, embedded: echoOf(asset.path) }],
      });
    }
    seenPaths.add(asset.path);
    const segments = assetSegmentsOf(asset.path);
    if (segments === undefined) throw invalidAssetPath(asset.path);
    const plannedAsset: PlannedAsset = { segments, data: asset.bytes };
    return plannedAsset;
  });
  const data = encodeUtf8(sanitizeCaptureHtml(input.html));
  const totalBytes =
    data.byteLength + planned.reduce((sum, asset) => sum + asset.data.byteLength, 0);
  if (totalBytes > CAPTURE_LIMITS.totalBytes) {
    throw new HrError(
      "too_large",
      `抓取内容 ${String(totalBytes)} 字节超过 ${String(CAPTURE_LIMITS.totalBytes)} 上限`,
    );
  }
  const segments = dirSegmentsOf(input.dir);
  if (segments === undefined) throw invalidDir(input.dir);
  const resolved = await resolveDir(input, segments, deps);
  const slug = slugOf(input.title);
  // One workspace-scoped lock for the whole capture: slug claim, mkdirs, asset
  // writes, the index create and the meta row all serialize on it — the "same
  // title twice" race is exactly the one it exists to settle.
  const lockPath = join(resolved.workspace, STORE_DIR, "locks", `${sha1Hex("capture")}.lock`);
  const createdDirs: string[] = [];
  const createdFiles: string[] = [];
  try {
    const landing = await runLocked({ lockPath }, deps, options, async () => {
      // Re-check under the lock: a root swapped between resolveDir and the lock
      // acquire must not redirect any mkdir/create below.
      await assertRealWorkspaceDir(resolved.workspaceAbs, deps, resolved.workspace);
      const claimed = await claimSlugDir(
        resolved,
        slug,
        input.assets.length > 0,
        deps,
        createdDirs,
      );
      await writeAll(
        input,
        planned,
        resolved,
        claimed,
        data,
        deps,
        options,
        createdDirs,
        createdFiles,
      );
      return claimed;
    });
    return {
      path: [resolved.dirRel, landing.slug, "index.html"].filter((part) => part !== "").join("/"),
    };
  } catch (error: unknown) {
    for (const file of [...createdFiles].reverse()) await unlinkQuiet(deps.fs, file);
    for (const dir of [...createdDirs].reverse()) await rmdirQuiet(deps.fs, dir);
    throw error;
  }
};
