// This layer: classification of malformed lock bodies and ENOENT/EACCES on lock reads
// ("structurally bad" counts as unparseable; only ENOENT counts as absent).

import { describe, expect, it } from "vitest";

import { acquireLock } from "../../src/io/lock";
import { depsOf, fakeFs, fixedClock, recordingSleep, systemError } from "./harness";

const NOW = Date.parse("2026-03-04T05:06:07.008Z");

describe('acquireLock · a malformed lock body is treated as "unparseable" (taken over after 5s)', () => {
  it.each([
    ["null", "null"],
    ["number", "42"],
    ["pid 0", JSON.stringify({ pid: 0, nonce: "a", at: 1 })],
    ["non-integer pid", JSON.stringify({ pid: 1.5, nonce: "a", at: 1 })],
    ["empty nonce", JSON.stringify({ pid: 1, nonce: "", at: 1 })],
    ["non-string nonce", JSON.stringify({ pid: 1, nonce: 5, at: 1 })],
    ["non-finite at", JSON.stringify({ pid: 1, nonce: "a", at: "x" })],
  ])("should take over a lock whose payload is %s", async (_label, content) => {
    const lock = "/ws/.hreader/locks/lock.lock";
    const fake = fakeFs({ "/ws/a.html": "x", [lock]: content });
    for (const dir of ["/ws", "/ws/.hreader", "/ws/.hreader/locks"]) fake.state.dirs.add(dir);
    fake.state.mtimes.set(lock, NOW - 10_000);

    const handle = await acquireLock(
      { path: lock, timeoutMs: 2000 },
      depsOf(fake.port, fixedClock(NOW).clock, recordingSleep(fixedClock(NOW)).sleep),
    );

    const written: unknown = JSON.parse(fake.textAt(lock));
    expect(Reflect.get(Object(written), "pid")).toBe(process.pid);
    await handle.release();
    expect(fake.state.files.has(lock)).toBe(false);
  });
});

describe("acquireLock · ENOENT while reading the lock", () => {
  it("should treat a lock that disappears between lstat and read as absent (ENOENT)", async () => {
    const lock = "/ws/.hreader/locks/lock.lock";
    const fake = fakeFs({
      "/ws/a.html": "x",
      [lock]: JSON.stringify({ pid: 999_999, nonce: "gone", at: 1 }),
    });
    for (const dir of ["/ws", "/ws/.hreader", "/ws/.hreader/locks"]) fake.state.dirs.add(dir);
    fake.once(
      "lstat",
      (path) => path === lock,
      () => fake.state.files.delete(lock),
    );

    const handle = await acquireLock(
      { path: lock, timeoutMs: 2000 },
      depsOf(fake.port, fixedClock(NOW).clock, recordingSleep(fixedClock(NOW)).sleep),
    );

    expect(fake.textAt(lock)).toContain(String(process.pid));
    await handle.release();
  });
});

describe("acquireLock · ENOENT while reading the lock (deleted between open and read)", () => {
  it("should treat an ENOENT on read as 'lock gone' and retry until the budget ends", async () => {
    const lock = "/ws/.hreader/locks/lock.lock";
    const fake = fakeFs({
      "/ws/a.html": "x",
      [lock]: JSON.stringify({ pid: process.pid, nonce: "alive", at: NOW }),
    });
    for (const dir of ["/ws", "/ws/.hreader", "/ws/.hreader/locks"]) fake.state.dirs.add(dir);
    fake.state.mtimes.set(lock, NOW);
    fake.fail("readFile", systemError("ENOENT"), (path) => path === lock);
    const clock = fixedClock(NOW);

    await expect(
      acquireLock(
        { path: lock, timeoutMs: 2000 },
        depsOf(fake.port, clock.clock, recordingSleep(clock).sleep),
      ),
    ).rejects.toMatchObject({ code: "locked" });
    expect(fake.textAt(lock)).toContain('"nonce":"alive"');
  });
});

describe("acquireLock · a non-ENOENT read failure must fail hard", () => {
  it("should surface EACCES as io_failure instead of stealing the lock", async () => {
    const lock = "/ws/.hreader/locks/lock.lock";
    const fake = fakeFs({
      "/ws/a.html": "x",
      [lock]: JSON.stringify({ pid: 1, nonce: "a", at: 1 }),
    });
    for (const dir of ["/ws", "/ws/.hreader", "/ws/.hreader/locks"]) fake.state.dirs.add(dir);
    fake.fail("readFile", systemError("EACCES"), (path) => path === lock);

    await expect(
      acquireLock(
        { path: lock, timeoutMs: 2000 },
        depsOf(fake.port, fixedClock(NOW).clock, recordingSleep(fixedClock(NOW)).sleep),
      ),
    ).rejects.toMatchObject({ code: "io_failure" });
    expect(fake.textAt(lock)).toContain('"nonce":"a"');
  });
});
