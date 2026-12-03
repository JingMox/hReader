// This layer: the snapshot-name grammar, listing order, same-timestamp seq allocation and
// the empty/failed directory read — direct calls into io/history (patch/undo flows live in
// history.test.ts). Each case re-imports the module fresh so the assertions stand on the
// module's own definitions (mirrors what mutation runs cover).

import { beforeEach, describe, expect, it, vi } from "vitest";

import { depsOf, fakeFs, fixedClock, recordingSleep, systemError, type FakeFs } from "./harness";

const loadHistory = () => import("../../src/io/history");
type HistoryModule = Awaited<ReturnType<typeof loadHistory>>;

const DIR = "/hist";
const TS = "2026-03-04T05:06:07.008Z";
const HASH = "0123456789abcdef";

let history: HistoryModule;
beforeEach(async () => {
  vi.resetModules();
  history = await loadHistory();
});

const depsFor = (fake: FakeFs, now: number) =>
  depsOf(fake.port, fixedClock(now).clock, recordingSleep().sleep);

const seeded = (names: readonly string[]): FakeFs =>
  fakeFs(Object.fromEntries(names.map((name) => [`${DIR}/${name}`, "x"])));

describe("listSnapshots · snapshot-name grammar", () => {
  it.each([
    ["a leading garbage prefix", `junk${HASH}-${TS}-1.html`],
    ["a one-character hash", `a-${TS}-1.html`],
    ["an uppercase hash", `AAAAAAAAAAAAAAAA-${TS}-1.html`],
    ["a one-digit year", `${HASH}-1-03-04T05:06:07.008Z-1.html`],
    ["a non-digit year", `${HASH}-abcd-03-04T05:06:07.008Z-1.html`],
    ["a one-digit month", `${HASH}-2026-3-04T05:06:07.008Z-1.html`],
    ["a non-digit month", `${HASH}-2026-ab-04T05:06:07.008Z-1.html`],
    ["a one-digit day", `${HASH}-2026-03-4T05:06:07.008Z-1.html`],
    ["a non-digit day", `${HASH}-2026-03-abT05:06:07.008Z-1.html`],
    ["a missing time", `${HASH}-2026-03-04TZ-1.html`],
    ["letters inside the time", `${HASH}-2026-03-04TabZ-1.html`],
    ["a non-digit seq", `${HASH}-${TS}-a.html`],
  ])("should ignore %s", async (_label, name) => {
    const fake = seeded([name]);

    expect(await history.listSnapshots(depsFor(fake, 0), DIR)).toEqual([]);
  });

  it("should keep multi-digit seq names and ordinary snapshots", async () => {
    const fake = seeded([
      `${HASH}-${TS}-1.html`,
      `${HASH}-${TS}-12.html`,
      `fedcba9876543210-2026-01-02T03:04:05Z-7.html`,
    ]);

    const names = (await history.listSnapshots(depsFor(fake, 0), DIR)).map((snap) => snap.name);

    expect(names).toHaveLength(3);
    expect(names).toContain(`${HASH}-${TS}-12.html`);
  });
});

describe("listSnapshots · order is by timestamp then seq, not listing order", () => {
  it("should return snapshots ascending regardless of directory order", async () => {
    const fake = seeded([
      `${HASH}-2026-03-05T00:00:00Z-5.html`,
      `${HASH}-2026-03-04T00:00:00Z-10.html`,
      `${HASH}-2026-03-05T00:00:00Z-1.html`,
      `${HASH}-2026-03-04T00:00:00Z-2.html`,
    ]);

    const names = (await history.listSnapshots(depsFor(fake, 0), DIR)).map((snap) => snap.name);

    expect(names).toEqual([
      `${HASH}-2026-03-04T00:00:00Z-2.html`,
      `${HASH}-2026-03-04T00:00:00Z-10.html`,
      `${HASH}-2026-03-05T00:00:00Z-1.html`,
      `${HASH}-2026-03-05T00:00:00Z-5.html`,
    ]);
  });

  it("should pick the newest snapshot as latestOf's answer", async () => {
    const fake = seeded([
      `${HASH}-2026-03-05T00:00:00Z-5.html`,
      `${HASH}-2026-03-04T00:00:00Z-10.html`,
      `${HASH}-2026-03-05T00:00:00Z-1.html`,
    ]);
    const snapshots = await history.listSnapshots(depsFor(fake, 0), DIR);

    expect(history.latestOf(snapshots)?.name).toBe(`${HASH}-2026-03-05T00:00:00Z-5.html`);
    expect(history.latestOf([])).toBeUndefined();
  });
});

describe("writeSnapshot · same-timestamp seq allocation", () => {
  const NOW = Date.parse("2026-03-04T05:06:07.008Z");
  const WORKSPACE = "/ws";
  const HISTORY = `${WORKSPACE}/hist`;
  const seededInWorkspace = (names: readonly string[]): FakeFs =>
    fakeFs(Object.fromEntries(names.map((name) => [`${HISTORY}/${name}`, "x"])));

  const seqOfWritten = (path: string): string => path.slice(path.lastIndexOf("-") + 1, -5);

  it("should continue from the highest seq of the same timestamp, not the highest overall", async () => {
    // An older timestamp's seq 9 must not push the new write to seq 10: the count is per `at`.
    const fake = seededInWorkspace([`${HASH}-2020-01-01T00:00:00Z-9.html`, `${HASH}-${TS}-2.html`]);

    const written = await history.writeSnapshot(
      { dir: HISTORY, workspace: WORKSPACE, data: new Uint8Array([1, 2, 3]) },
      depsFor(fake, NOW),
    );

    expect(seqOfWritten(written)).toBe("3");
  });

  it("should not collide on a directory listing that is not seq-ordered", async () => {
    const fake = seededInWorkspace([
      `${HASH}-${TS}-5.html`,
      `${HASH}-${TS}-3.html`,
      `${HASH}-${TS}-4.html`,
    ]);

    const written = await history.writeSnapshot(
      { dir: HISTORY, workspace: WORKSPACE, data: new Uint8Array([4, 5, 6]) },
      depsFor(fake, NOW),
    );

    expect(seqOfWritten(written)).toBe("6");
  });
});

describe("listSnapshots · missing or unreadable directory", () => {
  it("should report a missing directory as exactly no snapshots", async () => {
    const fake = fakeFs({ "/elsewhere/doc.html": "x" });

    expect(await history.listSnapshots(depsFor(fake, 0), DIR)).toEqual([]);
  });

  it("should name the read action and directory in the failure message", async () => {
    const fake = seeded([`${HASH}-${TS}-1.html`]);
    fake.fail("readdir", systemError("EACCES"));

    const failure = await history
      .listSnapshots(depsFor(fake, 0), DIR)
      .catch((error: unknown) => error);

    expect(Reflect.get(Object(failure), "code")).toBe("io_failure");
    expect(String(Reflect.get(Object(failure), "message"))).toContain("读历史目录");
    expect(String(Reflect.get(Object(failure), "message"))).toContain(DIR);
  });
});
