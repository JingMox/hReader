// This layer: the io sub-module facade (orchestration API + input/result types + default deps); carries no implementation logic.

export type {
  PatchFileInput,
  PatchOptions,
  PatchResult,
  PatchTargetInput,
  UndoResult,
} from "./contracts";
export { writeAtomic } from "./atomic";
export {
  PATH_HIDDEN,
  errorPathsOf,
  substituteErrorPaths,
  workspaceRelativeOf,
} from "./path-display";
export { isInside, isInsideOrSelf, realpathOfAncestor, resolveTarget } from "./paths";
export type { ResolvedTarget } from "./paths";
export { nodePatchDeps } from "./node-fs";
export { patchFile } from "./patch-file";
export type { Clock, FileStat, FileSystem, PatchDeps } from "./ports";
export {
  DENIED,
  effectiveOf,
  levelOfScripts,
  patchDocGrant,
  readDocGrant,
  readGlobalModes,
  settingsPathOf,
  writeDocGrant,
  writeGlobalModes,
} from "./permissions";
export type {
  DocGrant,
  DocGrantPatch,
  EffectivePermissions,
  GlobalModes,
  GlobalModesPatch,
  PermissionMode,
  TrustLevel,
} from "./permissions";
export { undoPatch } from "./undo";
export {
  annotationDirOf,
  annotationFileOf,
  readSidecarFile,
  writeSidecarFile,
} from "./annotation-store";
export type { SidecarFile } from "./annotation-store";
export {
  META_REL,
  META_STORE_FILE,
  metaLockOf,
  metaPathOf,
  readDocMetaAt,
  readDocMetaFile,
  writeDocMetaFile,
} from "./doc-meta-store";
export type { DocMetaFile } from "./doc-meta-store";
