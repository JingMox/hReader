// This layer tests: the fallback for the module-level auto-start `void main().catch(...)` — with no browser surface
// the catch itself must not throw another unhandled rejection (under reordering, an "import without stubs" can run before the stubbed cases).

import { describe, expect, it, vi } from "vitest";

import { captureUnhandled } from "./support/fake-host.ts";
import { flush } from "./support/main-stubs.ts";

describe("main · auto-start with no browser surface", () => {
  it("should not leak a second rejection from the entry catch when document is absent", async () => {
    const caught = captureUnhandled();
    try {
      // document/window deliberately not stubbed: main() already rejects at defaultHost(); the catch used to
      // throw "no document" again when rebuilding a host — that was the unhandled rejection that actually leaked.
      vi.unstubAllGlobals();
      vi.resetModules();
      await import("../src/main.ts");
      await flush();
      await flush();
      expect(caught.seen).toEqual([]);
    } finally {
      caught.stop();
    }
  });
});
