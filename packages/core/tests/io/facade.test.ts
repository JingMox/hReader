// This layer: the executable form of the layering gates — the facade export surface, the
// pure layer importing no io/node:*, and only node-fs touching node:fs.

import { join } from "node:path";
import { readdir, readFile, stat } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import * as ioFacade from "../../src/io";
import * as pureFacade from "../../src/ops/patch-node";
import * as rootEntry from "../../src/index";

const SRC = join(import.meta.dirname, "..", "..", "src");
const PURE_DIR = join(SRC, "ops", "patch-node");

const walk = async (dir: string): Promise<string[]> => {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    files.push(...((await stat(path)).isDirectory() ? await walk(path) : [path]));
  }
  return files;
};

const importsIn = async (path: string): Promise<string[]> => {
  const text = await readFile(path, "utf8");
  return [...text.matchAll(/from\s+"([^"]+)"/gu)].flatMap((matched) => matched[1] ?? []);
};

const relevant = (specifier: string): boolean =>
  specifier.startsWith("node:") || /(^|\/)io(\/|$)/u.test(specifier) || specifier === "../io";

describe("facade export surface", () => {
  it("should expose exactly the io orchestrator surface", () => {
    // The second spelling of the same public surface is in
    // `packages/core/tests/entry-points.test.ts` (the exact set of the root barrel):
    // adding an export to the io facade means changing both, or only this half goes red.
    expect(Object.keys(ioFacade).sort()).toEqual([
      "DENIED",
      "META_REL",
      "META_STORE_FILE",
      "PATH_HIDDEN",
      "annotationDirOf",
      "annotationFileOf",
      "effectiveOf",
      "errorPathsOf",
      "isInside",
      "isInsideOrSelf",
      "levelOfScripts",
      "metaLockOf",
      "metaPathOf",
      "nodePatchDeps",
      "patchDocGrant",
      "patchFile",
      "readDocGrant",
      "readDocMetaAt",
      "readDocMetaFile",
      "readGlobalModes",
      "readSidecarFile",
      "realpathOfAncestor",
      "resolveTarget",
      "settingsPathOf",
      "substituteErrorPaths",
      "undoPatch",
      "workspaceRelativeOf",
      "writeAtomic",
      "writeDocGrant",
      "writeDocMetaFile",
      "writeGlobalModes",
      "writeSidecarFile",
    ]);
  });

  it("should expose exactly applyPatch and parseFragment from the pure layer", () => {
    expect(Object.keys(pureFacade).sort()).toEqual(["applyPatch", "parseFragment"]);
  });

  it("should re-export the patch surface from the package entry", () => {
    expect(Object.keys(rootEntry)).toEqual(
      expect.arrayContaining([
        "applyPatch",
        "parseFragment",
        "patchFile",
        "undoPatch",
        "nodePatchDeps",
      ]),
    );
  });
});

describe("pure-layer isolation", () => {
  it("should keep ops/patch-node free of fs and io imports", async () => {
    const files = await walk(PURE_DIR);
    const offenders: string[] = [];
    for (const file of files) {
      for (const specifier of await importsIn(file)) {
        if (relevant(specifier) || specifier.includes("node-fs"))
          offenders.push(`${file}: ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("should confine node:fs to node-fs.ts", async () => {
    const files = await walk(SRC);
    const offenders: string[] = [];
    for (const file of files) {
      const text = await readFile(file, "utf8");
      if (text.includes('"node:fs') || text.includes("'node:fs")) {
        offenders.push(file.slice(SRC.length + 1));
      }
    }
    // server/'s own fs access (daemon.json) is a separate layer, not routed via io/node-fs.
    expect(offenders).toEqual(["io/node-fs.ts", "server/daemon.ts"]);
  });
});
