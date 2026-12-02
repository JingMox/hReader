// This layer covers `watcher.ts`'s event normalization and edges — directory
// event filtering, duplicate-add dedup, unwatchable directories, and empty
// event names from injected sources.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { chokidarWatch, createWatcher, DEBOUNCE_MS, RECONCILE_MS } from "../../src/server/watcher";

type OnEvent = (event: string, name: string | undefined) => void;

/** Injected event source: attach's callbacks collect into fires and cases dispatch by hand; debounce runs on vi's fake clock, independent of timing. */
const fakeSource = (): {
  readonly fires: OnEvent[];
  readonly watch: Parameters<typeof createWatcher>[1];
} => {
  const fires: OnEvent[] = [];
  return {
    fires,
    watch: (_dir, onEvent) => {
      fires.push(onEvent);
      return { close: () => undefined };
    },
  };
};

const withFakeTimers = (run: () => void): void => {
  vi.useFakeTimers();
  try {
    run();
  } finally {
    vi.useRealTimers();
  }
};

afterEach(() => {
  vi.useRealTimers();
});

describe("createWatcher · directory events and duplicate subscriptions", () => {
  it("should ignore directory events and only report file changes", () => {
    withFakeTimers(() => {
      const { fires, watch } = fakeSource();
      const changes: string[] = [];
      const watcher = createWatcher({ onFileChange: (path) => changes.push(path) }, watch);
      try {
        watcher.add("/tmp/dir", undefined);
        // chokidar reports addDir for new subdirs: directory events do not count as
        // "a file changed".
        fires[0]?.("addDir", "sub.d");
        vi.advanceTimersByTime(DEBOUNCE_MS * 4);
        expect(changes).toEqual([]);

        fires[0]?.("change", "a.html");
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(changes).toEqual([join("/tmp/dir", "a.html")]);
      } finally {
        watcher.close();
      }
    });
  });

  it("should dedupe repeated add() calls for the same dir+file", () => {
    withFakeTimers(() => {
      // "one handle per dir+file + each event reported once" — timing-independent
      // and stable under coverage load.
      const changes: string[] = [];
      const { fires, watch } = fakeSource();
      const watcher = createWatcher({ onFileChange: (path) => changes.push(path) }, watch);
      try {
        watcher.add("/tmp", "a.html");
        watcher.add("/tmp", "a.html");
        expect(fires).toHaveLength(1);
        fires[0]?.("rename", "a.html");
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);

        expect(changes).toEqual([join("/tmp", "a.html")]);
      } finally {
        watcher.close();
      }
    });
  });

  it("should keep file mounts on the same directory distinct by name", () => {
    const { fires, watch } = fakeSource();
    const watcher = createWatcher({ onFileChange: () => undefined }, watch);
    try {
      watcher.add("/tmp/dir", "a.html");
      watcher.add("/tmp/dir", "b.html");
      // Each (dir, file) pair owns a mount: collapsing distinct names into one
      // key would silently drop the second file's watch.
      expect(fires).toHaveLength(2);
    } finally {
      watcher.close();
    }
  });

  it("should treat a file named like the whole-dir sentinel as covered by the dir mount", () => {
    const { fires, watch } = fakeSource();
    const watcher = createWatcher({ onFileChange: () => undefined }, watch);
    try {
      watcher.add("/tmp/dir", undefined);
      // "*" is the whole-dir mount's dedupe key: a file literally named "*" is
      // already covered by the recursive mount, so no second handle is born.
      watcher.add("/tmp/dir", "*");
      expect(fires).toHaveLength(1);
    } finally {
      watcher.close();
    }
  });
});

