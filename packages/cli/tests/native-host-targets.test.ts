// This layer covers the listTargets bounds the protocol tests can't reach
// cheaply: the 500-entry shared budget, the 1 MB reply fit (drop deepest
// rightmost leaves until it fits), and a workspace whose root can't be listed.

import { describe, expect, it } from "vitest";

import { fakeFs } from "../../core/tests/io/harness.ts";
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
