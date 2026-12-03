// This layer: the recursive-watch contract — the recursion flag handed to the event
// source, subdirectory event names joined under the watched dir, the isLibraryPath
// noise policy, and burst handling. Injected sources + fake timers keep it deterministic.

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { nodePatchDeps } from "../../src/io/node-fs";
import type { FileSystem } from "../../src/io/ports";
import type { SseEvent } from "../../src/server/contracts";
import { createEventRing } from "../../src/server/event-ring";
import { createHub } from "../../src/server/hub";
import { createRuntime } from "../../src/server/runtime";
import {
  createWatcher,
  DEBOUNCE_MS,
  isLibraryPath,
  type WatchFn,
  type WatchOptions,
} from "../../src/server/watcher";
import { nodeStyleDeps } from "../../src/style";
import { fakeFs } from "../io/fake-fs";
import { disposeWatchers, watcherLike } from "./casts";
import { mountLog, tapRing } from "./observe";

type OnEvent = (event: string, name: string | undefined) => void;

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

afterEach(() => {
  disposeWatchers();
  vi.useRealTimers();
});

const withFakeTimers = (run: () => void): void => {
  vi.useFakeTimers();
  try {
    run();
  } finally {
    vi.useRealTimers();
  }
};

/** Injected event source: `fires` dispatches by hand, `mounts` records every
 *  `watchFn(dir, onEvent, options)` invocation so the recursion flag is observable. */
const fakeSource = (): {
  readonly fires: OnEvent[];
  readonly mounts: { readonly dir: string; readonly options: WatchOptions }[];
  readonly watch: WatchFn;
} => {
  const fires: OnEvent[] = [];
  const mounts: { dir: string; options: WatchOptions }[] = [];
  return {
    fires,
    mounts,
    watch: (dir, onEvent, options) => {
      fires.push(onEvent);
      mounts.push({ dir, options });
      return { close: () => undefined };
    },
  };
};

describe("isLibraryPath · content vs internal paths", () => {
  const root = join("tmp", "ws");

  it.each([
    "a.html",
    join("sub", "a.html"),
    join("a", "very", "deep", "nested", "file.html"),
    join("笔记 目录", "子🗂目录", "文 件.html"),
  ])("should accept the ordinary library path %s", (rel) => {
    expect(isLibraryPath(root, join(root, rel))).toBe(true);
  });

  it.each([
    ".hreader",
    join(".hreader", "history", "x.html"),
    join("sub", ".hreader", "x.html"),
    join(".git", "index"),
    join(".GIT", "index"),
    join("sub", ".git", "objects", "pack"),
    join("sub", "Node_Modules", "pkg", "index.js"),
    join("node_modules", "pkg", "index.js"),
    join("sub", "deep", "node_modules", "pkg", "index.js"),
  ])("should reject the internal path %s", (rel) => {
    expect(isLibraryPath(root, join(root, rel))).toBe(false);
  });

  it("should reject a path escaping the watch root", () => {
    expect(isLibraryPath(root, join(root, "..", "outside.html"))).toBe(false);
  });

  it("should accept the root itself so the watch root is never ignored", () => {
    expect(isLibraryPath(root, root)).toBe(true);
  });
});

describe("isLibraryPath · platform and case edges", () => {
  const root = join("tmp", "ws");
  const winRoot = "C:\\lib";

  it.each([
    join(".GIT", "index"),
    join("sub", ".Git", "objects", "pack"),
    join("Node_Modules", "pkg", "index.js"),
    join("sub", "NODE_MODULES", "pkg"),
    join(".HReader", "state.json"),
    join("sub", ".HREADER", "x"),
  ])("should reject the internal-segment case variant %s", (rel) => {
    expect(isLibraryPath(root, join(root, rel))).toBe(false);
  });

  it("should reject a cross-drive path whose relative resolution stays absolute on win32", () => {
    // win32.relative across drive letters returns the absolute target: an
    // absolute rel can never be inside the root.
    expect(isLibraryPath(winRoot, "D:\\other\\f.html", win32)).toBe(false);
  });

  it("should accept inside paths and the root itself under win32 rules", () => {
    expect(isLibraryPath(winRoot, "C:\\lib\\doc.html", win32)).toBe(true);
    expect(isLibraryPath(winRoot, winRoot, win32)).toBe(true);
  });

  it("should reject internal-segment case variants under win32 rules too", () => {
    for (const rel of ["sub\\.GIT\\x.html", "Node_Modules\\pkg\\i.js", ".HReader\\meta.json"]) {
      expect(isLibraryPath(winRoot, `${winRoot}\\${rel}`, win32)).toBe(false);
    }
  });

  it("should accept the root itself even when its own name looks like a temp leaf", () => {
    const tildeRoot = join("tmp", "ws~");
    expect(isLibraryPath(tildeRoot, tildeRoot)).toBe(true);
  });
});

describe("isLibraryPath · temp-name leaf rules", () => {
  const root = join("tmp", "ws");

  it.each([
    ".hr-tmp.1.abc.doc.html",
    "doc.html.7654321",
    join("sub", "doc.html.123456"),
    "doc.html~",
    join("sub", "backup~"),
  ])("should reject the temp-shaped leaf %s", (rel) => {
    expect(isLibraryPath(root, join(root, rel))).toBe(false);
  });

  it.each(["doc.html.2024", join("drafts.202410", "notes.html"), join("backup~", "x.html")])(
    "should accept %s because the temp rule only applies to the leaf",
    (rel) => {
      expect(isLibraryPath(root, join(root, rel))).toBe(true);
    },
  );
});

describe("createWatcher · recursion flag handed to the source", () => {
  it("should request a recursive source for a whole-directory watch", () => {
    const { mounts, watch } = fakeSource();
    const watcher = createWatcher({ onFileChange: () => undefined }, watch);
    try {
      watcher.add("/tmp/dir", undefined);
      expect(mounts.map((mount) => mount.options)).toEqual([{ recursive: true }]);
    } finally {
      watcher.close();
    }
  });

  it("should request a non-recursive source for a single-file watch", () => {
    const { mounts, watch } = fakeSource();
    const watcher = createWatcher({ onFileChange: () => undefined }, watch);
    try {
      watcher.add("/tmp/dir", "a.html");
      expect(mounts.map((mount) => mount.options)).toEqual([{ recursive: false }]);
    } finally {
      watcher.close();
    }
  });
});

describe("createWatcher · subdirectory event delivery", () => {
  it("should deliver a nested event as the path joined under the watched dir", () => {
    withFakeTimers(() => {
      const { fires, watch } = fakeSource();
      const changes: string[] = [];
      const watcher = createWatcher({ onFileChange: (path) => changes.push(path) }, watch);
      try {
        watcher.add("/tmp/dir", undefined);
        fires[0]?.("change", join("sub", "inner.html"));
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(changes).toEqual([join("/tmp/dir", "sub", "inner.html")]);
      } finally {
        watcher.close();
      }
    });
  });

  it("should drop an event carrying an empty name instead of reporting the root itself", () => {
    withFakeTimers(() => {
      const { fires, watch } = fakeSource();
      const changes: string[] = [];
      const watcher = createWatcher({ onFileChange: (path) => changes.push(path) }, watch);
      try {
        watcher.add("/tmp/dir", undefined);
        fires[0]?.("change", "");
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(changes).toEqual([]);
      } finally {
        watcher.close();
      }
    });
  });

  it("should deliver each file exactly once under a wide burst from a single mount", () => {
    withFakeTimers(() => {
      const { fires, watch } = fakeSource();
      const changes: string[] = [];
      const watcher = createWatcher({ onFileChange: (path) => changes.push(path) }, watch);
      try {
        watcher.add("/tmp/dir", undefined);
        const names: string[] = [];
        for (let index = 0; index < 300; index += 1) {
          names.push(join(`dir${String(index % 12)}`, `f${String(index)}.html`));
        }
        for (const name of names) fires[0]?.("add", name);
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // One mounted source covers the whole subtree — no per-file mounts, no repeats.
        expect(fires).toHaveLength(1);
        expect(new Set(changes).size).toBe(names.length);
        expect(changes).toEqual(names.map((name) => join("/tmp/dir", name)));
      } finally {
        watcher.close();
      }
    });
  });
});

