// This layer covers the remember() read-path race: the served document's
// revision baseline must come from the same bytes that built the cached load.
// A second read that lands after an external write adopts that write's sha,
// and the watcher event's sha-dedupe then drops the write's doc.changed.

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { nodePatchDeps } from "../../src/io/node-fs";
import type { FileSystem } from "../../src/io/ports";
import { createEventRing } from "../../src/server/event-ring";
import { createHub } from "../../src/server/hub";
import { createRuntime } from "../../src/server/runtime";
import { nodeStyleDeps } from "../../src/style";
import { watcherLike } from "./casts";

const DOC_FIRST = '<article data-hr-id="hr-a"><p data-hr-id="hr-b">一</p></article>';
const DOC_SECOND = '<article data-hr-id="hr-a"><p data-hr-id="hr-b">二</p></article>';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tmp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

const waitFor = async (ready: () => boolean, budgetMs = 3000): Promise<void> => {
  const deadline = Date.now() + budgetMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
};

describe("runtime · remember overlapping an external write", () => {
  it("should publish doc.changed for a write landing inside remember's read window", async () => {
    const workspace = tmp("hr-remember-race-");
    const doc = join(workspace, "doc.html");
    writeFileSync(doc, DOC_FIRST, "utf8");
    const ring = createEventRing(16);
    const hub = createHub({ ring, heartbeatMs: 60_000 });
    const fires: ((event: string, name: string | undefined) => void)[] = [];
    // Swap the file after the FIRST read inside remember: a second readFile
    // there (the revision baseline) then returns the new bytes — the external
    // write's own sha.
    let reads = 0;
    const fs: FileSystem = {
      ...nodePatchDeps.fs,
      readFile: async (path) => {
        const bytes = await nodePatchDeps.fs.readFile(path);
        if (path === doc) {
          reads += 1;
          if (reads === 1) writeFileSync(doc, DOC_SECOND, "utf8");
        }
        return bytes;
      },
    };
    const runtime = createRuntime(
      { workspace, docId: "doc.html", bodyMs: 200 },
      {
        patch: { ...nodePatchDeps, fs },
        style: nodeStyleDeps(workspace),
        watch: (_dir, onEvent) => {
          fires.push(onEvent);
          return watcherLike();
        },
      },
      hub,
    );
    try {
      // Two mounts — the whole-dir watch armed at startup and the file-level
      // watch for the served document; wait for both before firing.
      await waitFor(() => fires.length >= 2);
      await runtime.remember("doc.html");
      for (const fire of fires) fire("change", "doc.html");
      // Settle, version-agnostic: the buggy build reads the file a third time
      // inside the watcher event before deduping it away; the fixed build
      // publishes instead. Either marker proves the event pipeline ran.
      await waitFor(() => reads >= 3 || ring.since(0).events.length > 0);
      const types = ring.since(0).events.map((event) => event.type);
      expect(types).toContain("doc.changed");
    } finally {
      runtime.close();
      hub.close();
    }
  });
});