describe("createWatcher · mount blind-window reconcile", () => {
  /** An event-source handle that reports `ready`: the abstraction of chokidar's 'ready', provided by the injected source under the same contract. */
  interface ReadyHandle {
    readonly close: () => void;
    readonly ready: (handler: () => void) => void;
  }

  /** Replicate chokidar's mount blind window, "events before ready are unseen": no event is dispatched before ready. */
  const readySource = (): {
    readonly readies: (() => void)[];
    readonly fires: OnEvent[];
    readonly watch: Parameters<typeof createWatcher>[1];
  } => {
    const readies: (() => void)[] = [];
    const fires: OnEvent[] = [];
    return {
      readies,
      fires,
      watch: (_dir, onEvent): ReadyHandle => {
        fires.push(onEvent);
        return {
          close: () => undefined,
          ready: (handler) => {
            readies.push(handler);
          },
        };
      },
    };
  };

  it("should probe the watched file on a heartbeat until a real event arrives", () => {
    withFakeTimers(() => {
      const seen: { readonly path: string; readonly probe: boolean | undefined }[] = [];
      const { fires, watch } = readySource();
      const watcher = createWatcher(
        {
          onFileChange: (path, probe) => {
            seen.push({ path, probe });
          },
        },
        watch,
      );
      try {
        watcher.add("/tmp/dir", "a.html");
        // The source cannot see writes inside the blind window: the heartbeat feeds
        // the watched file down for content comparison on each beat (with a
        // probe marker).
        vi.advanceTimersByTime(RECONCILE_MS * 2 + 50);
        expect(seen.length).toBeGreaterThanOrEqual(2);
        expect(
          seen.every((entry) => entry.probe === true && entry.path === join("/tmp/dir", "a.html")),
        ).toBe(true);
        // A real event arriving = the blind window is over: the heartbeat stops and
        // only debounced real deliveries remain.
        fires[0]?.("change", "a.html");
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);
        expect(seen.at(-1)).toEqual({ path: join("/tmp/dir", "a.html"), probe: undefined });
        const count = seen.length;
        vi.advanceTimersByTime(RECONCILE_MS * 4);
        expect(seen).toHaveLength(count);
      } finally {
        watcher.close();
      }
    });
  });

  it("should stop the heartbeat at ready after one final reconcile", () => {
    withFakeTimers(() => {
      const changes: string[] = [];
      const { readies, watch } = readySource();
      const watcher = createWatcher({ onFileChange: (path) => changes.push(path) }, watch);
      try {
        watcher.add("/tmp/dir", "a.html");
        vi.advanceTimersByTime(RECONCILE_MS + 50);
        const beforeReady = changes.length;
        expect(beforeReady).toBeGreaterThanOrEqual(1);
        for (const ready of readies) ready();
        // Once ready settles, one final beat lands, then the heartbeat stops for
        // good: no further beats deliver anything.
        expect(changes).toHaveLength(beforeReady + 1);
        vi.advanceTimersByTime(RECONCILE_MS * 4);
        expect(changes).toHaveLength(beforeReady + 1);
      } finally {
        watcher.close();
      }
    });
  });

  it("should re-read the watched file on source ready, catching writes the attach gap hid", () => {
    const changes: string[] = [];
    const { readies, watch } = readySource();
    const watcher = createWatcher({ onFileChange: (path) => changes.push(path) }, watch);
    try {
      watcher.add("/tmp/dir", "a.html");
      // An external write inside the blind window is invisible to chokidar: no
      // event ever comes, so the ready-time re-read is the only backstop. In
      // the adjacent patch→add scenario (a write on the same path right before
      // the watch attaches), the ready-time reconcile must still deliver
      // onFileChange, and "did it change" is judged downstream by the byte
      // sha.
      for (const ready of readies) ready();
      expect(changes).toEqual([join("/tmp/dir", "a.html")]);
    } finally {
      watcher.close();
    }
  });

  it("should not reconcile a whole-directory watch (no single file to re-read)", () => {
    const changes: string[] = [];
    const { readies, watch } = readySource();
    const watcher = createWatcher({ onFileChange: (path) => changes.push(path) }, watch);
    try {
      watcher.add("/tmp/dir", undefined);
      for (const ready of readies) ready();
      expect(changes).toEqual([]);
    } finally {
      watcher.close();
    }
  });

  it("should not reconcile after close, even if ready lands late", () => {
    const changes: string[] = [];
    const { readies, watch } = readySource();
    const watcher = createWatcher({ onFileChange: (path) => changes.push(path) }, watch);
    watcher.add("/tmp/dir", "a.html");
    watcher.close();
    for (const ready of readies) ready();
    expect(changes).toEqual([]);
  });

  it("should flag the ready-time re-read of a file mount as a probe", () => {
    const seen: { readonly path: string; readonly probe: boolean | undefined }[] = [];
    const { readies, watch } = readySource();
    const watcher = createWatcher(
      {
        onFileChange: (path, probe) => {
          seen.push({ path, probe });
        },
      },
      watch,
    );
    try {
      watcher.add("/tmp/dir", "a.html");
      for (const ready of readies) ready();
      // The ready-time call is a content-compare hint, not a real event: marked
      // probe so downstream only re-reads instead of treating it as a write.
      expect(seen).toEqual([{ path: join("/tmp/dir", "a.html"), probe: true }]);
    } finally {
      watcher.close();
    }
  });

  it("should stop the file heartbeat when the watcher closes", () => {
    withFakeTimers(() => {
      const changes: string[] = [];
      const { watch } = readySource();
      const watcher = createWatcher({ onFileChange: (path) => changes.push(path) }, watch);
      watcher.add("/tmp/dir", "a.html");
      vi.advanceTimersByTime(RECONCILE_MS + 50);
      const beforeClose = changes.length;
      expect(beforeClose).toBeGreaterThanOrEqual(1);
      watcher.close();
      // A heartbeat that outlives close() would keep poking the file forever.
      vi.advanceTimersByTime(RECONCILE_MS * 4);
      expect(changes).toHaveLength(beforeClose);
    });
  });
});

