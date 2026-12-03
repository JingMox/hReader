// This layer: recursive directory watching against the real filesystem — subdirectory
// add/change/unlink/rename, deep nesting, unicode directory names, ignored internals,
// and symlink boundaries. Real chokidar (an injected source cannot exercise traversal);
// waits poll SSE frames — bounded retries, never blind sleeps.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { chokidarWatch, type WatchFn } from "../../src/server/watcher";
import {
  actUntilLibraryFrame,
  cookieOf,
  DOC,
  defaultSeed,
  httpCall,
  openSse,
  withServer,
} from "./harness";
import { withPost } from "./wire";

const settle = async (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Post-ready sweep cadence for this file's tests. fs.watch can drop the parent-dir
 * event for a post-ready mkdir under load; the product's 30 s safety-net default
 * can't land inside the frame budget, so dir-creating tests inject a short cadence —
 * the dropped addDir then heals through the real sweep pass, not by waiting.
 */
const SWEEP_MS = 50;

/**
 * Wraps the real chokidar source so a test can wait for the observable "initial
 * scan finished" edge instead of racing `ready` into LIBRARY_WAIT_MS. `readyOf`
 * resolves when the recursive mount's own ready fires — the product's reconcile
 * registration stacks as a second once-listener on the same event.
 */
const watching = (): {
  readonly watch: WatchFn;
  readonly readyOf: (dir: string) => Promise<void>;
} => {
  const readied = new Map<string, Promise<void>>();
  const watch: WatchFn = (dir, onEvent, options) => {
    const handle = chokidarWatch(dir, onEvent, options);
    if (options.recursive) {
      readied.set(
        dir,
        new Promise<void>((resolve) => {
          handle.ready?.(() => {
            resolve();
          });
        }),
      );
    }
    return handle;
  };
  return {
    watch,
    readyOf: async (dir) => {
      const ready = readied.get(dir);
      if (ready === undefined) throw new Error(`no recursive mount recorded for ${dir}`);
      await ready;
    },
  };
};

const subSeed = (workspace: string): void => {
  defaultSeed(workspace);
  mkdirSync(join(workspace, "sub"));
  writeFileSync(join(workspace, "sub", "inner.html"), DOC, "utf8");
};

describe("watcher · subdirectory writes broadcast library.changed", () => {
  it("should broadcast library.changed carrying the relative path when a file is created in a subdirectory", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      const frame = await actUntilLibraryFrame(sse, "sub/new.html", () => {
        writeFileSync(join(ctx.workspace, "sub", "new.html"), DOC, "utf8");
      });
      sse.close();

      expect(frame.data).toContain('"path":"sub/new.html"');
    }, subSeed);
  });

  it("should broadcast library.changed when a subdirectory file is modified", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      const frame = await actUntilLibraryFrame(sse, "sub/inner.html", () => {
        writeFileSync(
          join(ctx.workspace, "sub", "inner.html"),
          `${DOC}\r\n<!-- modified -->`,
          "utf8",
        );
      });
      sse.close();

      expect(frame.data).toContain('"path":"sub/inner.html"');
    }, subSeed);
  });

  it("should broadcast library.changed when a subdirectory file is deleted", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      const file = join(ctx.workspace, "sub", "inner.html");
      const frame = await actUntilLibraryFrame(sse, "sub/inner.html", () => {
        // Recreate before removing so a retry still produces a real unlink.
        writeFileSync(file, DOC, "utf8");
        unlinkSync(file);
      });
      sse.close();

      expect(frame.data).toContain('"path":"sub/inner.html"');
    }, subSeed);
  });

  it("should broadcast library.changed for both sides of a rename inside a subdirectory", async () => {
    await withServer(
      async (ctx) => {
        const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
        await sse.waitFor(1);
        const from = join(ctx.workspace, "sub", "old.html");
        const to = join(ctx.workspace, "sub", "new.html");
        const rename = (): void => {
          if (!existsSync(from)) writeFileSync(from, DOC, "utf8");
          renameSync(from, to);
        };
        // Both halves are waited on by event: the unlink side (old name) is the
        // one a lossy watcher drops, so it is waited on first rather than slept on.
        // The raw stream can report the old name only inside a joined path
        // (file-mount rename reports `<old>/<new>`), so the assertions stay on
        // substring presence — matching the historical check.
        const oldSide = await actUntilLibraryFrame(sse, "sub/old.html", rename);
        const newSide = await actUntilLibraryFrame(sse, "sub/new.html", rename);
        sse.close();

        expect(oldSide.data).toContain("sub/old.html");
        expect(newSide.data).toContain("sub/new.html");
      },
      (workspace) => {
        subSeed(workspace);
        writeFileSync(join(workspace, "sub", "old.html"), DOC, "utf8");
      },
    );
  });

  it("should broadcast library.changed for a file four levels deep", async () => {
    await withServer(
      async (ctx) => {
        const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
        await sse.waitFor(1);
        const frame = await actUntilLibraryFrame(sse, "a/b/c/d/deep.html", () => {
          writeFileSync(join(ctx.workspace, "a", "b", "c", "d", "deep.html"), DOC, "utf8");
        });
        sse.close();

        expect(frame.data).toContain('"path":"a/b/c/d/deep.html"');
      },
      (workspace) => {
        defaultSeed(workspace);
        mkdirSync(join(workspace, "a", "b", "c", "d"), { recursive: true });
      },
    );
  });

  it("should broadcast library.changed when a new folder is created in a subdirectory and a file written into it", async () => {
    const source = watching();
    await withServer(
      async (ctx) => {
        const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
        await sse.waitFor(1);
        // The folder is created after the mount's own ready, so its addDir is a
        // plain observable event — no dependence on how long the initial scan took.
        await source.readyOf(ctx.workspace);
        const fresh = join(ctx.workspace, "sub", "fresh");
        const frame = await actUntilLibraryFrame(sse, "sub/fresh/x.html", () => {
          mkdirSync(fresh, { recursive: true });
          writeFileSync(join(fresh, "x.html"), DOC, "utf8");
        });
        sse.close();

        expect(frame.data).toContain('"path":"sub/fresh/x.html"');
      },
      subSeed,
      { watch: source.watch, watchSweepMs: SWEEP_MS },
    );
  });

  it("should broadcast library.changed for files under directories containing CJK, emoji, and spaces", async () => {
    const source = watching();
    await withServer(
      async (ctx) => {
        const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
        await sse.waitFor(1);
        await source.readyOf(ctx.workspace);
        const names = ["笔记 目录", "emoji 🗂", "with space"];
        for (const name of names) {
          const dir = join(ctx.workspace, name);
          const frame = await actUntilLibraryFrame(sse, `${name}/x.html`, () => {
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, "x.html"), DOC, "utf8");
          });
          expect(frame.data).toContain(`"path":"${name}/x.html"`);
        }
        sse.close();
      },
      undefined,
      { watch: source.watch, watchSweepMs: SWEEP_MS },
    );
  });

  it("should publish doc.changed — not library.changed — when the opened subdirectory doc is edited externally", async () => {
    await withServer(async (ctx) => {
      const opened = await httpCall(ctx.port, {
        path: "/api/doc/sub%2Finner.html/model",
        headers: { cookie: cookieOf(ctx.token) },
      });
      expect(opened.status).toBe(200);
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      writeFileSync(
        join(ctx.workspace, "sub", "inner.html"),
        `${DOC}\r\n<!-- external -->`,
        "utf8",
      );
      const frame = await sse.waitForEvent("doc.changed");
      sse.close();

      expect(frame.data).toContain('"docId":"sub/inner.html"');
      expect(
        sse.frames.some(
          (item) => item.event === "library.changed" && item.data.includes("inner.html"),
        ),
      ).toBe(false);
    }, subSeed);
  });
});

