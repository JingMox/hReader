// This layer pins the harness's own contract: the temp dir exists for the body's
// whole run and disappears the moment the body settles — never mid-flight, never leaked.
// The body's lifetime is steered by an injected deferred, so no wall clock is involved.

import { existsSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { withTempDir } from "./harness";

/** A promise the test settles by hand. */
const deferred = (): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
};

describe("withTempDir · temp dir lifetime", () => {
  it("should keep the dir while the body is pending and remove it once the body resolves", async () => {
    const gate = deferred();
    let dir = "";
    let settled = false;
    vi.useFakeTimers();
    try {
      const done = withTempDir(async (d) => {
        dir = d;
        await gate.promise;
        return d;
      });
      void done.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );

      // A deadline may never preempt a running body: past every timer the
      // promise is still pending and the dir still stands.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).toBe(false);
      expect(dir).not.toBe("");
      expect(existsSync(dir)).toBe(true);

      gate.resolve();
      await expect(done).resolves.toBe(dir);
      expect(existsSync(dir)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should remove the dir once the body throws", async () => {
    const gate = deferred();
    let dir = "";
    const done = withTempDir(async (d) => {
      dir = d;
      await gate.promise;
      throw new Error("body failed");
    });

    expect(existsSync(dir)).toBe(true);
    gate.resolve();
    await expect(done).rejects.toThrow("body failed");
    expect(existsSync(dir)).toBe(false);
  });
});