describe("createWatcher · boundary inputs", () => {
  it("should not replay files that existed before the mount as normalized events", async () => {
    // Real chokidar, wrapped at the WatchFn seam: the initial scan must skip
    // pre-existing state — replayed adds would publish library.changed for every
    // seed file at startup. Only the normalized "add" is checked: the raw stream
    // can echo the seed write once as "rename" (fs.watch delivers events queued
    // just before attach), which is unrelated to the scan verdict.
    const dir = mkdtempSync(join(tmpdir(), "hr-watch-initial-"));
    try {
      writeFileSync(join(dir, "seed.html"), "seed", "utf8");
      const changes: string[] = [];
      const emitted: { readonly event: string; readonly name: string | undefined }[] = [];
      let armed: string | undefined;
      const watcher = createWatcher(
        {
          onFileChange: (path) => changes.push(path),
          // The ready-reconcile's first listDir hop marks the mount armed.
          listDir: (current) => {
            armed = current;
            return Promise.resolve([]);
          },
        },
        (mountDir, onEvent, options) =>
          chokidarWatch(
            mountDir,
            (event, name) => {
              emitted.push({ event, name });
              onEvent(event, name);
            },
            options,
          ),
      );
      try {
        watcher.add(dir, undefined);
        await vi.waitFor(() => {
          expect(armed).toBe(dir);
        });
        writeFileSync(join(dir, "marker.html"), "m", "utf8");
        await vi.waitFor(() => {
          expect(emitted.some(({ event }) => event === "add" || event === "change")).toBe(true);
        });
        // Armed past the scan with a real write observed: a replayed seed add
        // could only have surfaced by now.
        expect(emitted.some(({ event, name }) => event === "add" && name === "seed.html")).toBe(
          false,
        );
      } finally {
        watcher.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("should survive an unwatchable directory without crashing", () => {
    // This one keeps real chokidar: an injected source cannot replicate the two
    // failure shapes — "watch() throws on the spot" and "async error".
    const dir = mkdtempSync(join(tmpdir(), "hr-watch-"));
    const changes: string[] = [];
    const watcher = createWatcher({ onFileChange: (path) => changes.push(path) });
    try {
      watcher.add(join(dir, "gone"), undefined);
      watcher.close();

      expect(changes).toEqual([]);
    } finally {
      watcher.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("should swallow add() calls that land after close()", () => {
    const { fires, watch } = fakeSource();
    const watcher = createWatcher({ onFileChange: () => undefined }, watch);
    watcher.add("/tmp/dir", "a.html");
    watcher.close();
    // arm() queues the .hreader mount in seed()'s .then: when close lands first and the seed
    // resolves later, the late add must be swallowed. A handle that never enters the Map is
    // never closed, fs.watch pins the event loop, and serve cannot exit after SIGTERM.
    watcher.add("/tmp/dir", "meta.json");
    expect(fires).toHaveLength(1);
  });

  it("should tolerate an injected source reporting an undefined name", () => {
    withFakeTimers(() => {
      const changes: string[] = [];
      const { fires, watch } = fakeSource();
      const watcher = createWatcher({ onFileChange: (path) => changes.push(path) }, watch);
      try {
        watcher.add("/tmp", undefined);
        fires[0]?.("rename", undefined);
        fires[0]?.("rename", "a.html");
        vi.advanceTimersByTime(DEBOUNCE_MS * 2);

        expect(changes).toEqual([join("/tmp", "a.html")]);
      } finally {
        watcher.close();
      }
    });
  });
});
