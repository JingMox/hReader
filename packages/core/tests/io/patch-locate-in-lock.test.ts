// Locating happens inside the lock: `patch`'s target must be located on **the very bytes
// being written this time**.
// ① One patch `readFile`s the target file exactly **once** — reading twice would open a
//    "locate on A, write back B" window;
// ② when the file is `mv`-swapped before the lock is taken, locating sees **the new bytes
//    inside the lock**: it either patches a node in the new tree or fails with
//    `node_not_found`; it can **never** "patch the one in the old tree". The timing is
//    built with the `open` port hook (the lock's `open` must precede the in-lock
//    `readFile`), no sleeps — so it is deterministic.
//
// Assertions pin externally observable things: the `readFile` call count on the port, the
// bytes the request function receives, and the landed bytes.

import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { nodePatchDeps, patchFile, type FileSystem, type PatchDeps } from "../../src/io";
import { readTextAt, withWorkspace, writeTextAt } from "./harness";

const FILE = "a.html";

const docWith = (body: string): string =>
  [
    "<!doctype html>",
    "<html><head><title>t</title></head><body>",
    `<article data-hr-id="hr-root">${body}</article>`,
    "</body></html>",
  ].join("\n");

/** The old tree has only `p1`; the new tree's paragraph id is `p9` — if locating happened outside the lock it would necessarily miss or patch the wrong node. */
const OLD_TREE = docWith('<p data-hr-id="p1">旧树</p>');
const NEW_TREE = docWith('<p data-hr-id="p9">新树</p>');

const depsWith = (fs: FileSystem): PatchDeps => ({ ...nodePatchDeps, fs });

/** Record every `readFile` path: the number of times `patch` reads the target file is the criterion for "which bytes locating uses". */
const countingDeps = (reads: string[]): PatchDeps => {
  const base = nodePatchDeps;
  return depsWith({
    ...base.fs,
    readFile: (path) => {
      reads.push(path);
      return base.fs.readFile(path);
    },
  });
};

/** Swap the whole document at the moment of `open(lock)`: this is exactly the "swapped by mv before the lock" timing. */
const swappingDeps = (staging: string, file: string, swapped: () => void): PatchDeps => {
  const base = nodePatchDeps;
  return depsWith({
    ...base.fs,
    open: (path) => {
      if (path.endsWith(".lock")) {
        swapped();
        renameSync(staging, file);
      }
      return base.fs.open(path);
    },
  });
};

describe("patch · the target file is read exactly once", () => {
  it("should read the target file exactly once", async () => {
    await withWorkspace(async (dir) => {
      await writeTextAt(join(dir, FILE), OLD_TREE);
      const reads: string[] = [];

      const result = await patchFile(
        {
          workspace: dir,
          file: FILE,
          request: { targetId: "p1", action: "replace", html: '<p data-hr-id="p1">改了</p>' },
        },
        countingDeps(reads),
      );

      expect(result.changed).toBe(true);
      expect(reads.filter((path) => path.endsWith(FILE))).toHaveLength(1);
    });
  });
});

describe("patch · mv-swapped before locking: the locator must see the bytes inside the lock", () => {
  it("should locate inside the lock, so the edit lands in the new tree (never the old one)", async () => {
    await withWorkspace(async (dir) => {
      const file = join(dir, FILE);
      await writeTextAt(file, OLD_TREE);
      const staging = join(dir, "staging.html");
      writeFileSync(staging, NEW_TREE);
      const seen: string[] = [];
      let swaps = 0;

      await patchFile(
        {
          workspace: dir,
          file: FILE,
          request: (html) => {
            seen.push(html);
            const targetId = html.includes('data-hr-id="p9"') ? "p9" : "p1";
            return { targetId, action: "replace", html: '<p data-hr-id="p9">新内容</p>' };
          },
        },
        swappingDeps(staging, file, () => {
          swaps += 1;
        }),
      );

      // The hook must actually have fired, or this case runs on nothing.
      expect(swaps).toBeGreaterThan(0);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain("新树");
      const after = await readTextAt(file);
      expect(after).toContain("新内容");
      expect(after).not.toContain("旧树");
    });
  });
});
