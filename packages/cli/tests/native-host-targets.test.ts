// This layer covers the listTargets bounds the protocol tests can't reach
// cheaply: the 500-entry shared budget, the 1 MB reply fit (drop deepest
// rightmost leaves until it fits), a workspace whose root can't be listed,
// and the per-dir `selectable` flag + capture parity.

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { writeCapture } from "@hreader/core";

import {
  codeOfAsync,
  depsOf,
  fakeFs,
  fixedClock,
  recordingSleep,
} from "../../core/tests/io/harness.ts";
import type { HostConfig } from "../src/native-host/config";
import {
  fitTargets,
  listTargets,
  REPLY_MAX_BYTES,
  TARGETS_ENTRIES,
  type TargetDir,
  type TargetWorkspace,
} from "../src/native-host/targets";

const configOf = (workspaces: readonly { id: string; path: string }[]): HostConfig => ({
  version: 1,
  workspaces: workspaces.map((w) => ({ ...w, realPath: w.path, label: w.id })),
});

const namesOf = (dirs: readonly TargetDir[]): string[] => dirs.map((d) => d.name);

describe("listTargets · entry budget", () => {
  it("should truncate at TARGETS_ENTRIES across workspaces and flag it", async () => {
    const fake = fakeFs({});
    fake.state.dirs.add("/a");
    for (let i = 0; i < TARGETS_ENTRIES + 50; i += 1) {
      fake.state.dirs.add(`/a/d${String(i).padStart(3, "0")}`);
    }
    fake.state.dirs.add("/b");
    fake.state.dirs.add("/b/d000");
    const reply = await listTargets(
      configOf([
        { id: "a", path: "/a" },
        { id: "b", path: "/b" },
      ]),
      fake.port,
    );
    const count = (dirs: readonly TargetDir[]): number =>
      dirs.reduce((sum, d) => sum + 1 + count(d.children), 0);
    const total = reply.workspaces.reduce((sum, w) => sum + count(w.dirs), 0);
    expect(reply.truncated).toBe(true);
    expect(total).toBeLessThanOrEqual(TARGETS_ENTRIES);
    // Second workspace: the shared budget ran dry mid-walk (early break).
    expect(reply.workspaces.length).toBe(1);
  });

  it("should keep an unreadable workspace visible with an empty tree", async () => {
    const fake = fakeFs({});
    // "/gone" is never added to dirs: readdir throws ENOENT.
    const reply = await listTargets(configOf([{ id: "gone", path: "/gone" }]), fake.port);
    expect(reply.workspaces).toEqual([{ id: "gone", label: "gone", dirs: [] }]);
    expect(reply.truncated).toBe(false);
  });

  it("should skip a listed entry whose lstat throws (raced-away dir)", async () => {
    const fake = fakeFs({});
    fake.state.dirs.add("/w");
    fake.state.dirs.add("/w/gone");
    fake.state.dirs.add("/w/stays");
    fake.fail("lstat", new Error("race"), (path) => path === "/w/gone");
    const reply = await listTargets(configOf([{ id: "w", path: "/w" }]), fake.port);
    expect(namesOf(reply.workspaces[0]?.dirs ?? [])).toEqual(["stays"]);
  });
});

