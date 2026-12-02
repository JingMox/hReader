// This layer: the race window between writeAtomic's two parent re-checks and the
// concurrent patchDocGrant table merge; the retarget is injected through the fake fs
// lstat hook, and lock exclusivity trusts only real fs open(wx).

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { TMP_PREFIX, writeAtomic } from "../../src/io/atomic";
import { encodeUtf8 } from "../../src/io/bytes";
import { nodePatchDeps } from "../../src/io/node-fs";
import { resolveTarget } from "../../src/io/paths";
import { patchDocGrant, readDocGrant } from "../../src/io/permissions";
import {
  codeOfAsync,
  depsOf,
  fakeFs,
  fixedClock,
  realDirOf,
  recordingSleep,
  withWorkspace,
} from "./harness";

const WORKSPACE = "/ws";
const DOC = `${WORKSPACE}/a.html`;
const DEAD_PID = 999_999;
const tmpName = (pid: number, rest: string): string =>
  `${WORKSPACE}/${TMP_PREFIX}${String(pid)}.0123456789ab.${rest}`;

const depsAt = (fake: ReturnType<typeof fakeFs>): ReturnType<typeof depsOf> => {
  const clock = fixedClock(0);
  return depsOf(fake.port, clock.clock, recordingSleep(clock).sleep);
};

describe("writeAtomic · retargeting between the two parent re-checks", () => {
  it("should abort the landing when the parent is retargeted outside mid-write", async () => {
    // Re-check order: assertParentInside → removeStaleTmp → assertTargetNotLink → assertParentInside.
    // removeStaleTmp's lstat on the old tmp is the only fs surface between the two
    // re-checks — use it to swap the parent for an outside link; the second re-check
    // must stop it and writeFileAtomic must not happen.
    const stale = tmpName(DEAD_PID, "a.html");
    const fake = fakeFs({ [DOC]: "old", [stale]: "half" });
    fake.state.dirs.add("/outside");
    fake.once(
      "lstat",
      (path) => path === stale,
      () => {
        fake.state.links.set(WORKSPACE, "/outside");
      },
    );

    const code = await codeOfAsync(() =>
      writeAtomic({ path: DOC, workspace: WORKSPACE, data: encodeUtf8("new") }, depsAt(fake)),
    );

    expect(code).toBe("path_outside_workspace");
    expect(fake.state.files.get(DOC)).toEqual(encodeUtf8("old"));
    expect(fake.state.log.some((line) => line.startsWith("writeFileAtomic:"))).toBe(false);
  });

  it("should not leak tmp or partially-written files after a refused landing", async () => {
    // The refusal happens before the fake fs's single landing step: besides the original
    // file and the (already swept) old tmp trace, the directory must not gain any
    // `.hr-tmp` / numeric-suffix residue — on a real disk that is the "half-written file".
    const fake = fakeFs({ [DOC]: "old" });
    fake.state.dirs.delete(WORKSPACE);
    fake.state.dirs.add("/elsewhere");

    await codeOfAsync(() =>
      writeAtomic({ path: DOC, workspace: WORKSPACE, data: encodeUtf8("new") }, depsAt(fake)),
    );

    const residue = [...fake.state.files.keys()].filter(
      (name) => name.includes(TMP_PREFIX) || /\.\d+$/u.test(name),
    );
    expect(residue).toEqual([]);
    expect(fake.state.files.get(DOC)).toEqual(encodeUtf8("old"));
  });
});

describe("patchDocGrant · concurrent table merge", () => {
  it("should keep both grants when two patchDocGrant calls race on the shared table", async () => {
    await withWorkspace(async (dir) => {
      const workspace = await realDirOf(dir);
      // resolveTarget requires the target to exist: land two foreign documents first —
      // grants are recorded per path, one per document.
      await writeFile(join(workspace, "a.html"), "seed");
      await writeFile(join(workspace, "b.html"), "seed");
      const targetA = await resolveTarget({ workspace, file: "a.html" }, nodePatchDeps.fs);
      const targetB = await resolveTarget({ workspace, file: "b.html" }, nodePatchDeps.fs);
      const bytes = encodeUtf8("irrelevant");

      // trust.lock serializes read-modify-write: both grants must land, instead of the
      // later one overwriting the whole table back to {}.
      await Promise.all([
        patchDocGrant(
          { target: targetA, patch: { scripts: true, network: false }, bytes },
          nodePatchDeps,
        ),
        patchDocGrant(
          { target: targetB, patch: { scripts: false, network: true }, bytes },
          nodePatchDeps,
        ),
      ]);

      expect(await readDocGrant({ target: targetA, bytes }, nodePatchDeps)).toEqual({
        scripts: true,
        network: false,
      });
      expect(await readDocGrant({ target: targetB, bytes }, nodePatchDeps)).toEqual({
        scripts: false,
        network: true,
      });
      const table: unknown = JSON.parse(
        await readFile(join(workspace, ".hreader", "trust.json"), "utf8"),
      );
      expect(Object.keys(table as Record<string, unknown>).sort()).toEqual(
        ["a.html", "b.html"].sort(),
      );
    });
  });
});
