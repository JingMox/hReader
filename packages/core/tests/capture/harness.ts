// This layer: shared fixtures for capture tests (fake-fs workspace, deps, small builders); no assertions.

import type { CaptureAsset } from "../../src/capture/contracts";
import type { PatchDeps } from "../../src/io/ports";
import { depsOf, fakeFs, fixedClock, recordingSleep, type FakeFs } from "../io/harness";

export const WS = "/ws";

export interface CaptureRig {
  readonly fake: FakeFs;
  readonly deps: PatchDeps;
}

/** A fake fs whose `/ws` dir exists (the capture's workspace root) plus whatever the case seeds. */
export const rigOf = (seed: Readonly<Record<string, string>> = {}): CaptureRig => {
  const fake = fakeFs(seed);
  fake.state.dirs.add(WS);
  const clock = fixedClock(0);
  return { fake, deps: depsOf(fake.port, clock.clock, recordingSleep(clock).sleep) };
};

export const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

export const assetOf = (path: string, text = `data ${path}`): CaptureAsset => ({
  path,
  mime: "application/octet-stream",
  bytes: bytesOf(text),
});

/** Every path the fake fs currently holds (files + dirs + links), sorted — "nothing was written" asserts run over this. */
export const pathsOf = (fake: FakeFs): readonly string[] =>
  [...fake.state.files.keys(), ...fake.state.dirs, ...fake.state.links.keys()].sort();

/** Everything a capture may leave behind under the workspace, minus the pre-seeded set. */
export const leftoversOf = (fake: FakeFs, before: readonly string[]): readonly string[] => {
  const known = new Set(before);
  return pathsOf(fake).filter((path) => !known.has(path));
};

/** Byte-level snapshot: every path plus what it is — file bytes, link target or dir. A refused capture must leave `toEqual` of this untouched. */
export const treeSnapshotOf = (fake: FakeFs): readonly (readonly [string, string])[] =>
  pathsOf(fake).map((path) => {
    const bytes = fake.state.files.get(path);
    if (bytes !== undefined) return [path, `file:${Buffer.from(bytes).toString("hex")}`] as const;
    const target = fake.state.links.get(path);
    return [path, target === undefined ? "dir" : `link:${target}`] as const;
  });

/** Parse `/ws/.hreader/meta.json` if it exists; `undefined` = the call never wrote meta. */
export const metaDocsOf = (
  fake: FakeFs,
): ReadonlyMap<string, Record<string, unknown>> | undefined => {
  const raw = fake.state.files.get(`${WS}/.hreader/meta.json`);
  if (raw === undefined) return undefined;
  const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
  const docs = Reflect.get(Object(parsed), "docs") as Record<string, Record<string, unknown>>;
  return new Map(Object.entries(docs));
};