describe("watcher · internals and temp names stay silent", () => {
  const noiseSeed = (workspace: string): void => {
    defaultSeed(workspace);
    mkdirSync(join(workspace, ".hreader", "history"), { recursive: true });
    mkdirSync(join(workspace, ".git", "objects"), { recursive: true });
    mkdirSync(join(workspace, "node_modules", "pkg"), { recursive: true });
  };

  it("should stay silent for writes inside .hreader, .git, and node_modules", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      writeFileSync(join(ctx.workspace, ".hreader", "history", "x.html"), DOC, "utf8");
      writeFileSync(join(ctx.workspace, ".git", "objects", "obj.html"), DOC, "utf8");
      writeFileSync(join(ctx.workspace, "node_modules", "pkg", "deep.html"), DOC, "utf8");
      const marker = await actUntilLibraryFrame(sse, "marker.html", () => {
        writeFileSync(join(ctx.workspace, "marker.html"), `${DOC}m`, "utf8");
      });
      expect(marker.data).toContain('"path":"marker.html"');
      // The marker lands after the noise writes on the same mount: fs events keep
      // write order through the debounce, so anything the internal-dir filter let
      // through would already have published ahead of this frame.
      sse.close();

      const leaked = sse.frames.filter(
        (frame) =>
          frame.data.includes(".hreader") ||
          frame.data.includes(".git") ||
          frame.data.includes("node_modules"),
      );
      expect(leaked).toEqual([]);
    }, noiseSeed);
  });

  it("should stay silent for case-variant internal directories (.GIT, Node_Modules)", async () => {
    await withServer(
      async (ctx) => {
        const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
        await sse.waitFor(1);
        writeFileSync(join(ctx.workspace, ".GIT", "objects", "obj.html"), DOC, "utf8");
        writeFileSync(join(ctx.workspace, "Node_Modules", "pkg", "deep.html"), DOC, "utf8");
        const marker = await actUntilLibraryFrame(sse, "marker.html", () => {
          writeFileSync(join(ctx.workspace, "marker.html"), `${DOC}m`, "utf8");
        });
        expect(marker.data).toContain('"path":"marker.html"');
        await settle(500);
        sse.close();

        const leaked = sse.frames.filter(
          (frame) =>
            frame.event === "library.changed" &&
            (frame.data.includes(".GIT") || frame.data.includes("Node_Modules")),
        );
        expect(leaked).toEqual([]);
      },
      (workspace) => {
        defaultSeed(workspace);
        // Case variants of the internal segment names: on a case-insensitive
        // filesystem these spell the same dirs as `.git`/`node_modules`; on a
        // case-sensitive one they are still the same kind of noise. Either way
        // the internal-segment rule must match lower-cased.
        mkdirSync(join(workspace, ".GIT", "objects"), { recursive: true });
        mkdirSync(join(workspace, "Node_Modules", "pkg"), { recursive: true });
      },
    );
  });

  it("should not broadcast library.changed for hReader's own .hreader churn during a patch", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      const patch = await httpCall(ctx.port, {
        method: "POST",
        path: "/api/patch",
        headers: withPost(ctx.token),
        body: JSON.stringify({
          docId: "doc.html",
          action: "append",
          targetId: "hr-d",
          fragment: "<b>x</b>",
        }),
      });
      expect(patch.status).toBe(200);
      await sse.waitForEvent("doc.changed");
      // The sentinel is written after the patch's .hreader churn: its own frame
      // proves every earlier workspace event already published or was filtered.
      const sentinel = await actUntilLibraryFrame(sse, "sentinel.html", () => {
        writeFileSync(join(ctx.workspace, "sentinel.html"), `${DOC}s`, "utf8");
      });
      expect(sentinel.data).toContain('"path":"sentinel.html"');
      sse.close();

      const leaked = sse.frames.filter(
        (frame) => frame.event === "library.changed" && frame.data.includes(".hreader"),
      );
      expect(leaked).toEqual([]);
    });
  });

  it("should stay silent for atomic temp names inside subdirectories but still report their real neighbors", async () => {
    const source = watching();
    await withServer(
      async (ctx) => {
        const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
        await sse.waitFor(1);
        await source.readyOf(ctx.workspace);
        writeFileSync(join(ctx.workspace, "sub", "doc.html.7654321"), DOC, "utf8");
        writeFileSync(join(ctx.workspace, "sub", ".hr-tmp.7.abcdef.doc.html"), DOC, "utf8");
        // A temp-shaped *directory* name does not make its contents noise: the residue
        // rule only applies to leaf file names, like atomic.ts's own convention.
        const drafts = join(ctx.workspace, "sub", "drafts.202410");
        const control = await actUntilLibraryFrame(sse, "sub/drafts.202410/f.html", () => {
          mkdirSync(drafts, { recursive: true });
          writeFileSync(join(drafts, "f.html"), DOC, "utf8");
        });
        expect(control.data).toContain('"path":"sub/drafts.202410/f.html"');
        // The sentinel shares the temp files' directory and is written last: fs
        // events for one watched directory keep write order, so a temp name that
        // slipped the residue filter would have published before this frame —
        // asserting here needs no grace window.
        const sentinel = await actUntilLibraryFrame(sse, "sub/sentinel.html", () => {
          writeFileSync(join(ctx.workspace, "sub", "sentinel.html"), DOC, "utf8");
        });
        expect(sentinel.data).toContain('"path":"sub/sentinel.html"');
        sse.close();

        const leaked = sse.frames.filter(
          (frame) => frame.data.includes(".hr-tmp") || frame.data.includes("doc.html.7654321"),
        );
        expect(leaked).toEqual([]);
      },
      subSeed,
      { watch: source.watch, watchSweepMs: SWEEP_MS },
    );
  });
});