describe("listTargets · selectable", () => {
  it("should flag unicode names selectable and dot/control names not", async () => {
    const fake = fakeFs({});
    fake.state.dirs.add("/w");
    for (const dir of [
      "/w/论文",
      "/w/a.b",
      "/w/a.b/ok",
      "/w/.hidden",
      "/w/正常",
      "/w/正常/子目录",
      "/w/bad\u202ename",
      "/w/__proto__",
      "/w/Cafe\u0301",
    ]) {
      fake.state.dirs.add(dir);
    }
    const reply = await listTargets(configOf([{ id: "w", path: "/w" }]), fake.port);
    const dirs = reply.workspaces[0]?.dirs ?? [];
    const byName = new Map(dirs.map((dir) => [dir.name, dir]));
    expect(byName.get("论文")?.selectable).toBe(true);
    expect(byName.get("正常")?.selectable).toBe(true);
    expect(byName.get("__proto__")?.selectable).toBe(true);
    expect(byName.get("a.b")?.selectable).toBe(false);
    expect(byName.get("bad\u202ename")?.selectable).toBe(false);
    // Dot-dirs outside the skip list are still listed — just not selectable.
    expect(byName.has(".hidden")).toBe(true);
    expect(byName.get(".hidden")?.selectable).toBe(false);
    // Each entry is judged by its own full path: a valid child under an
    // invalid parent is not selectable either.
    const ok = byName.get("a.b")?.children.find((dir) => dir.name === "ok");
    expect(ok?.selectable).toBe(false);
    const nested = byName.get("正常")?.children.find((dir) => dir.name === "子目录");
    expect(nested?.selectable).toBe(true);
    // An NFD on-disk name normalizes to a capturable segment — selectable
    // predicts what capture will accept, not the raw byte spelling.
    expect(byName.get("Cafe\u0301")?.selectable).toBe(true);
  });

  it("should flag Windows reserved names and over-byte segments not selectable", async () => {
    const fake = fakeFs({});
    fake.state.dirs.add("/w");
    for (const dir of [
      "/w/con",
      "/w/aux",
      "/w/com1",
      "/w/NUL",
      "/w/lpt³",
      "/w/con/ok",
      `/w/${"𠀋".repeat(64)}`,
      "/w/console",
      "/w/COM10",
    ]) {
      fake.state.dirs.add(dir);
    }
    const reply = await listTargets(configOf([{ id: "w", path: "/w" }]), fake.port);
    const byName = new Map((reply.workspaces[0]?.dirs ?? []).map((dir) => [dir.name, dir]));
    for (const name of ["con", "aux", "com1", "NUL", "lpt³", "𠀋".repeat(64)]) {
      expect(byName.get(name)?.selectable, name).toBe(false);
    }
    // A valid child under a reserved parent still judges its own full path.
    expect(byName.get("con")?.children.find((dir) => dir.name === "ok")?.selectable).toBe(false);
    // Lookalikes are plain dirs and stay selectable.
    expect(byName.get("console")?.selectable).toBe(true);
    expect(byName.get("COM10")?.selectable).toBe(true);
  });

  it("should agree with capture on every listed dir (selectable parity)", async () => {
    const pool = [
      "a",
      "B",
      "中",
      "é",
      "0",
      "_",
      "-",
      " ",
      ".",
      "e\u0301",
      "\u0301",
      "\u00a0",
      "\u202e",
      "\u200b",
      "\\",
      "\0",
      "__proto__",
      "constructor",
      "con",
      "aux",
      "com1",
      "lpt³",
      "𠀋",
    ];
    const nameArb = fc
      .array(fc.constantFrom(...pool), { minLength: 1, maxLength: 5 })
      .map((chars) => chars.join(""))
      .filter((name) => name !== "." && name !== ".." && !name.includes("/"));
    const pathArb = fc
      .array(nameArb, { minLength: 1, maxLength: 2 })
      .map((segments) => segments.join("/"));
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(pathArb, { minLength: 1, maxLength: 10 }), async (paths) => {
        const fake = fakeFs({});
        fake.state.dirs.add("/w");
        for (const path of paths) {
          let acc = "/w";
          for (const segment of path.split("/")) {
            acc = `${acc}/${segment}`;
            fake.state.dirs.add(acc);
          }
        }
        const reply = await listTargets(configOf([{ id: "w", path: "/w" }]), fake.port);
        const flat: TargetDir[] = [];
        const walk = (dirs: readonly TargetDir[]): void => {
          for (const dir of dirs) {
            flat.push(dir);
            walk(dir.children);
          }
        };
        walk(reply.workspaces[0]?.dirs ?? []);
        const clock = fixedClock(0);
        const deps = depsOf(fake.port, clock.clock, recordingSleep(clock).sleep);
        for (const dir of flat) {
          const code = await codeOfAsync(() =>
            writeCapture(
              { workspaceRoot: "/w", dir: dir.path, title: "t", html: "<p>x</p>", assets: [] },
              deps,
            ),
          );
          expect(
            code === "no_throw",
            `dir ${JSON.stringify(dir.path)} selectable=${String(dir.selectable)}`,
          ).toBe(dir.selectable);
        }
      }),
      { numRuns: 30 },
    );
  });

  it("should still cap the reply at 1 MB with the selectable field counted", async () => {
    const fake = fakeFs({});
    fake.state.dirs.add("/w");
    // ~4 KB names × 300 dirs ≈ 1.2 MB before the fit — over budget only if the
    // serialized reply (selectable included) is what gets measured.
    for (let i = 0; i < 300; i += 1) {
      fake.state.dirs.add(`/w/${"x".repeat(4000)}${String(i).padStart(3, "0")}`);
    }
    const reply = await listTargets(configOf([{ id: "w", path: "/w" }]), fake.port);
    expect(reply.truncated).toBe(true);
    const bytes = new TextEncoder().encode(
      JSON.stringify({ workspaces: reply.workspaces, truncated: reply.truncated }),
    );
    expect(bytes.byteLength).toBeLessThanOrEqual(REPLY_MAX_BYTES);
    expect(JSON.stringify(reply.workspaces)).toContain('"selectable":false');
  });
});

describe("fitTargets", () => {
  const ws = (id: string, dirs: TargetDir[]): TargetWorkspace => ({
    id,
    label: id,
    dirs,
  });
  const leaf = (name: string, children: TargetDir[] = []): TargetDir => ({
    name,
    path: name,
    children,
    selectable: true,
  });

  it("should pass through a reply that already fits", () => {
    const workspaces = [ws("a", [leaf("x")])];
    const reply = fitTargets(workspaces, false, REPLY_MAX_BYTES);
    expect(reply.truncated).toBe(false);
    expect(reply.workspaces).toEqual(workspaces);
  });

  it("should drop deepest rightmost leaves until the reply fits and flag truncated", () => {
    const tree = leaf("root", [leaf("deep", [leaf("deeper")]), leaf("shallow")]);
    const workspaces = [ws("a", [tree])];
    const reply = fitTargets(workspaces, false, 90);
    expect(reply.truncated).toBe(true);
    // "deeper" (deepest, rightmost under the rightmost branch) drops first.
    expect(JSON.stringify(reply.workspaces)).not.toContain("deeper");
  });

  it("should drop into the earlier workspaces only after later ones are empty", () => {
    const workspaces = [ws("first", [leaf("keep-me")]), ws("second", [leaf("gone")])];
    const reply = fitTargets(workspaces, false, 110);
    expect(reply.truncated).toBe(true);
    const dirs = reply.workspaces.map((w) => namesOf(w.dirs));
    expect(dirs[1]).toEqual([]);
  });

  it("should stop when nothing remains to drop even if still oversized", () => {
    // A workspace id alone can exceed the cap — the fit loop must terminate, not spin.
    const workspaces = [ws("x".repeat(2000), [])];
    const reply = fitTargets(workspaces, false, 10);
    expect(reply.truncated).toBe(false);
    expect(reply.workspaces.length).toBe(1);
  });

  it("should honor a true incoming truncated flag even when everything fits", () => {
    const reply = fitTargets([ws("a", [])], true, REPLY_MAX_BYTES);
    expect(reply.truncated).toBe(true);
  });
});
