// This layer: exported functions in the pure layer and io that are "too small for anyone
// to write a file for", exercised branch by branch; only the module under test is
// imported, never patchFile/undo and other upper layers (pure-layer isolation).

import { describe, expect, it } from "vitest";

import { HrError } from "../../src/hr-error";
import { removeStaleTmp } from "../../src/io/atomic";
import { readBytes } from "../../src/io/bytes";
import { acquireLock } from "../../src/io/lock";
import { decodeUtf8, encodeUtf8 } from "../../src/io/bytes";
import {
  attributeValueLoose,
  hasAttribute,
  hasAttributeLoose,
} from "../../src/ops/patch-node/attrs";
import { isProcessAlive } from "../../src/io/process";
import { codeOfAsync, depsOf, fakeFs, fixedClock, recordingSleep, systemError } from "./harness";

const DEAD_PID = 999_999;

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error: unknown) {
    const code: unknown = error instanceof HrError ? error.code : undefined;
    return typeof code === "string" ? code : "no_code";
  }
  return "no_throw";
};

const ATTRS = [
  ["data-hr-id", "p2"],
  ["attributeName", "onload"],
  ["Hidden", "yes"],
] as const;

describe("attrs · case-sensitive exact match and loose match", () => {
  it("should match exactly for hasAttribute and case-insensitively for the loose variants", () => {
    expect(hasAttribute(ATTRS, "data-hr-id")).toBe(true);
    expect(hasAttribute(ATTRS, "DATA-HR-ID")).toBe(false);
    expect(hasAttributeLoose(ATTRS, "ATTRIBUTENAME")).toBe(true);
    expect(hasAttributeLoose(ATTRS, "attributeName")).toBe(true);
    expect(hasAttributeLoose(ATTRS, "missing")).toBe(false);
    expect(attributeValueLoose(ATTRS, "ATTRIBUTENAME")).toBe("onload");
    expect(attributeValueLoose(ATTRS, "hidden")).toBe("yes");
    expect(attributeValueLoose(ATTRS, "missing")).toBeUndefined();
    expect(attributeValueLoose([], "hidden")).toBeUndefined();
  });
});

describe("bytes · strict UTF-8 and BOM preservation", () => {
  it("should keep a BOM in the text and round-trip it", () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
    expect(decodeUtf8(bom, "/ws/a.html")).toBe("\uFEFFa");
    expect(Array.from(encodeUtf8(decodeUtf8(bom, "/ws/a.html")))).toEqual([0xef, 0xbb, 0xbf, 0x61]);
  });

  it("should reject invalid UTF-8 with invalid_utf8 instead of substituting U+FFFD", () => {
    expect(codeOf(() => decodeUtf8(new Uint8Array([0xff, 0xfe]), "/ws/a.html"))).toBe(
      "invalid_utf8",
    );
    const error = (() => {
      try {
        decodeUtf8(new Uint8Array([0xff]), "/ws/a.html");
        return undefined;
      } catch (thrown: unknown) {
        return thrown;
      }
    })();
    const message: unknown = Reflect.get(Object(error), "message");
    expect(String(message)).toContain("/ws/a.html");
  });
});

describe("process · pid liveness probing", () => {
  it("should treat non-positive and non-integer pids as dead without probing", () => {
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(1.5)).toBe(false);
    expect(isProcessAlive(process.pid)).toBe(true);
  });
});

const NOW = 1_700_000_000_000;
const dirs = ["/ws", "/ws/.hreader", "/ws/.hreader/locks"];

describe("io port failure translation (fake fs, no real disk)", () => {
  it("should map a read failure to io_failure without inventing bytes", async () => {
    const fake = fakeFs({ "/ws/a.html": "x" });
    fake.fail("readFile", systemError("EACCES"));

    expect(await codeOfAsync(() => readBytes(fake.port, "/ws/a.html"))).toBe("io_failure");
  });

  it("should keep a tmp whose lstat fails (cannot prove the owner is dead)", async () => {
    const tmp = `/ws/.hr-tmp.${String(DEAD_PID)}.0123456789ab.a.html`;
    const fake = fakeFs({ "/ws/a.html": "x", [tmp]: "half" });
    for (const dir of dirs) fake.state.dirs.add(dir);
    fake.fail("lstat", systemError("EPERM"), (path) => path === tmp);

    await removeStaleTmp(
      depsOf(fake.port, fixedClock(NOW).clock, recordingSleep().sleep),
      "/ws",
      "a.html",
    );

    expect(fake.state.files.has(tmp)).toBe(true);
    expect(fake.state.files.has("/ws/a.html")).toBe(true);
  });
});

describe("io port failure translation (cont.)", () => {
  // This case once encoded a data-loss defect as the expectation: `ageOf()` returned
  // MAX_SAFE_INTEGER when lstat failed, so a freshly created lock that was only briefly
  // unreadable got judged stale and stolen — two writers holding the lock → lost write.
  // The implementation now treats "unreadable = age 0 = not stale"; the assertion was
  // flipped accordingly.
  it("should keep an unreadable lock and time out instead of stealing it", async () => {
    const lock = "/ws/.hreader/locks/lock.lock";
    const fake = fakeFs({ "/ws/a.html": "x", [lock]: "{broken" });
    for (const dir of dirs) fake.state.dirs.add(dir);
    fake.fail("lstat", systemError("EIO"), (path) => path === lock);

    // Fake clock + fake sleep advance together: it throws at the deadline, never really
    // waiting and never spinning.
    const local = fixedClock(NOW);
    const attempt = acquireLock(
      { path: lock, timeoutMs: 20 },
      depsOf(fake.port, local.clock, recordingSleep(local).sleep),
    );

    await expect(attempt).rejects.toMatchObject({ code: "locked" });
    await expect(attempt).rejects.toThrow(/锁/u);
    // Not a single byte of the original file may be touched: stealing the lock would
    // overwrite the nonce, erasing the holder's write protection.
    expect(fake.textAt(lock)).toBe("{broken");
  });
});