describe("watcher · symlink boundaries", () => {
  it("should not broadcast library.changed for writes inside a symlink pointing outside the workspace", async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "hr-outside-")));
    try {
      await withServer(async (ctx) => {
        symlinkSync(outside, join(ctx.workspace, "out-link"));
        const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
        await sse.waitFor(1);
        writeFileSync(join(outside, "secret.html"), DOC, "utf8");
        const marker = await actUntilLibraryFrame(sse, "marker.html", () => {
          writeFileSync(join(ctx.workspace, "marker.html"), `${DOC}m`, "utf8");
        });
        expect(marker.data).toContain('"path":"marker.html"');
        // The outside write precedes the marker; the mount never reports a frame
        // for it — the marker proves the watch stream is live and caught up.
        sse.close();

        const leaked = sse.frames.filter(
          (frame) => frame.data.includes("secret") || frame.data.includes("out-link/"),
        );
        expect(leaked).toEqual([]);
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("should keep serving and watching normally when the workspace contains a symlink cycle", async () => {
    await withServer(
      async (ctx) => {
        const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
        await sse.waitFor(1);
        const frame = await actUntilLibraryFrame(sse, "marker.html", () => {
          writeFileSync(join(ctx.workspace, "marker.html"), `${DOC}m`, "utf8");
        });
        const health = await httpCall(ctx.port, { path: "/healthz" });
        sse.close();

        expect(frame.data).toContain('"path":"marker.html"');
        expect(health.status).toBe(200);
        expect(
          sse.frames.some((item) => item.data.includes("loop-a/") || item.data.includes("loop-b/")),
        ).toBe(false);
      },
      (workspace) => {
        defaultSeed(workspace);
        // a → b and b → a: traversal must give up on the pair instead of looping.
        symlinkSync(join(workspace, "loop-b"), join(workspace, "loop-a"));
        symlinkSync(join(workspace, "loop-a"), join(workspace, "loop-b"));
      },
    );
  });
});
