// This layer covers the lock's CAS defenses and the runtime's gatekeeper
// branches — the lock's two CAS sites, library changes with no active document,
// the default-document fallback, and the first publish.

import type { FileSystem } from "../../src/io/ports";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { metaLockOf } from "../../src/io/doc-meta-store";
import { nodePatchDeps } from "../../src/io/node-fs";
import { acquireLock } from "../../src/io/lock";
import { resolveTarget } from "../../src/io/paths";
import type { SseEvent } from "../../src/server/contracts";
import { createEventRing } from "../../src/server/event-ring";
import { createHub } from "../../src/server/hub";
import { revisionOf } from "../../src/server/revision";
import { matchRoute } from "../../src/server/routes";
import type { Runtime } from "../../src/server/runtime";
import { createRuntime } from "../../src/server/runtime";
import { nodeStyleDeps } from "../../src/style";
import { depsOf, fakeFs, fixedClock, recordingSleep } from "../io/harness";
import { requestLike, watcherLike } from "./casts";
import { mountLog, tapRing } from "./observe";

const NOW = 1_700_000_000_000;
const LOCK = "/ws/.hreader/locks/lock.lock";
const OTHERS = "others000002";
const DOC = '<article data-hr-id="hr-a"><p data-hr-id="hr-b">一</p></article>';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tmp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};
const payloadText = (nonce: string, pid: number): string =>
  JSON.stringify({ pid, nonce, at: NOW - 60_000 });

/** Wraps fs: after `rename`, swap `stealPath`'s contents for somebody else's nonce (simulates the lock being swapped between check and move). */
const fsWithSwap = (base: FileSystem, lock: string, stealNonce: string): FileSystem => ({
  ...base,
  rename: async (from, to) => {
    await base.rename(from, to);
    if (from === lock)
      await base.writeFile(to, new TextEncoder().encode(payloadText(stealNonce, 1)));
  },
});

const ringOf = (): {
  ring: ReturnType<typeof createEventRing>;
  hub: ReturnType<typeof createHub>;
  tap: ReturnType<typeof tapRing>;
} => {
  const tap = tapRing(createEventRing(16));
  return { ring: tap.ring, hub: createHub({ ring: tap.ring, heartbeatMs: 60_000 }), tap };
};

describe("lock · stolen-copy CAS mismatch", () => {
  it("should drop the moved copy and re-create instead of writing the stale payload back", async () => {
    const fake = fakeFs({ "/ws/a.html": "x", [LOCK]: payloadText("staleaaa", 999_999) });
    const local = fixedClock(NOW);
    const fs = fsWithSwap(fake.port, LOCK, OTHERS);

    const handle = await acquireLock(
      { path: LOCK, timeoutMs: 50 },
      depsOf(fs, local.clock, recordingSleep(local).sleep),
    );

    // After the steal attempt fails, fall back to the main loop: the lock slot has
    // been vacated, so the normal create proceeds and writes our own nonce.
    expect(fake.textAt(LOCK)).not.toContain("staleaaa");
    expect(fake.textAt(LOCK)).not.toContain(OTHERS);
    expect([...fake.state.files.keys()].some((path) => path.includes(".steal-"))).toBe(false);
    await handle.release();
  });
});

describe("lock · taken over after acquisition", () => {
  it("should throw locked when the first read after create returns a foreign nonce", async () => {
    const fake = fakeFs({ "/ws/a.html": "x" });
    const local = fixedClock(NOW);
    let reads = 0;
    const base = fake.port;
    const fs: FileSystem = {
      ...base,
      readFile: async (path) => {
        if (path === LOCK && reads === 0) {
          reads += 1;
          return new TextEncoder().encode(payloadText(OTHERS, 1));
        }
        return await base.readFile(path);
      },
    };

    const attempt = acquireLock(
      { path: LOCK, timeoutMs: 0 },
      depsOf(fs, local.clock, recordingSleep(local).sleep),
    );

    // Discovering a foreign nonce only after acquiring the lock: must throw locked,
    // not hand out a release.
    await expect(attempt).rejects.toMatchObject({ code: "locked" });
    expect(reads).toBe(1);
    expect(fake.textAt(LOCK)).not.toContain(OTHERS);
  });
});

