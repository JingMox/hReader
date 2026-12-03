// This layer: classification of malformed lock bodies and ENOENT/EACCES on lock reads
// ("structurally bad" counts as unparseable; only ENOENT counts as absent).

import { describe, expect, it } from "vitest";

import { HrError } from "../../src/hr-error";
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

  it("should name the read action in the io_failure message", async () => {
    const lock = "/ws/.hreader/locks/lock.lock";
    const fake = fakeFs({
      "/ws/a.html": "x",
      [lock]: JSON.stringify({ pid: 1, nonce: "a", at: 1 }),
    });
    for (const dir of ["/ws", "/ws/.hreader", "/ws/.hreader/locks"]) fake.state.dirs.add(dir);
    fake.fail("readFile", systemError("EACCES"), (path) => path === lock);

    const failure = await acquireLock(
      { path: lock, timeoutMs: 2000 },
      depsOf(fake.port, fixedClock(NOW).clock, recordingSleep(fixedClock(NOW)).sleep),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(HrError);
    expect(Reflect.get(Object(failure), "code")).toBe("io_failure");
    expect(String(Reflect.get(Object(failure), "message"))).toContain("读取锁文件");
    expect(String(Reflect.get(Object(failure), "message"))).toContain(lock);
  });
});

describe("acquireLock · a non-EEXIST create failure is an infrastructure error", () => {
  it("should name the create action in the io_failure message", async () => {
    const lock = "/ws/.hreader/locks/lock.lock";
    const fake = fakeFs({ "/ws/a.html": "x" });
    fake.fail("open", systemError("EACCES"), (path) => path === lock);

    const failure = await acquireLock(
      { path: lock, timeoutMs: 2000 },
      depsOf(fake.port, fixedClock(NOW).clock, recordingSleep(fixedClock(NOW)).sleep),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(HrError);
    expect(Reflect.get(Object(failure), "code")).toBe("io_failure");
    expect(String(Reflect.get(Object(failure), "message"))).toContain("创建锁文件");
    expect(String(Reflect.get(Object(failure), "message"))).toContain(lock);
  });
});

describe("acquireLock · an unverifiable just-created lock is refused", () => {
  it("should fail closed when the created lock cannot be read back", async () => {
    const lock = "/ws/.hreader/locks/lock.lock";
    const fake = fakeFs({ "/ws/a.html": "x" });
    // The read right after open(wx) is the ownership proof: an unreadable lock cannot be
    // proven ours, so acquisition must refuse (fail closed) rather than write concurrently.
    fake.fail("readFile", systemError("EACCES"), (path) => path === lock);

    const failure = await acquireLock(
      { path: lock, timeoutMs: 2000 },
      depsOf(fake.port, fixedClock(NOW).clock, recordingSleep(fixedClock(NOW)).sleep),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(HrError);
    expect(Reflect.get(Object(failure), "code")).toBe("locked");
    expect(String(Reflect.get(Object(failure), "message"))).toContain("接管");
    expect(fake.state.files.has(lock)).toBe(true);
  });
});

describe("acquireLock · the moved-away lock copy is re-verified (CAS)", () => {
  it("should fall back to the deadline check when the renamed copy is not the payload just checked", async () => {
    const lock = "/ws/.hreader/locks/lock.lock";
    const stale = (nonce: string): string =>
      JSON.stringify({ pid: 999_999, nonce, at: NOW - 10 * 60_000 });
    const fake = fakeFs({ "/ws/a.html": "x", [lock]: stale("stale-nonce") });
    for (const dir of ["/ws", "/ws/.hreader", "/ws/.hreader/locks"]) fake.state.dirs.add(dir);
    fake.state.mtimes.set(lock, NOW - 10 * 60_000);
    // Between the nonce re-check and the takeover rename a *fresh, living* holder swapped the
    // lock: the moved copy is not the judged-stale payload. A CAS mismatch is a failed attempt,
    // not a held lock — with the budget spent the verdict is "locked", not a silent hold.
    fake.once(
      "readFile",
      (path) => path === lock,
      () => undefined,
    );
    fake.once(
      "readFile",
      (path) => path === lock,
      () =>
        fake.state.files.set(
          lock,
          new TextEncoder().encode(
            JSON.stringify({ pid: process.pid, nonce: "fresh-holder", at: NOW }),
          ),
        ),
    );
    const clock = fixedClock(NOW);

    await expect(
      acquireLock(
        { path: lock, timeoutMs: 0 },
        depsOf(fake.port, clock.clock, recordingSleep(clock).sleep),
      ),
    ).rejects.toMatchObject({ code: "locked" });
    expect([...fake.state.files.keys()].some((path) => path.includes(".steal-"))).toBe(false);
  });
});