describe("runtime · subdirectory event routing", () => {
  const ringOf = (): {
    ring: ReturnType<typeof createEventRing>;
    hub: ReturnType<typeof createHub>;
    tap: ReturnType<typeof tapRing>;
  } => {
    const tap = tapRing(createEventRing(16));
    return { ring: tap.ring, hub: createHub({ ring: tap.ring, heartbeatMs: 60_000 }), tap };
  };

  /** Every mount fires every event: file watches name-filter themselves, so the
   *  directory watch receives the relative path and file watches the basename. */
  const runtimeOf = (
    workspace: string,
  ): {
    runtime: ReturnType<typeof createRuntime>;
    hub: ReturnType<typeof createHub>;
    ring: ReturnType<typeof createEventRing>;
    tap: ReturnType<typeof tapRing>;
    mounts: ReturnType<typeof mountLog>;
  } => {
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
    return { runtime, hub, ring, tap, mounts };
  };

  it("should publish doc.changed — not library.changed — for the active doc inside a subdirectory", async () => {
    const workspace = tmp("hr-subdir-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    mkdirSync(join(workspace, "sub"));
    writeFileSync(join(workspace, "sub", "inner.html"), DOC, "utf8");
    const { runtime, hub, ring, tap, mounts } = runtimeOf(workspace);
    try {
      await mounts.whenMounted((attached) => attached.length >= 1);
      await runtime.remember("sub/inner.html");
      writeFileSync(join(workspace, "sub", "inner.html"), `${DOC}\r\n<!-- external -->`, "utf8");
      // The recursive directory watch reports the workspace-relative name while the
      // file watch mounted during remember reports the basename — both must route
      // to doc.changed through the same realPath comparison.
      for (const mount of mounts.mounts) mount.emit("change", join("sub", "inner.html"));
      mounts.mounts.at(-1)?.emit("change", "inner.html");
      await tap.next((event) => event.type === "doc.changed");
      const events = ring.since(0).events;
      const types = events.map((event) => event.type);
      expect(types).toContain("doc.changed");
      expect(types).not.toContain("library.changed");
      expect(JSON.stringify(events[0]?.payload)).toContain('"docId":"sub/inner.html"');
    } finally {
      runtime.close();
      hub.close();
    }
  });

  it("should publish library.changed carrying the relative path for a nested file", async () => {
    const workspace = tmp("hr-libsub-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const { runtime, hub, ring, tap, mounts } = runtimeOf(workspace);
    try {
      await mounts.whenMounted((attached) => attached.length >= 1);
      for (const mount of mounts.mounts) mount.emit("add", join("sub", "deep", "new.html"));
      await tap.next((event) => event.type === "library.changed");
      const events = ring.since(0).events;
      expect(events[0]?.type).toBe("library.changed");
      expect(events[0]?.payload["path"]).toBe("sub/deep/new.html");
    } finally {
      runtime.close();
      hub.close();
    }
  });

  it("should publish library.changed for a neighboring subdirectory file while a subdirectory doc is active", async () => {
    const workspace = tmp("hr-neighbor-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    mkdirSync(join(workspace, "sub"));
    writeFileSync(join(workspace, "sub", "inner.html"), DOC, "utf8");
    const { runtime, hub, ring, tap, mounts } = runtimeOf(workspace);
    try {
      await mounts.whenMounted((attached) => attached.length >= 1);
      await runtime.remember("sub/inner.html");
      for (const mount of mounts.mounts) mount.emit("change", join("sub", "other.html"));
      await tap.next((event) => event.type === "library.changed");
      const events = ring.since(0).events;
      expect(events[0]?.type).toBe("library.changed");
      expect(events[0]?.payload["path"]).toBe("sub/other.html");
      expect(events.some((event) => event.type === "doc.changed")).toBe(false);
    } finally {
      runtime.close();
      hub.close();
    }
  });

  it("should stay silent for events under .git and node_modules", async () => {
    const workspace = tmp("hr-internals-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const { runtime, hub, ring, tap, mounts } = runtimeOf(workspace);
    try {
      await mounts.whenMounted((attached) => attached.length >= 1);
      // marker.html is fired last on the same tick: its frame publishes after
      // every noise event's synchronous verdict — a leaked frame would land first.
      for (const mount of mounts.mounts) {
        mount.emit("change", join(".git", "index"));
        mount.emit("change", join("node_modules", "pkg", "index.js"));
        mount.emit("change", join("sub", ".hreader", "state.json"));
        mount.emit("change", "marker.html");
      }
      await tap.next((event) => event.type === "library.changed");
      const events = ring.since(0).events;
      expect(events.map((event) => event.type)).toEqual(["library.changed"]);
      expect(events[0]?.payload["path"]).toBe("marker.html");
    } finally {
      runtime.close();
      hub.close();
    }
  });

  it("should stay silent for an event path escaping the workspace root", async () => {
    const workspace = tmp("hr-escape-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const { runtime, hub, ring, tap, mounts } = runtimeOf(workspace);
    try {
      await mounts.whenMounted((attached) => attached.length >= 1);
      for (const mount of mounts.mounts) {
        mount.emit("change", join("..", "escape.html"));
        mount.emit("change", "marker.html");
      }
      await tap.next((event) => event.type === "library.changed");
      const events = ring.since(0).events;
      expect(events.map((event) => event.type)).toEqual(["library.changed"]);
      expect(events[0]?.payload["path"]).toBe("marker.html");
    } finally {
      runtime.close();
      hub.close();
    }
  });

  it("should still route doc.changed for an active doc inside node_modules", async () => {
    const workspace = tmp("hr-nmdoc-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    mkdirSync(join(workspace, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(workspace, "node_modules", "pkg", "doc.html"), DOC, "utf8");
    const { runtime, hub, ring, tap, mounts } = runtimeOf(workspace);
    try {
      await mounts.whenMounted((attached) => attached.length >= 1);
      await runtime.remember(join("node_modules", "pkg", "doc.html"));
      writeFileSync(
        join(workspace, "node_modules", "pkg", "doc.html"),
        `${DOC}\r\n<!-- external -->`,
        "utf8",
      );
      // The file watch mounted during remember covers the doc's directory; its
      // basename event must route to doc.changed even though the path carries an
      // internal segment (internal filtering only applies to the library listing,
      // not to the realPath comparison for the active document). Emit on that
      // mount specifically: firing the basename on the root mount would produce
      // a library.changed for a different relative path instead.
      const docMount = mounts.mounts.find(
        (mount) => mount.dir === join(workspace, "node_modules", "pkg"),
      );
      expect(docMount).toBeDefined();
      docMount?.emit("change", "doc.html");
      await tap.next((event) => event.type === "doc.changed");
      const events = ring.since(0).events;
      const types = events.map((event) => event.type);
      expect(types).toContain("doc.changed");
      expect(types).not.toContain("library.changed");
    } finally {
      runtime.close();
      hub.close();
    }
  });

  it("should keep doc.changed routing under a symlinked workspace for a doc inside a subdirectory", async () => {
    const realWs = tmp("hr-linksub-real-");
    mkdirSync(join(realWs, "sub"));
    writeFileSync(join(realWs, "sub", "inner.html"), DOC, "utf8");
    const linkRoot = tmp("hr-linksub-root-");
    const linkWs = join(linkRoot, "ws-link");
    symlinkSync(realWs, linkWs);
    const { runtime, hub, ring, tap, mounts } = runtimeOf(linkWs);
    try {
      await mounts.whenMounted((attached) => attached.length >= 1);
      await runtime.remember("sub/inner.html");
      writeFileSync(join(realWs, "sub", "inner.html"), `${DOC}\r\n<!-- external -->`, "utf8");
      for (const mount of mounts.mounts) mount.emit("change", join("sub", "inner.html"));
      mounts.mounts.at(-1)?.emit("change", "inner.html");
      await tap.next((event) => event.type === "doc.changed");
      const events = ring.since(0).events;
      const types = events.map((event) => event.type);
      expect(types).toContain("doc.changed");
      expect(types).not.toContain("library.changed");
      expect(JSON.stringify(events[0]?.payload)).toContain('"docId":"sub/inner.html"');
    } finally {
      runtime.close();
      hub.close();
    }
  });
});

describe("runtime · mount blind-window reconcile", () => {
  const ringOf = (): {
    ring: ReturnType<typeof createEventRing>;
    hub: ReturnType<typeof createHub>;
    tap: ReturnType<typeof tapRing>;
  } => {
    const tap = tapRing(createEventRing(16));
    return { ring: tap.ring, hub: createHub({ ring: tap.ring, heartbeatMs: 60_000 }), tap };
  };

  /**
   * Injected source that models the mount blind window exactly: `ready` is
   * parked until the test fires it, so a directory created between mount and
   * ready is simply absent from the source's attached set — the FSEvents loss
   * chokidar can take on a saturated CPU. `add`/`watchedDirs` expose the
   * source-level attach bookkeeping the ready-reconcile needs.
   */
  const blindSource = (): {
    readonly mounts: ReturnType<typeof mountLog>;
    readonly readyFns: Map<string, (() => void)[]>;
    readonly added: string[];
  } => {
    // Every mount parked on the same dir collects a handler — the runtime mounts
    // both the recursive dir mount and the doc file mount on the workspace root,
    // so keying by dir alone would let the heartbeat handler shadow the reconcile one.
    const readyFns = new Map<string, (() => void)[]>();
    const added: string[] = [];
    const mounts = mountLog((dir) => {
      const dirs = new Set<string>([dir]);
      const handle = {
        close: () => undefined,
        ready: (handler: () => void) => {
          const list = readyFns.get(dir) ?? [];
          list.push(handler);
          readyFns.set(dir, list);
        },
        reconcile: {
          watchedDirs: () => [...dirs],
          add: (path: string) => {
            added.push(path);
            dirs.add(path);
          },
        },
      };
      return handle;
    });
    return { mounts, readyFns, added };
  };

  const fireReady = (readyFns: Map<string, (() => void)[]>, dir: string): void => {
    for (const ready of readyFns.get(dir) ?? []) ready();
  };

  const libraryFrame =
    (rel: string) =>
    (event: SseEvent): boolean =>
      event.type === "library.changed" && JSON.stringify(event.payload).includes(`"${rel}"`);

  const runtimeOf = (
    workspace: string,
    mounts: ReturnType<typeof mountLog>,
  ): {
    runtime: ReturnType<typeof createRuntime>;
    hub: ReturnType<typeof createHub>;
    ring: ReturnType<typeof createEventRing>;
    tap: ReturnType<typeof tapRing>;
  } => {
    const { ring, hub, tap } = ringOf();
    const runtime = createRuntime(
      { workspace, docId: "doc.html", bodyMs: 200 },
      {
        patch: nodePatchDeps,
        style: nodeStyleDeps(workspace),
        watch: mounts.watch,
      },
      hub,
    );
    return { runtime, hub, ring, tap };
  };

  const rootMountDir = async (mounts: ReturnType<typeof mountLog>): Promise<string> => {
    await mounts.whenMounted((attached) => attached.some((mount) => mount.recursive));
    return mounts.mounts.find((mount) => mount.recursive)?.dir ?? "";
  };

  it("should publish a file written inside a directory created in the mount blind window", async () => {
    const workspace = tmp("hr-blind-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const { mounts, readyFns, added } = blindSource();
    const { runtime, hub, tap } = runtimeOf(workspace, mounts);
    try {
      const root = await rootMountDir(mounts);
      // The directory is created while the source's initial scan is in flight:
      // its addDir is the event the kernel can drop — the source reports ready
      // having never attached it, and nothing inside it can ever surface.
      mkdirSync(join(workspace, "sub", "fresh"), { recursive: true });
      writeFileSync(join(workspace, "sub", "fresh", "x.html"), DOC, "utf8");
      expect(readyFns.get(root)).not.toHaveLength(0);
      fireReady(readyFns, root);
      await tap.next(libraryFrame("sub/fresh/x.html"));
      // The reconcile attached the top-most missed dir; its subtree rides the
      // source's own recursion, so a later write publishes on the normal path.
      expect(added).toEqual([join(workspace, "sub")]);
      for (const mount of mounts.mounts) mount.emit("change", join("sub", "fresh", "y.html"));
      await tap.next(libraryFrame("sub/fresh/y.html"));
    } finally {
      runtime.close();
      hub.close();
    }
  });

  it("should publish a leaf written into an attached directory during the mount blind window", async () => {
    const workspace = tmp("hr-blindleaf-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    // Pre-existing content kept deliberately old-stamped: a leaf whose mtime
    // precedes the mount start must stay silent — only the window write counts.
    const old = join(workspace, "old.html");
    writeFileSync(old, DOC, "utf8");
    utimesSync(old, 0, 0);
    const { mounts, readyFns, added } = blindSource();
    const { runtime, hub, ring, tap } = runtimeOf(workspace, mounts);
    try {
      const root = await rootMountDir(mounts);
      // The leaf lands while the source's initial scan is in flight: it is
      // recorded as pre-existing and its event never arrives — but its mtime
      // sits at/after the mount start, so the ready reconcile must report it.
      writeFileSync(join(workspace, "fresh.html"), DOC, "utf8");
      expect(readyFns.get(root)).not.toHaveLength(0);
      fireReady(readyFns, root);
      await tap.next(libraryFrame("fresh.html"));
      // The workspace root stayed attached throughout: no attach bookkeeping.
      expect(added).toEqual([]);
      // A real event after the publishes proves the reconcile has emitted
      // everything it will — old.html must not have been re-announced ahead of it.
      for (const mount of mounts.mounts) mount.emit("add", "marker.html");
      await tap.next(libraryFrame("marker.html"));
      const paths = ring.since(0).events.map((event) => JSON.stringify(event.payload));
      expect(paths.some((path) => path.includes("old.html"))).toBe(false);
    } finally {
      runtime.close();
      hub.close();
    }
  });

  it("should not attach or publish ignored directories the walk finds missed", async () => {
    const workspace = tmp("hr-blind-ignored-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const { mounts, readyFns, added } = blindSource();
    const { runtime, hub, ring, tap } = runtimeOf(workspace, mounts);
    try {
      const root = await rootMountDir(mounts);
      for (const dir of ["node_modules", ".GIT", join(".hreader", "history")]) {
        mkdirSync(join(workspace, dir), { recursive: true });
        writeFileSync(join(workspace, dir, "x.html"), DOC, "utf8");
      }
      // A real missed dir with only a tmp-named leaf: nothing publishable.
      mkdirSync(join(workspace, "sub"));
      writeFileSync(join(workspace, "sub", "x.tmp"), "tmp", "utf8");
      writeFileSync(join(workspace, "sub", "keep.html"), DOC, "utf8");
      expect(readyFns.get(root)).not.toHaveLength(0);
      fireReady(readyFns, root);
      // keep.html's frame proves the walk ran past every ignored entry.
      await tap.next(libraryFrame("sub/keep.html"));
      // `.hreader` is the store scope's descendable root — it attaches like any
      // missed dir; `.GIT`, `node_modules` and `.hreader/history` never do.
      expect(added.sort()).toEqual([join(workspace, ".hreader"), join(workspace, "sub")].sort());
      const paths = ring.since(0).events.map((event) => JSON.stringify(event.payload));
      expect(
        paths.some(
          (path) =>
            path.includes("node_modules") ||
            path.includes(".GIT") ||
            path.includes("history") ||
            path.includes("x.tmp"),
        ),
      ).toBe(false);
    } finally {
      runtime.close();
      hub.close();
    }
  });

  it("should reconcile through a symlinked workspace but never attach a directory link escaping it", async () => {
    const realWs = tmp("hr-blind-real-");
    writeFileSync(join(realWs, "doc.html"), DOC, "utf8");
    const outside = tmp("hr-blind-outside-");
    mkdirSync(join(outside, "evil"));
    writeFileSync(join(outside, "evil", "x.html"), DOC, "utf8");
    const linkRoot = tmp("hr-blind-link-");
    const linkWs = join(linkRoot, "ws-link");
    symlinkSync(realWs, linkWs);
    const { mounts, readyFns, added } = blindSource();
    const { runtime, hub, ring, tap } = runtimeOf(linkWs, mounts);
    try {
      const root = await rootMountDir(mounts);
      // The mount anchors at the resolved workspace, not the link path.
      expect(root).toBe(realpathSync(realWs));
      mkdirSync(join(realWs, "sub"));
      writeFileSync(join(realWs, "sub", "x.html"), DOC, "utf8");
      // A blind-window symlink pointing outside the workspace: it is a leaf in
      // the walk, never descended and never attached as a directory.
      symlinkSync(join(outside, "evil"), join(realWs, "linked-out"));
      expect(readyFns.get(root)).not.toHaveLength(0);
      fireReady(readyFns, root);
      await tap.next(libraryFrame("sub/x.html"));
      expect(added).toEqual([join(realWs, "sub")]);
      const paths = ring.since(0).events.map((event) => JSON.stringify(event.payload));
      expect(paths.some((path) => path.includes("evil") || path.includes("linked-out"))).toBe(
        false,
      );
    } finally {
      runtime.close();
      hub.close();
    }
  });
});

describe("createWatcher · ready reconcile edges", () => {
  /**
   * Source with reconcile bookkeeping and a parked `ready`, at createWatcher
   * level: `dirs` is the source's watched-dir set (the mount root enters it at
   * attach), `added` records every `reconcile.add`, and `fire` runs the parked
   * ready handler. Combined with a fabricated `listDir` the whole reconcile
   * runs without touching real fs.
   */
  const readySource = (
    watchedDirs?: () => readonly string[],
  ): {
    readonly watch: WatchFn;
    readonly dirs: Set<string>;
    readonly added: string[];
    readonly fires: OnEvent[];
    readonly readyCount: () => number;
    readonly fire: () => void;
  } => {
    const dirs = new Set<string>();
    const added: string[] = [];
    const fires: OnEvent[] = [];
    let readyFn: (() => void) | undefined;
    let registrations = 0;
    const watch: WatchFn = (dir, onEvent) => {
      dirs.add(dir);
      fires.push(onEvent);
      const handle = {
        close: () => undefined,
        ready: (handler: () => void) => {
          registrations += 1;
          readyFn = handler;
        },
        reconcile: {
          watchedDirs: watchedDirs ?? (() => [...dirs]),
          add: (path: string) => {
            added.push(path);
            dirs.add(path);
          },
        },
      };
      return handle;
    };
    return {
      watch,
      dirs,
      added,
      fires,
      readyCount: () => registrations,
      fire: () => readyFn?.(),
    };
  };

  const entriesOf =
    (tree: Readonly<Record<string, readonly { name: string; dir: boolean; mtimeMs?: number }[]>>) =>
    (
      dir: string,
    ): Promise<readonly { name: string; mtimeMs?: number; isDirectory: () => boolean }[]> => {
      const entries = tree[dir];
      if (entries === undefined) return Promise.reject(new Error("ENOENT"));
      return Promise.resolve(
        entries.map((entry) => ({
          name: entry.name,
          ...(entry.mtimeMs === undefined ? {} : { mtimeMs: entry.mtimeMs }),
          isDirectory: () => entry.dir,
        })),
      );
    };

  /** The reconcile's awaited listDir hops are microtasks — a bounded chain drains a small tree. */
  const drain = async (): Promise<void> => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  };

  /** Test cadence for the post-ready sweep: exercises the injected option, so the
   *  tests never depend on the product's 30 s safety-net default. */
  const SWEEP_MS = 100;

  it("should attach a missed directory and replay its leaves, but never re-announce a watched dir's contents", async () => {
    vi.useFakeTimers();
    try {
      const { watch, dirs, added, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [
              { name: "sub", dir: true },
              { name: "known", dir: true },
              { name: "known2", dir: true },
              { name: "old.html", dir: false },
            ],
            "/tmp/dir/sub": [{ name: "x.html", dir: false }],
            "/tmp/dir/known": [{ name: "inner.html", dir: false }],
            "/tmp/dir/known2": [],
          }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        // `sub` was missed by the initial scan; `known` was attached normally —
        // the reconcile must not re-announce its existing contents.
        dirs.add("/tmp/dir/known");
        dirs.add("/tmp/dir/known2");
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(added).toEqual(["/tmp/dir/sub"]);
        expect(changes).toEqual([join("/tmp/dir", "sub", "x.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should report a leaf stamped inside the mount window while its directory stayed attached", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [
              // Stamped after any mount start: the scan recorded it as
              // pre-existing, so no event can ever arrive for it.
              { name: "fresh.html", dir: false, mtimeMs: Number.MAX_SAFE_INTEGER },
              { name: "old.html", dir: false, mtimeMs: 0 },
            ],
          }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // No directory was missed — the whole publish is the file-level verdict:
        // fresh.html lands exactly once and the pre-existing leaf keeps silent.
        expect(added).toEqual([]);
        expect(changes).toEqual([join("/tmp/dir", "fresh.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should report a leaf stamped at the exact mount-start instant", async () => {
    vi.useFakeTimers();
    try {
      const { watch, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [{ name: "edge.html", dir: false, mtimeMs: 1000 }],
          }),
          now: () => 1000,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // The stamp and the mount share the instant: the window's edge is
        // inclusive — a strict `>` would drop a write from the start tick itself.
        expect(changes).toEqual([join("/tmp/dir", "edge.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should report a leaf whose stamp reads older than the mount instant on a coarse-timestamp filesystem", async () => {
    vi.useFakeTimers();
    try {
      const { watch, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [
              // The write landed inside the blind window (after the mount start
              // in real ordering), but this filesystem stores mtimes at a coarser
              // quantum than the wall clock — FAT-era 2 s, HFS+ 1 s, fuse
              // rounding — so the stamp reads a tick BEFORE the mount instant.
              // A bare `>=` drops it and the leaf stays silent forever.
              { name: "fresh.html", dir: false, mtimeMs: 999 },
            ],
          }),
          now: () => 1000,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(changes).toEqual([join("/tmp/dir", "fresh.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should keep a leaf silent whose stamp predates the mount instant beyond the timestamp slack", async () => {
    vi.useFakeTimers();
    try {
      const { watch, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [
              // Genuinely pre-existing: its stamp sits outside the slack — the
              // slack is a correction for fs quantization, not a wider window.
              { name: "old.html", dir: false, mtimeMs: 999 },
            ],
          }),
          now: () => 4000,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(changes).toEqual([]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should not re-announce a leaf the source already delivered during the mount window", async () => {
    vi.useFakeTimers();
    try {
      const { watch, fires, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [{ name: "fresh.html", dir: false, mtimeMs: Number.MAX_SAFE_INTEGER }],
          }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        // The armed watch caught this write after all and its delivery completed
        // before ready: the reconcile must not emit a second frame for a name
        // already published downstream.
        fires[0]?.("add", "fresh.html");
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(changes).toEqual([join("/tmp/dir", "fresh.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should emit once for a window-stamped leaf inside a missed directory", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [{ name: "sub", dir: true }],
            "/tmp/dir/sub": [{ name: "x.html", dir: false, mtimeMs: Number.MAX_SAFE_INTEGER }],
          }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // The missed-dir replay and the fresh-leaf verdict both cover this leaf —
        // it must still land exactly once.
        expect(added).toEqual(["/tmp/dir/sub"]);
        expect(changes).toEqual([join("/tmp/dir", "sub", "x.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should not replay a leaf the source already delivered inside a missed directory", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fires, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [{ name: "sub", dir: true }],
            "/tmp/dir/sub": [{ name: "x.html", dir: false, mtimeMs: 0 }],
          }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        // Stale-stamped, so only the replay could emit it — and the replay defers
        // to the delivery already on record (which completes before ready).
        fires[0]?.("add", join("sub", "x.html"));
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(added).toEqual(["/tmp/dir/sub"]);
        expect(changes).toEqual([join("/tmp/dir", "sub", "x.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should keep the leaf-name ignore rules on window-stamped leaves", async () => {
    vi.useFakeTimers();
    try {
      const { watch, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [
              { name: "draft~", dir: false, mtimeMs: Number.MAX_SAFE_INTEGER },
              { name: "doc.html.1234567", dir: false, mtimeMs: Number.MAX_SAFE_INTEGER },
              {
                name: ".hr-tmp.1.abc.doc.html",
                dir: false,
                mtimeMs: Number.MAX_SAFE_INTEGER,
              },
              { name: "keep.html", dir: false, mtimeMs: Number.MAX_SAFE_INTEGER },
            ],
          }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // Freshness never overrides the residue rules: tmp-shaped leaves stay
        // silent exactly like the source's own ignored set would drop them.
        expect(changes).toEqual([join("/tmp/dir", "keep.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should stay silent for a leaf whose listing carries no stamp", async () => {
    vi.useFakeTimers();
    try {
      const { watch, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [
              // No mtimeMs on this entry: the listing source cannot prove the leaf
              // landed inside the window — "absent" must not read as "fresh".
              { name: "nostamp.html", dir: false },
              { name: "keep.html", dir: false, mtimeMs: Number.MAX_SAFE_INTEGER },
            ],
          }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(changes).toEqual([join("/tmp/dir", "keep.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should attach a directory the source never reported once the sweep re-runs", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      // Mutable listing: `fresh` only appears between the ready pass and the
      // next sweep — the same shape as a parent-dir fs event the source dropped.
      const tree: Record<string, readonly { name: string; dir: boolean; mtimeMs?: number }[]> = {
        "/tmp/dir": [{ name: "a.html", dir: false, mtimeMs: 0 }],
      };
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf(tree),
          reconcileSweepMs: SWEEP_MS,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        // A quiet pass before the mutation: settled inside the async advance,
        // it attaches and emits nothing on a tree the source already covers.
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2);
        expect(added).toEqual([]);
        expect(changes).toEqual([]);

        tree["/tmp/dir"] = [
          { name: "a.html", dir: false, mtimeMs: 0 },
          { name: "fresh", dir: true },
        ];
        tree["/tmp/dir/fresh"] = [{ name: "x.html", dir: false, mtimeMs: 0 }];
        // Async advances let the fired pass's awaited walk settle inside the
        // advance — the next timer is armed only when it finishes.
        await vi.advanceTimersByTimeAsync(SWEEP_MS);
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        expect(added).toEqual(["/tmp/dir/fresh"]);
        expect(changes).toEqual([join("/tmp/dir", "fresh", "x.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should not replay a leaf already announced while its dir stays missed", async () => {
    vi.useFakeTimers();
    try {
      // `watchedDirs` pinned to the root: every attach attempt reads as missed,
      // so each pass retries the same replay — the ledger holds it to one frame.
      const { watch, added, fire } = readySource(() => ["/tmp/dir"]);
      const changes: string[] = [];
      const tree: Record<string, readonly { name: string; dir: boolean; mtimeMs?: number }[]> = {
        "/tmp/dir": [{ name: "fresh", dir: true }],
        "/tmp/dir/fresh": [{ name: "x.html", dir: false, mtimeMs: 0 }],
      };
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf(tree),
          reconcileSweepMs: SWEEP_MS,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2);
        expect(changes).toEqual([join("/tmp/dir", "fresh", "x.html")]);
        changes.length = 0;

        await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        // The dir stayed missed so passes kept attaching — but the announced
        // leaf never repeated.
        expect(added.length).toBeGreaterThan(1);
        expect(changes).toEqual([]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should still sweep-report a leaf whose earlier unlink was delivered", async () => {
    vi.useFakeTimers();
    try {
      const { watch, fires, fire } = readySource();
      const changes: string[] = [];
      const tree: Record<string, readonly { name: string; dir: boolean; mtimeMs?: number }[]> = {
        "/tmp/dir": [],
      };
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf(tree),
          reconcileSweepMs: SWEEP_MS,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        // A delivered unlink only records absence: the leaf's recreate inside a
        // directory the source never attached must still surface through the
        // sweep's replay, so "unlink" cannot count toward the ledger.
        fires[0]?.("unlink", "fresh/back.html");
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2);
        tree["/tmp/dir"] = [{ name: "fresh", dir: true }];
        tree["/tmp/dir/fresh"] = [{ name: "back.html", dir: false, mtimeMs: 0 }];
        changes.length = 0;
        await vi.advanceTimersByTimeAsync(SWEEP_MS);
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        expect(changes).toEqual([join("/tmp/dir", "fresh", "back.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should stop reconciling once the watcher closes", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const listings: string[] = [];
      const tree: Record<string, readonly { name: string; dir: boolean; mtimeMs?: number }[]> = {
        "/tmp/dir": [{ name: "fresh", dir: true }],
        "/tmp/dir/fresh": [{ name: "x.html", dir: false, mtimeMs: 0 }],
      };
      const listDir = (dir: string) => {
        listings.push(dir);
        return entriesOf(tree)(dir);
      };
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir,
          reconcileSweepMs: SWEEP_MS,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        watcher.close();
        added.length = 0;
        listings.length = 0;
        vi.advanceTimersByTime(5_000);
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(added).toEqual([]);
        expect(listings).toEqual([]);
        expect(changes).toEqual([]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should sweep through the dirent listing without per-entry lstat", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const fs = fakeFs({ "/tmp/dir/a.html": "x" });
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          fs: fs.port,
          reconcileSweepMs: SWEEP_MS,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2);
        added.length = 0;
        changes.length = 0;
        fs.state.log.length = 0;

        // `sub` appears only now — the post-ready drop the sweep exists for.
        fs.state.dirs.add("/tmp/dir/sub");
        fs.state.files.set("/tmp/dir/sub/x.html", new TextEncoder().encode("y"));
        await vi.advanceTimersByTimeAsync(SWEEP_MS);
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        // The safety-net pass is directory-level: one readdir-with-kinds per
        // directory, never a per-leaf lstat. `sub` was missed by the source —
        // the pass attaches it and replays its leaf.
        expect(added).toEqual(["/tmp/dir/sub"]);
        expect(changes).toEqual([join("/tmp/dir", "sub", "x.html")]);
        expect(fs.state.log.some((entry) => entry.startsWith("readdirEntries:"))).toBe(true);
        expect(fs.state.log.some((entry) => entry.startsWith("lstat:"))).toBe(false);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should fall back to per-entry stat when the fs port cannot list entry kinds", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const seeded = fakeFs({ "/tmp/dir/a.html": "x" });
      // A port without `readdirEntries` must still reconcile — same walk,
      // entry kinds asked one stat at a time.
      let lstatCalls = 0;
      const fs: FileSystem = {
        ...seeded.port,
        lstat: async (path) => {
          lstatCalls += 1;
          return seeded.port.lstat(path);
        },
      };
      Reflect.deleteProperty(fs, "readdirEntries");
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          fs,
          reconcileSweepMs: SWEEP_MS,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2);
        added.length = 0;
        changes.length = 0;
        lstatCalls = 0;

        // `sub` appears only now — the post-ready drop the sweep exists for.
        seeded.state.dirs.add("/tmp/dir/sub");
        seeded.state.files.set("/tmp/dir/sub/x.html", new TextEncoder().encode("y"));
        await vi.advanceTimersByTimeAsync(SWEEP_MS);
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        // No dirent channel: the same pass runs on name + lstat — slower, same verdict.
        expect(lstatCalls).toBeGreaterThan(0);
        expect(added).toEqual(["/tmp/dir/sub"]);
        expect(changes).toEqual([join("/tmp/dir", "sub", "x.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should not re-announce a fresh-stamped leaf inside an attached directory on a sweep pass", async () => {
    vi.useFakeTimers();
    try {
      const { watch, dirs, added, fire } = readySource();
      const changes: string[] = [];
      // `known` stays attached the whole time; `n.html` appears inside it after
      // ready with a post-mount stamp — a leaf verdict the ready pass owns, but
      // the directory-level sweep must not inspect.
      const tree: Record<string, readonly { name: string; dir: boolean; mtimeMs?: number }[]> = {
        "/tmp/dir": [{ name: "known", dir: true }],
        "/tmp/dir/known": [],
      };
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf(tree),
          reconcileSweepMs: SWEEP_MS,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        dirs.add("/tmp/dir/known");
        fire();
        await drain();
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2);
        expect(added).toEqual([]);
        expect(changes).toEqual([]);

        tree["/tmp/dir/known"] = [{ name: "n.html", dir: false, mtimeMs: Number.MAX_SAFE_INTEGER }];
        await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
        expect(added).toEqual([]);
        expect(changes).toEqual([]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should attach missed dirs top-most-first while replaying their leaves once", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      // `c` is the top-most miss: `d` nests inside it, so one pass attaches
      // `c` only — `d` waits for the next — while the replay already announces
      // the leaves it found inside every missed dir, exactly once.
      const tree: Record<string, readonly { name: string; dir: boolean; mtimeMs?: number }[]> = {
        "/tmp/dir": [{ name: "seed.html", dir: false, mtimeMs: 0 }],
      };
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf(tree),
          reconcileSweepMs: SWEEP_MS,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2);
        expect(changes).toEqual([]);

        tree["/tmp/dir"] = [
          { name: "seed.html", dir: false, mtimeMs: 0 },
          { name: "c", dir: true },
        ];
        tree["/tmp/dir/c"] = [
          { name: "x.html", dir: false, mtimeMs: 0 },
          { name: "d", dir: true },
        ];
        tree["/tmp/dir/c/d"] = [{ name: "y.html", dir: false, mtimeMs: 0 }];
        // One settled pass per advance: `c` attaches top-most-first, `d` only
        // once `c` is watched — while the first pass already replays the leaves
        // it found inside every missed dir (`y.html` announces once, early).
        await vi.advanceTimersByTimeAsync(SWEEP_MS);
        expect(added).toEqual(["/tmp/dir/c"]);
        expect(changes).toEqual([]);
        await vi.advanceTimersByTimeAsync(SWEEP_MS);
        expect(added).toEqual(["/tmp/dir/c", "/tmp/dir/c/d"]);
        expect(changes).toEqual([
          join("/tmp/dir", "c", "x.html"),
          join("/tmp/dir", "c", "d", "y.html"),
        ]);
        await vi.advanceTimersByTimeAsync(SWEEP_MS);
        expect(changes).toEqual([
          join("/tmp/dir", "c", "x.html"),
          join("/tmp/dir", "c", "d", "y.html"),
        ]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should re-run the sweep on the injected cadence", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const tree: Record<string, readonly { name: string; dir: boolean; mtimeMs?: number }[]> = {
        "/tmp/dir": [{ name: "seed.html", dir: false, mtimeMs: 0 }],
      };
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf(tree),
          reconcileSweepMs: SWEEP_MS,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();

        tree["/tmp/dir"] = [
          { name: "seed.html", dir: false, mtimeMs: 0 },
          { name: "fresh", dir: true },
        ];
        tree["/tmp/dir/fresh"] = [{ name: "x.html", dir: false, mtimeMs: 0 }];
        // The chain arms at the ready pass's settle: one ms short, nothing; on it, a pass.
        await vi.advanceTimersByTimeAsync(SWEEP_MS - 1);
        expect(added).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(added).toEqual(["/tmp/dir/fresh"]);
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        expect(changes).toEqual([join("/tmp/dir", "fresh", "x.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should default the sweep cadence to a safety-net interval, not the test cadence", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const tree: Record<string, readonly { name: string; dir: boolean; mtimeMs?: number }[]> = {
        "/tmp/dir": [{ name: "seed.html", dir: false, mtimeMs: 0 }],
      };
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf(tree),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();

        tree["/tmp/dir"] = [
          { name: "seed.html", dir: false, mtimeMs: 0 },
          { name: "fresh", dir: true },
        ];
        tree["/tmp/dir/fresh"] = [{ name: "x.html", dir: false, mtimeMs: 0 }];
        // A safety net, not a poll: no pass fires before the default interval.
        await vi.advanceTimersByTimeAsync(29_999);
        expect(added).toEqual([]);
        await vi.advanceTimersByTimeAsync(2);
        expect(added).toEqual(["/tmp/dir/fresh"]);
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
        expect(changes).toEqual([join("/tmp/dir", "fresh", "x.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should not arm the sweep before the mount is ready", async () => {
    vi.useFakeTimers();
    try {
      const { watch } = readySource();
      const listings: string[] = [];
      const tree: Record<string, readonly { name: string; dir: boolean; mtimeMs?: number }[]> = {
        "/tmp/dir": [{ name: "fresh", dir: true }],
        "/tmp/dir/fresh": [{ name: "x.html", dir: false, mtimeMs: 0 }],
      };
      const watcher = createWatcher(
        {
          onFileChange: () => undefined,
          listDir: (dir) => {
            listings.push(dir);
            return entriesOf(tree)(dir);
          },
          reconcileSweepMs: SWEEP_MS,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        vi.advanceTimersByTime(120_000);
        await drain();
        // No ready ever arrived: nothing walked, nothing armed.
        expect(listings).toEqual([]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should never overlap sweep passes while a walk is still settling", async () => {
    vi.useFakeTimers();
    try {
      const { watch, fire } = readySource();
      const tree: Record<string, readonly { name: string; dir: boolean; mtimeMs?: number }[]> = {
        "/tmp/dir": [{ name: "seed.html", dir: false, mtimeMs: 0 }],
      };
      const releases: (() => void)[] = [];
      const listDir = (
        dir: string,
      ): Promise<readonly { name: string; mtimeMs?: number; isDirectory: () => boolean }[]> => {
        return new Promise((resolve) => {
          releases.push(() => {
            resolve(entriesOf(tree)(dir));
          });
        });
      };
      const watcher = createWatcher(
        {
          onFileChange: () => undefined,
          listDir,
          reconcileSweepMs: SWEEP_MS,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        // The ready pass's first listDir is in flight — sweeping several
        // cadences while it pends must not start a second walk.
        vi.advanceTimersByTime(SWEEP_MS * 3);
        expect(releases.length).toBe(1);
        releases[0]?.();
        await drain();
        vi.advanceTimersByTime(SWEEP_MS);
        expect(releases.length).toBe(2);
        releases[1]?.();
        await drain();
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should stamp leaves through the fs port when no listDir is injected", async () => {
    vi.useFakeTimers();
    try {
      const { watch, fire } = readySource();
      const fs = fakeFs({
        "/tmp/dir/fresh.html": "x",
        "/tmp/dir/old.html": "y",
      });
      fs.state.mtimes.set("/tmp/dir/fresh.html", Number.MAX_SAFE_INTEGER);
      fs.state.mtimes.set("/tmp/dir/old.html", 0);
      const changes: string[] = [];
      const watcher = createWatcher(
        { onFileChange: (path) => changes.push(path), fs: fs.port },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // listDir's mtime comes from the port's own lstat — no injected listing.
        expect(changes).toEqual([join("/tmp/dir", "fresh.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should bail when the source cannot account for the mount root", async () => {
    vi.useFakeTimers();
    try {
      const { watch, dirs, added, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({ "/tmp/dir": [{ name: "sub", dir: true }] }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        dirs.delete("/tmp/dir");
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(added).toEqual([]);
        expect(changes).toEqual([]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should attach a directory whose own listing fails and keep walking the rest", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [
              { name: "gone", dir: true },
              { name: "sub", dir: true },
            ],
            "/tmp/dir/sub": [{ name: "x.html", dir: false }],
            // "/tmp/dir/gone" has no listing: it vanished between walk and readdir.
          }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(added.sort()).toEqual(["/tmp/dir/gone", "/tmp/dir/sub"].sort());
        expect(changes).toEqual([join("/tmp/dir", "sub", "x.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should leave the mount untouched when the source's bookkeeping throws", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource(() => {
        throw new Error("getWatched blew up");
      });
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({ "/tmp/dir": [] }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(added).toEqual([]);
        expect(changes).toEqual([]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should not reconcile a mount that closed before the source reported ready", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({ "/tmp/dir": [{ name: "sub", dir: true }] }),
        },
        watch,
      );
      watcher.add("/tmp/dir", undefined);
      watcher.close();
      fire();
      await drain();
      vi.advanceTimersByTime(DEBOUNCE_MS * 2);
      expect(added).toEqual([]);
      expect(changes).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should stop mid-walk when the watcher closes while a listing is in flight", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      let calls = 0;
      const listDir = entriesOf({
        "/tmp/dir": [
          { name: "first", dir: true },
          { name: "second", dir: true },
        ],
        "/tmp/dir/first": [],
        "/tmp/dir/second": [],
      });
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: (dir) => {
            calls += 1;
            // "second" is listed first (LIFO): closing mid-walk leaves "first" queued.
            if (dir === "/tmp/dir/second") watcher.close();
            return listDir(dir);
          },
        },
        watch,
      );
      watcher.add("/tmp/dir", undefined);
      fire();
      await drain();
      vi.advanceTimersByTime(DEBOUNCE_MS * 2);
      // The walk must stop at the close: root + "second" were listed, "first" never was.
      expect(calls).toBe(2);
      expect(added).toEqual([]);
      expect(changes).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should walk every entry when the count fits the injected cap exactly", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const notes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [{ name: "sub", dir: true }],
            "/tmp/dir/sub": [
              { name: "a.html", dir: false },
              { name: "b.html", dir: false },
            ],
          }),
          reconcileMaxEntries: 3,
          diagnose: (message) => {
            notes.push(message);
          },
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // Entries at exactly the cap are still processed — the walk only stops on the next one.
        expect(added).toEqual(["/tmp/dir/sub"]);
        expect(changes).toEqual([
          join("/tmp/dir", "sub", "a.html"),
          join("/tmp/dir", "sub", "b.html"),
        ]);
        expect(notes).toEqual([]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should emit one bounded diagnostic and stop walking past the injected entry cap", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const notes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [{ name: "sub", dir: true }],
            "/tmp/dir/sub": [
              { name: "a.html", dir: false },
              { name: "b.html", dir: false },
              { name: "c.html", dir: false },
            ],
          }),
          reconcileMaxEntries: 3,
          diagnose: (message) => {
            notes.push(message);
          },
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // The cap hit inside sub's listing: entries already counted still replay,
        // the truncated tail is what the diagnostic reports.
        expect(added).toEqual(["/tmp/dir/sub"]);
        expect(changes).toEqual([
          join("/tmp/dir", "sub", "a.html"),
          join("/tmp/dir", "sub", "b.html"),
        ]);
        expect(notes).toHaveLength(1);
        // Workspace-relative, no host paths, bounded length — a short name is
        // reported whole (no slicing ellipsis).
        expect(notes[0]).toContain("sub");
        expect(notes[0]).toContain("上限");
        expect(notes[0]).not.toContain("...");
        expect(notes[0]).not.toContain("/tmp");
        expect(notes[0]?.length).toBeLessThan(220);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should report a root-level truncation as '.' in the diagnostic", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const notes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          // The cap hits while listing the mount root itself: the queued dir is never
          // processed and the walk reports the truncation at the root as ".".
          listDir: entriesOf({
            "/tmp/dir": [
              { name: "sub", dir: true },
              { name: "a.html", dir: false },
            ],
          }),
          reconcileMaxEntries: 1,
          diagnose: (message) => {
            notes.push(message);
          },
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(added).toEqual([]);
        expect(changes).toEqual([]);
        expect(notes).toHaveLength(1);
        expect(notes[0]).toContain("在 . 下");
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should bound the diagnostic path to 160 chars when the truncated dir is deeply nested", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const notes: string[] = [];
      const outer = "x".repeat(90);
      const inner = "y".repeat(90);
      const outerAbs = join("/tmp/dir", outer);
      const innerAbs = join(outerAbs, inner);
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [{ name: outer, dir: true }],
            [outerAbs]: [{ name: inner, dir: true }],
            [innerAbs]: [
              { name: "a.html", dir: false },
              { name: "b.html", dir: false },
            ],
          }),
          reconcileMaxEntries: 3,
          diagnose: (message) => {
            notes.push(message);
          },
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // outer is the top-most miss; inner rides its subtree re-scan, a.html replayed.
        expect(added).toEqual([outerAbs]);
        expect(changes).toEqual([join(innerAbs, "a.html")]);
        expect(notes).toHaveLength(1);
        // The 181-char relative path is sliced before the ellipsis — never the full name.
        expect(notes[0]).not.toContain(inner);
        expect(notes[0]).toContain("...");
        expect(notes[0]).not.toContain("/tmp");
        expect(notes[0]?.length).toBeLessThan(220);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should list through the fs port when no listDir is injected", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const fs = fakeFs({
        "/tmp/dir/.keep": "",
        "/tmp/dir/sub/x.html": "x",
      });
      // Pre-existing leaves: their stamps must precede the mount start, or the
      // file-level reconcile could re-announce them — seededAt lands in the same
      // millisecond as the mount on a fast machine.
      fs.state.mtimes.set("/tmp/dir/.keep", 0);
      fs.state.mtimes.set("/tmp/dir/sub/x.html", 0);
      const changes: string[] = [];
      const watcher = createWatcher(
        { onFileChange: (path) => changes.push(path), fs: fs.port },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(added).toEqual(["/tmp/dir/sub"]);
        expect(changes).toEqual([join("/tmp/dir", "sub", "x.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should refuse to walk when the mount root is not reported watched", async () => {
    vi.useFakeTimers();
    try {
      // A source that lost track of the mount itself cannot be trusted to diff —
      // the reconcile bails before the first listDir hop.
      const { watch, added, fire } = readySource(() => []);
      let calls = 0;
      const base = entriesOf({ "/tmp/dir": [{ name: "sub", dir: true }] });
      const listDir = (
        dir: string,
      ): Promise<readonly { name: string; isDirectory: () => boolean }[]> => {
        calls += 1;
        return base(dir);
      };
      const watcher = createWatcher({ onFileChange: () => undefined, listDir }, watch);
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(calls).toBe(0);
        expect(added).toEqual([]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should stop popping queued dirs once the cap is hit inside a listing", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const notes: string[] = [];
      let calls = 0;
      const base = entriesOf({
        "/tmp/dir": [
          { name: "a", dir: true },
          { name: "b", dir: true },
        ],
        "/tmp/dir/a": [{ name: "y.html", dir: false }],
        "/tmp/dir/b": [{ name: "x.html", dir: false }],
      });
      const listDir = (
        dir: string,
      ): Promise<readonly { name: string; isDirectory: () => boolean }[]> => {
        calls += 1;
        return base(dir);
      };
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir,
          reconcileMaxEntries: 2,
          diagnose: (message) => {
            notes.push(message);
          },
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // a and b fill the cap inside the root listing; only b (LIFO) is popped and
        // truncated — a is never listed, never attached. A `false` break keeps
        // popping a; a `>=` break stops before b.
        expect(calls).toBe(2);
        expect(added).toEqual(["/tmp/dir/b"]);
        expect(changes).toEqual([]);
        expect(notes).toHaveLength(1);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should still attach the discovered misses when truncation has no diagnose channel", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [
              { name: "A", dir: true },
              { name: "B", dir: true },
            ],
            "/tmp/dir/B": [{ name: "inner", dir: true }],
            "/tmp/dir/B/inner": [{ name: "c.html", dir: false }],
            "/tmp/dir/A": [
              { name: "p.html", dir: false },
              { name: "q.html", dir: false },
            ],
          }),
          reconcileMaxEntries: 5,
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // A's listing truncates on q.html — the truncation emit is optional and its
        // absence must not take the already-discovered attaches with it.
        expect(added).toEqual(["/tmp/dir/B", "/tmp/dir/A"]);
        expect(changes).toEqual([
          join("/tmp/dir", "B", "inner", "c.html"),
          join("/tmp/dir", "A", "p.html"),
        ]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should report the full path when it is exactly 160 chars", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const notes: string[] = [];
      const name = "d".repeat(160);
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [{ name, dir: true }],
            [join("/tmp/dir", name)]: [
              { name: "a.html", dir: false },
              { name: "b.html", dir: false },
            ],
          }),
          reconcileMaxEntries: 2,
          diagnose: (message) => {
            notes.push(message);
          },
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(added).toEqual([join("/tmp/dir", name)]);
        expect(notes).toHaveLength(1);
        // Boundary: only > 160 slices — at exactly 160 the name lands whole.
        expect(notes[0]).toContain(name);
        expect(notes[0]).not.toContain("...");
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should keep the store scope open inside a missed .hreader while pruning its noise", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [
              { name: ".hreader", dir: true },
              { name: "plain", dir: true },
            ],
            "/tmp/dir/.hreader": [
              { name: "meta.json", dir: false },
              { name: "annotations", dir: true },
              { name: "history", dir: true },
              { name: "scratch.txt", dir: false },
            ],
            "/tmp/dir/.hreader/annotations": [{ name: "side.json", dir: false }],
            "/tmp/dir/.hreader/history": [{ name: "h.html", dir: false }],
            "/tmp/dir/plain": [{ name: "ok.html", dir: false }],
          }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // .hreader attaches as the descendable store root; annotations rides it.
        // history and scratch.txt are out of scope — never attached, never emitted.
        expect(added).toEqual(["/tmp/dir/plain", "/tmp/dir/.hreader"]);
        expect(changes).toEqual([
          join("/tmp/dir", "plain", "ok.html"),
          join("/tmp/dir", ".hreader", "meta.json"),
          join("/tmp/dir", ".hreader", "annotations", "side.json"),
        ]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should not treat a directory named meta.json as the store table for its children", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [{ name: ".hreader", dir: true }],
            "/tmp/dir/.hreader": [{ name: "meta.json", dir: true }],
            "/tmp/dir/.hreader/meta.json": [{ name: "x.html", dir: false }],
          }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // The len-2 gate keeps the table scope to the direct child: a directory
        // called meta.json descends, but its contents are internal noise.
        expect(added).toEqual(["/tmp/dir/.hreader"]);
        expect(changes).toEqual([]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should prune an internal dir nested inside a normal dir", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [{ name: "good", dir: true }],
            "/tmp/dir/good": [
              { name: ".GIT", dir: true },
              { name: "ok.html", dir: false },
            ],
            "/tmp/dir/good/.GIT": [{ name: "evil.html", dir: false }],
          }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // .GIT is pruned as an internal segment anywhere in the path — its
        // contents must never be emitted even though its parent is a miss.
        expect(added).toEqual(["/tmp/dir/good"]);
        expect(changes).toEqual([join("/tmp/dir", "good", "ok.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should do nothing when a parked ready fires after close", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      let calls = 0;
      const base = entriesOf({ "/tmp/dir": [{ name: "sub", dir: true }] });
      const listDir = (
        dir: string,
      ): Promise<readonly { name: string; isDirectory: () => boolean }[]> => {
        calls += 1;
        return base(dir);
      };
      const changes: string[] = [];
      const watcher = createWatcher({ onFileChange: (path) => changes.push(path), listDir }, watch);
      watcher.add("/tmp/dir", undefined);
      watcher.close();
      fire();
      await drain();
      vi.advanceTimersByTime(DEBOUNCE_MS * 2);
      // The ready handler short-circuits on a dead mount; the walk never starts.
      expect(calls).toBe(0);
      expect(added).toEqual([]);
      expect(changes).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should cancel a pending debounced emit on close", () => {
    vi.useFakeTimers();
    try {
      const { watch, fires } = fakeSource();
      const changes: string[] = [];
      const watcher = createWatcher({ onFileChange: (path) => changes.push(path) }, watch);
      watcher.add("/tmp/dir", undefined);
      fires[0]?.("change", "a.html");
      watcher.close();
      vi.advanceTimersByTime(DEBOUNCE_MS * 2);
      // The debounce timer parked by the event must die with the watcher.
      expect(changes).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should leave a file-level mount to its heartbeat even when the handle offers reconcile", async () => {
    const { watch, readyCount, fire } = readySource();
    const changes: string[] = [];
    let calls = 0;
    const listDir = entriesOf({ "/tmp/dir": [{ name: "sub", dir: true }] });
    const watcher = createWatcher(
      {
        onFileChange: (path) => changes.push(path),
        listDir: (dir) => {
          calls += 1;
          return listDir(dir);
        },
      },
      watch,
    );
    try {
      watcher.add("/tmp/dir", "doc.html");
      // Only the heartbeat parks a ready handler on a file mount — a stray
      // reconcile registration would walk the mount for a file-level watch.
      expect(readyCount()).toBe(1);
      fire();
      await drain();
      expect(calls).toBe(0);
    } finally {
      watcher.close();
    }
  });

  it("should leave a mount alone when nothing can list its directories", () => {
    const { watch, readyCount } = readySource();
    const watcher = createWatcher({ onFileChange: () => undefined }, watch);
    try {
      watcher.add("/tmp/dir", undefined);
      // No listDir and no fs port: a reconcile that cannot list must not
      // register at all — firing ready would only produce a swallowed throw.
      expect(readyCount()).toBe(0);
    } finally {
      watcher.close();
    }
  });

  it("should leave a mount alone when the source never reports ready", () => {
    let calls = 0;
    const watch: WatchFn = () => ({
      close: () => undefined,
      reconcile: {
        watchedDirs: () => ["/tmp/dir"],
        add: () => undefined,
      },
    });
    const watcher = createWatcher(
      {
        onFileChange: () => undefined,
        listDir: (dir) => {
          calls += 1;
          return entriesOf({})(dir);
        },
      },
      watch,
    );
    try {
      // A ready-less handle must not throw when the reconcile gate checks for it.
      expect(() => {
        watcher.add("/tmp/dir", undefined);
      }).not.toThrow();
      expect(calls).toBe(0);
    } finally {
      watcher.close();
    }
  });

  it("should descend a tmp-looking directory while still dropping tmp-named leaves", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [
              { name: "backup~", dir: true },
              { name: "z.tmp", dir: false },
            ],
            "/tmp/dir/backup~": [{ name: "keep.html", dir: false }],
          }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // `backup~` is a directory — the leaf tmp rule does not apply to it.
        expect(added).toEqual(["/tmp/dir/backup~"]);
        expect(changes).toEqual([join("/tmp/dir", "backup~", "keep.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should not replay tmp-named leaves inside a missed directory", async () => {
    vi.useFakeTimers();
    try {
      const { watch, added, fire } = readySource();
      const changes: string[] = [];
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          listDir: entriesOf({
            "/tmp/dir": [{ name: "sub", dir: true }],
            "/tmp/dir/sub": [
              { name: "keep.html", dir: false },
              { name: ".hr-tmp.1.abc.keep.html", dir: false },
              { name: "doc.html.1234567", dir: false },
              { name: "draft.html~", dir: false },
            ],
          }),
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        fire();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        // The emit path runs the leaf rule through ignoredPath: tmp residue inside
        // a missed dir must not be announced — chokidar itself would never deliver it.
        expect(added).toEqual(["/tmp/dir/sub"]);
        expect(changes).toEqual([join("/tmp/dir", "sub", "keep.html")]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should leave a mount alone when the source cannot report its watched dirs", async () => {
    vi.useFakeTimers();
    try {
      let readyFn: (() => void) | undefined;
      const watch: WatchFn = () => {
        const handle = {
          close: () => undefined,
          ready: (handler: () => void) => {
            readyFn = handler;
          },
        };
        return handle;
      };
      const changes: string[] = [];
      const watcher = createWatcher(
        { onFileChange: (path) => changes.push(path), listDir: entriesOf({}) },
        watch,
      );
      try {
        watcher.add("/tmp/dir", undefined);
        // A dir mount with no `reconcile` capability must not even park a ready
        // handler — a stray registration would run the walk against nothing.
        expect(readyFn).toBeUndefined();
        await drain();
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(changes).toEqual([]);
      } finally {
        watcher.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  describe("freshly loaded module", () => {
    // The module-level constants and helpers bind at import time: re-loading the
    // module inside the test is what runs those statements under this test's own
    // observation — and it proves the file's own wiring end to end.
    const loadWatcher = () => {
      vi.resetModules();
      return import("../../src/server/watcher");
    };

    it("should deliver every file event kind while dropping directory events", async () => {
      const { createWatcher, DEBOUNCE_MS: debounce } = await loadWatcher();
      vi.useFakeTimers();
      try {
        const fires: OnEvent[] = [];
        const watch: WatchFn = (_dir, onEvent) => {
          fires.push(onEvent);
          return { close: () => undefined };
        };
        const changes: string[] = [];
        const watcher = createWatcher({ onFileChange: (path) => changes.push(path) }, watch);
        try {
          watcher.add("/tmp/dir", undefined);
          // Distinct names per kind: the debounce would merge same-name events.
          fires[0]?.("add", "a.html");
          fires[0]?.("change", "b.html");
          fires[0]?.("unlink", "c.html");
          fires[0]?.("rename", "d.html");
          fires[0]?.("addDir", "sub");
          vi.advanceTimersByTime(debounce * 2);
          expect(changes).toEqual(
            ["a.html", "b.html", "c.html", "d.html"].map((name) => join("/tmp/dir", name)),
          );
        } finally {
          watcher.close();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("should reject internal path segments", async () => {
      const { isLibraryPath: isLibraryPathFresh } = await loadWatcher();
      const root = join("tmp", "ws");
      expect(isLibraryPathFresh(root, join(root, ".hreader", "history", "x.html"))).toBe(false);
      expect(isLibraryPathFresh(root, join(root, ".git", "index"))).toBe(false);
      expect(isLibraryPathFresh(root, join(root, "node_modules", "pkg", "index.js"))).toBe(false);
      expect(isLibraryPathFresh(root, join(root, "sub", "a.html"))).toBe(true);
    });

    it("should keep the store scope open inside a missed .hreader while pruning its noise", async () => {
      const { createWatcher, DEBOUNCE_MS: debounce } = await loadWatcher();
      vi.useFakeTimers();
      try {
        const { watch, added, fire } = readySource();
        const changes: string[] = [];
        const watcher = createWatcher(
          {
            onFileChange: (path) => changes.push(path),
            listDir: entriesOf({
              "/tmp/dir": [
                { name: ".hreader", dir: true },
                { name: "plain", dir: true },
              ],
              "/tmp/dir/.hreader": [
                { name: "meta.json", dir: false },
                { name: "annotations", dir: true },
                { name: "history", dir: true },
                { name: "scratch.txt", dir: false },
              ],
              "/tmp/dir/.hreader/annotations": [{ name: "side.json", dir: false }],
              "/tmp/dir/.hreader/history": [{ name: "h.html", dir: false }],
              "/tmp/dir/plain": [{ name: "ok.html", dir: false }],
            }),
          },
          watch,
        );
        try {
          watcher.add("/tmp/dir", undefined);
          fire();
          await drain();
          vi.advanceTimersByTime(debounce * 2);
          // The descendable scope is exactly `.hreader` itself, its meta table,
          // and the sidecar dir — history and unrelated files stay noise.
          expect(added).toEqual(["/tmp/dir/plain", "/tmp/dir/.hreader"]);
          expect(changes).toEqual([
            join("/tmp/dir", "plain", "ok.html"),
            join("/tmp/dir", ".hreader", "meta.json"),
            join("/tmp/dir", ".hreader", "annotations", "side.json"),
          ]);
        } finally {
          watcher.close();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("should walk and stamp entries through the fs port", async () => {
      const { createWatcher, DEBOUNCE_MS: debounce } = await loadWatcher();
      vi.useFakeTimers();
      try {
        const { watch, added, fire } = readySource();
        const fs = fakeFs({
          "/tmp/dir/.keep": "",
          "/tmp/dir/sub/x.html": "x",
        });
        // Pre-existing leaves: stamps must precede the mount start or the
        // file-level verdict could re-announce them.
        fs.state.mtimes.set("/tmp/dir/.keep", 0);
        fs.state.mtimes.set("/tmp/dir/sub/x.html", 0);
        const changes: string[] = [];
        const watcher = createWatcher(
          { onFileChange: (path) => changes.push(path), fs: fs.port },
          watch,
        );
        try {
          watcher.add("/tmp/dir", undefined);
          fire();
          await drain();
          vi.advanceTimersByTime(debounce * 2);
          // Directory-ness comes from the port's lstat: sub must descend, attach,
          // and replay its leaf — it must not degrade to a top-level file entry.
          expect(added).toEqual(["/tmp/dir/sub"]);
          expect(changes).toEqual([join("/tmp/dir", "sub", "x.html")]);
        } finally {
          watcher.close();
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