describe("runtime · workspace via symlink", () => {
  it("should report doc.changed — not library.changed — for the active doc", async () => {
    // Directory-watch event paths must be resolved against the real workspace:
    // swap the workspace for a symlink, and an event landing on the active
    // document must not be misreported as library.changed (MCP/CLI writes would
    // lose their refresh).
    const realWs = tmp("hr-link-real-");
    writeFileSync(join(realWs, "doc.html"), DOC, "utf8");
    const linkRoot = realpathSync(mkdtempSync(join(tmpdir(), "hr-link-root-")));
    dirs.push(linkRoot);
    const linkWs = join(linkRoot, "ws-link");
    symlinkSync(realWs, linkWs);
    const { ring, hub, tap } = ringOf();
    const mounts = mountLog(watcherLike);
    const runtime = createRuntime(
      { workspace: linkWs, docId: "doc.html", bodyMs: 200 },
      {
        patch: nodePatchDeps,
        style: nodeStyleDeps(linkWs),
        watch: mounts.watch,
      },
      hub,
    );
    try {
      // Two watch paths — the whole-dir watch and the file-level watch armed at
      // startup: wait for both to be ready (regardless of attach order) before
      // firing events. Before the routing fix, dir-watch event paths were built
      // on the symlink path, active.realPath mismatched → both library.changed
      // and doc.changed fired; after the fix both route to doc.changed (sha
      // dedup leaves one).
      await mounts.whenMounted((attached) => attached.length >= 2);
      await runtime.remember("doc.html");
      writeFileSync(join(realWs, "doc.html"), DOC.replace("一", "二"), "utf8");
      for (const mount of mounts.mounts) mount.emit("change", "doc.html");
      await tap.next((event) => event.type === "doc.changed");
      const events = ring.since(0).events;
      const types = events.map((event) => event.type);
      expect(types).toContain("doc.changed");
      expect(types).not.toContain("library.changed");
      // docId comes from target.relative: a symlinked workspace must not leak into a
      // ../private/... prefix.
      expect(JSON.stringify(events[0]?.payload)).toContain('"docId":"doc.html"');
    } finally {
      runtime.close();
      hub.close();
    }
  });
});

describe("runtime · active document fails to load", () => {
  it("should publish doc.error when changed bytes read fine but fail to load", async () => {
    // readFile success ≠ load success: swap the bytes for invalid UTF-8 and load
    // must reject → doc.error.
    const workspace = tmp("hr-loaderr-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const { ring, hub, tap } = ringOf();
    const mounts = mountLog(watcherLike);
    const runtime = createRuntime(
      { workspace, docId: "doc.html", bodyMs: 200 },
      {
        patch: nodePatchDeps,
        style: nodeStyleDeps(workspace),
        watch: mounts.watch,
      },
      hub,
    );
    try {
      await mounts.whenMounted((attached) => attached.length > 0);
      await runtime.remember("doc.html");
      writeFileSync(join(workspace, "doc.html"), Buffer.from([0x61, 0xff, 0xfe, 0x62]));
      for (const mount of mounts.mounts) mount.emit("change", "doc.html");
      const errorFrame = await tap.next((event) => event.type === "doc.error");
      expect(errorFrame.payload).toEqual({ path: "doc.html" });
      const types = ring.since(0).events.map((event) => event.type);
      expect(types).toContain("doc.error");
      expect(types).not.toContain("doc.changed");
    } finally {
      runtime.close();
      hub.close();
    }
  });
});

describe("runtime · in-flight events vs concurrent writes", () => {
  it("should dedupe at publish time when state.revision already moved to the same sha", async () => {
    // Passing the fs-event sha gate ≠ still needing to publish: if state.revision
    // gets pushed to the same sha by noteWrite between gate and publish,
    // publishChanged's last-mile dedup must short-circuit (same for two in-flight
    // events with identical bytes).
    const workspace = tmp("hr-inflight-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const { ring, hub, tap } = ringOf();
    const mounts = mountLog(watcherLike);
    // The gate: park the chain's single armed readFile (the sha-gate read —
    // the only fs step in the event chain), leaving noteWrite a deterministic
    // window to cut in. `reached` resolves when the read is actually held —
    // the chain's position is proven, not guessed.
    let armed = false;
    let reads = 0;
    let release: (() => void) | undefined;
    let arrived: (() => void) | undefined;
    const reached = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const patch = {
      ...nodePatchDeps,
      fs: {
        ...nodePatchDeps.fs,
        readFile: async (path: string) => {
          const bytes = await nodePatchDeps.fs.readFile(path);
          if (armed) {
            reads += 1;
            if (reads === 1) {
              arrived?.();
              await new Promise<void>((resolve) => {
                release = resolve;
              });
            }
          }
          return bytes;
        },
      },
    };
    const runtime = createRuntime(
      { workspace, docId: "doc.html", bodyMs: 200 },
      {
        patch,
        style: nodeStyleDeps(workspace),
        watch: mounts.watch,
      },
      hub,
    );
    try {
      await mounts.whenMounted((attached) => attached.length > 0);
      const target = await runtime.remember("doc.html");
      const after = DOC.replace("一", "二");
      writeFileSync(join(workspace, "doc.html"), after, "utf8");
      armed = true;
      for (const mount of mounts.mounts) mount.emit("change", "doc.html");
      await reached;
      runtime.noteWrite({
        reply: { status: 200, headers: {}, body: "" },
        target,
        revision: revisionOf(new TextEncoder().encode(after)),
        changed: true,
        changedNodes: [],
      });
      release?.();
      // One macrotask boundary drains the chain's remaining microtasks (sha
      // check → dedupe verdict): the frame count below is final, not sampled
      // mid-flight.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      await tap.next((event) => event.type === "doc.changed");
      const types = ring.since(0).events.map((event) => event.type);
      // Only the noteWrite one: the in-flight fs event's bytes sha-check equal
      // to the revision noteWrite already adopted, so no second event goes out.
      expect(types.filter((type) => type === "doc.changed")).toHaveLength(1);
    } finally {
      runtime.close();
      hub.close();
    }
  });
});

describe("runtime · library change with no active document", () => {
  it("should publish library.changed and never doc.changed before any document is opened", async () => {
    const workspace = tmp("hr-nodoc-ws-");
    writeFileSync(join(workspace, "loose.html"), DOC, "utf8");
    const { ring, hub, tap } = ringOf();
    const mounts = mountLog(watcherLike);
    const runtime = createRuntime(
      { workspace, docId: "doc.html", bodyMs: 200 },
      {
        patch: nodePatchDeps,
        style: nodeStyleDeps(workspace),
        watch: mounts.watch,
      },
      hub,
    );

    try {
      // The directory watcher attaches after realpath resolution: wait for the attach (a recorded mount) before firing.
      await mounts.whenMounted((attached) => attached.length > 0);
      for (const mount of mounts.mounts) mount.emit("change", "loose.html"); // remember is never called: active stays undefined.
      await tap.next((event) => event.type === "library.changed");
      const events: readonly SseEvent[] = ring.since(0).events;

      expect(events[0]?.type).toBe("library.changed");
      expect(events.some((event) => event.type === "doc.changed")).toBe(false);
      expect(JSON.stringify(events[0]?.payload)).toContain("loose.html");
    } finally {
      runtime.close();
      hub.close();
    }
  });
});

describe("runtime · route without docId falls back to the default document", () => {
  it("should fall back to options.docId when params omit docId", async () => {
    const workspace = tmp("hr-docid-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const { hub } = ringOf();
    const runtime = createRuntime(
      { workspace, docId: "doc.html", bodyMs: 200 },
      { patch: nodePatchDeps, style: nodeStyleDeps(workspace) },
      hub,
    );

    try {
      const route = {
        method: "GET",
        segments: ["api", "doc", ":docId", "model"],
        auth: "cookie",
        kind: "model",
      } as const;
      const reply = await runtime.dispatch(route, {}, requestLike({}));

      expect(reply.status).toBe(200);
      expect(reply.body).toContain("hr-a");
    } finally {
      runtime.close();
      hub.close();
    }
  });
});

const firstPublishEvents = async (workspace: string): Promise<readonly SseEvent[]> => {
  const { ring, hub, tap } = ringOf();
  const mounts = mountLog(watcherLike);
  // First readFile fails: noteWrite's modelOfPath cannot build a model →
  // state.load stays undefined.
  let reads = 0;
  const patch = {
    ...nodePatchDeps,
    fs: {
      ...nodePatchDeps.fs,
      readFile: async (path: string) => {
        reads += 1;
        if (reads === 1) throw new Error("EIO (injected: keep state.load undefined)");
        return await nodePatchDeps.fs.readFile(path);
      },
    },
  };
  const runtime = createRuntime(
    { workspace, docId: "doc.html", bodyMs: 200 },
    {
      patch,
      style: nodeStyleDeps(workspace),
      watch: mounts.watch,
    },
    hub,
  );
  try {
    return await publishFirstChange(runtime, workspace, tap, ring, (name) => {
      for (const mount of mounts.mounts) mount.emit("change", name);
    });
  } finally {
    runtime.close();
    hub.close();
  }
};

const publishFirstChange = async (
  runtime: Runtime,
  workspace: string,
  tap: ReturnType<typeof tapRing>,
  ring: ReturnType<typeof createEventRing>,
  emit: (name: string) => void,
): Promise<readonly SseEvent[]> => {
  const target = await resolveTarget({ workspace, file: "doc.html" }, nodePatchDeps.fs);
  runtime.noteWrite({
    reply: { status: 200, headers: {}, body: "" },
    target,
    revision: "0".repeat(16),
    changed: true,
    changedNodes: [],
  });
  emit("doc.html");
  const isDocChanged = (event: SseEvent): boolean => event.type === "doc.changed";
  const first = await tap.next(isDocChanged);
  await tap.next(isDocChanged, { since: first.id });
  return ring.since(0).events;
};

describe("runtime · first publish (no model in previous yet)", () => {
  it("should use the empty changedNodes when the first publish has no previous model", async () => {
    const workspace = tmp("hr-first-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");

    const changed = (await firstPublishEvents(workspace)).filter(
      (event) => event.type === "doc.changed",
    );

    expect(changed.length).toBeGreaterThanOrEqual(2);
    const payload = JSON.stringify(changed[changed.length - 1]?.payload);
    expect(payload).toContain('"changedNodes":[]');
    // A real sha prefix ≠ noteWrite's fake "000…": proves this event came from
    // publishChanged, not a self-write echo.
    expect(payload).not.toContain('"revision":"0000000000000000"');
  });
});

describe("runtime · doc.meta dedupe", () => {
  it("should publish doc.meta exactly once when a store event lands inside the write window", async () => {
    // The window: setDocMeta commits meta.json inside work(), then lock.release
    // still has to read+unlink the lock before noteWritten folds the record into
    // the store watcher's snapshot. A meta-file event landing inside that window
    // diffs the committed table against a stale snapshot and announces the same
    // doc.meta the dispatch is about to publish — the duplicate frame (G56).
    const workspace = tmp("hr-metadup-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const storeDir = join(workspace, ".hreader");
    const lockPath = metaLockOf(storeDir);
    const { ring, hub, tap } = ringOf();
    const mounts = mountLog(watcherLike);
    // The gate: park the release's unlink. `isParked` resolving means work()
    // already returned (the commit is on disk) while noteWritten has not run —
    // the exact interleave the watcher echo needs.
    let armed = false;
    let held: (() => void) | undefined;
    let parked: (() => void) | undefined;
    const isParked = new Promise<void>((resolve) => {
      parked = resolve;
    });
    const patch = {
      ...nodePatchDeps,
      fs: {
        ...nodePatchDeps.fs,
        unlink: async (path: string) => {
          if (armed && path === lockPath) {
            parked?.();
            await new Promise<void>((resolve) => {
              held = resolve;
            });
          }
          await nodePatchDeps.fs.unlink(path);
        },
      },
    };
    const runtime = createRuntime(
      { workspace, docId: "doc.html", bodyMs: 200 },
      { patch, style: nodeStyleDeps(workspace), watch: mounts.watch },
      hub,
    );
    try {
      // The .hreader file mount attaches once the store seed settles; the emit
      // below goes through its name filter into onMetaFile like a real fs event.
      await mounts.whenMounted((attached) => attached.some((mount) => mount.dir === storeDir));
      const metaMount = mounts.mounts.find((mount) => mount.dir === storeDir);
      expect(metaMount).toBeDefined();
      const body = JSON.stringify({ tags: ["x"] });
      const req = requestLike({
        on: (event: string, handler: (chunk?: Buffer) => void) => {
          if (event === "data") handler(Buffer.from(body));
          if (event === "end") handler();
          return req;
        },
      });
      const matched = matchRoute("POST", "/api/doc/doc.html/meta");
      if (matched.kind !== "route") throw new Error("meta route did not match");
      armed = true;
      const pending = runtime.dispatch(matched.route, matched.params, req);
      // meta.json is committed; dispatch is held inside lock.release.
      await isParked;
      metaMount?.emit("change", "meta.json");
      // The store-side announce lands first — an event edge, not a sleep.
      await tap.next((event) => event.type === "doc.meta");
      held?.();
      const reply = await pending;
      expect(reply.status).toBe(200);
      const frames = ring.since(0).events.filter((event) => event.type === "doc.meta");
      // One logical meta change announces once: the store watcher already
      // published this record, so dispatch's own publish must dedupe away.
      expect(frames).toHaveLength(1);
    } finally {
      runtime.close();
      hub.close();
    }
  });
});
