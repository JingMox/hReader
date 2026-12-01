// Store-change events over the real wire: writes to `.hreader/meta.json` and
// `.hreader/annotations/<sha1>.json` that come from outside the server (the same
// store write paths `hr meta` and the MCP tools take in their own processes) must
// reach SSE subscribers as `doc.meta`/`doc.annotations` frames — once per real
// content change, never echoed by the server's own HTTP writes, never fired by
// corrupt or hostile store files. Ordering is proven by marker frames, not sleeps.

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { serializeSidecarFile, type SidecarAnnotation } from "../../src/annotations/sidecar-model";
import { serializeDocMetaFile } from "../../src/docmeta";
import { sha1Hex } from "../../src/io/digest";
import { nodePatchDeps } from "../../src/io/node-fs";
import { setDocMeta } from "../../src/ops/doc-meta-ops";
import { cookieOf, defaultSeed, httpCall, openSse, type SseFrame, withServer } from "./harness";
import { withPost } from "./wire";

const STORE_WAIT_MS = 5000;

const settle = async (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

interface SseLike {
  readonly frames: readonly SseFrame[];
}

const storeFrames = (sse: SseLike, type: string, docId: string): readonly SseFrame[] =>
  sse.frames.filter((frame) => frame.event === type && frame.data.includes(`"docId":"${docId}"`));

/**
 * `act` may be re-run inside a bounded window: a write landing inside the watcher's
 * mount blind window is legitimately invisible to the event source, so the action is
 * retried until every needle's frame shows up. Every retry must be a real change —
 * an identical rewrite is a `changed:false` no-op that emits no event at all, so a
 * write absorbed by the seed could never recover. Only the arming probes below use
 * this; they vary their content per attempt.
 */
const actUntilFrames = async (
  sse: SseLike,
  type: string,
  needles: readonly string[],
  act: () => unknown,
): Promise<void> => {
  const deadline = Date.now() + STORE_WAIT_MS;
  for (;;) {
    await act();
    const windowEnd = Math.min(Date.now() + 800, deadline);
    while (Date.now() < windowEnd) {
      const missing = needles.filter(
        (needle) =>
          !sse.frames.some((frame) => frame.event === type && frame.data.includes(needle)),
      );
      if (missing.length === 0) return;
      await settle(20);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `no ${type} frames carrying ${needles.join(",")}; frames=${JSON.stringify(sse.frames)}`,
      );
    }
  }
};

const metaWrite = (workspace: string, file: string, addTags: readonly string[]) =>
  setDocMeta({ workspace, file, patch: { addTags }, by: "user" }, nodePatchDeps);

const tablePath = (workspace: string): string => join(workspace, ".hreader", "meta.json");

const tableOf = (docs: Readonly<Record<string, readonly string[]>>): string =>
  serializeDocMetaFile(new Map(Object.entries(docs).map(([rel, tags]) => [rel, { tags }])));

const ANNOTATION: SidecarAnnotation = {
  id: "an-1",
  nodeId: "hr-b",
  anchor: { exact: "正文一", prefix: "", suffix: "", start: 0 },
  note: "n",
  status: "pending",
  createdAt: "2024-01-01T00:00:00.000Z",
  author: "agent",
  replies: [],
};

const sidecarPathOf = (workspace: string, rel: string): string =>
  join(workspace, ".hreader", "annotations", `${sha1Hex(rel)}.json`);

const sidecarSeed = (workspace: string): void => {
  defaultSeed(workspace);
  mkdirSync(join(workspace, ".hreader", "annotations"), { recursive: true });
};

/** docId-anchored needle for `waitForFrames` — unrelated events never satisfy it. */
const frameFor = (type: string, docId: string): ((frame: SseFrame) => boolean) => {
  const needle = `"docId":"${docId}"`;
  return (frame) => frame.event === type && frame.data.includes(needle);
};

/**
 * The store paths are only trustworthy once they have been seen publishing: a
 * write landing before the `.hreader` mounts attach (or before `seed()` absorbed
 * the table) is silent, and an identical rewrite is a `changed:false` no-op that
 * can never recover. The probe writes a distinct tag per attempt — every retry
 * is a real change — until `probe.html`'s frame proves the meta path is live;
 * afterwards every single-shot write can be awaited directly.
 */
const armMeta = async (sse: ReturnType<typeof openSse>, workspace: string): Promise<void> => {
  writeFileSync(join(workspace, "probe.html"), '<article data-hr-id="hr-a"/>', "utf8");
  let attempt = 0;
  await actUntilFrames(sse, "doc.meta", ['"docId":"probe.html"'], () => {
    attempt += 1;
    return metaWrite(workspace, "probe.html", [`arm-${String(attempt)}`]);
  });
};

/** Same observable-arming probe for the annotations path — a dedicated sidecar doc keeps its frames out of every other docId's counts. */
const armSidecar = async (sse: ReturnType<typeof openSse>, workspace: string): Promise<void> => {
  mkdirSync(join(workspace, ".hreader", "annotations"), { recursive: true });
  const path = sidecarPathOf(workspace, "probe.html");
  let attempt = 0;
  await actUntilFrames(sse, "doc.annotations", ['"docId":"probe.html"'], () => {
    attempt += 1;
    writeFileSync(
      path,
      serializeSidecarFile("probe.html", [{ ...ANNOTATION, note: `arm-${String(attempt)}` }]),
      "utf8",
    );
  });
};

describe("store events · meta.json writes from outside the server", () => {
  it("should deliver exactly one doc.meta frame for an out-of-process meta write", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      await armMeta(sse, ctx.workspace);
      await metaWrite(ctx.workspace, "doc.html", ["live"]);
      await sse.waitForFrames(frameFor("doc.meta", "doc.html"), 1);
      // A write to a different doc is the ordering marker: every earlier publish
      // has landed once its frame is observed — the reconcile chain serializes
      // all meta events, so nothing can still be in flight behind it.
      await metaWrite(ctx.workspace, "other.html", ["mark"]);
      await sse.waitForFrames(frameFor("doc.meta", "other.html"), 1);
      sse.close();

      expect(storeFrames(sse, "doc.meta", "doc.html")).toHaveLength(1);
    });
  });

  it("should deliver no frame for an out-of-process write that changes nothing", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      await armMeta(sse, ctx.workspace);
      await metaWrite(ctx.workspace, "doc.html", ["same"]);
      await sse.waitForFrames(frameFor("doc.meta", "doc.html"), 1);
      const again = await metaWrite(ctx.workspace, "doc.html", ["same"]);
      expect(again.changed).toBe(false);
      await metaWrite(ctx.workspace, "other.html", ["mark"]);
      await sse.waitForFrames(frameFor("doc.meta", "other.html"), 1);
      sse.close();

      expect(storeFrames(sse, "doc.meta", "doc.html")).toHaveLength(1);
    });
  });

  it("should deliver exactly one doc.meta for an HTTP write even after the watcher sees the file", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      await armMeta(sse, ctx.workspace);
      const posted = await httpCall(ctx.port, {
        method: "POST",
        path: "/api/doc/doc.html/meta",
        headers: withPost(ctx.token),
        body: JSON.stringify({ addTags: ["via-http"] }),
      });
      expect(posted.status).toBe(200);
      await sse.waitForFrames(frameFor("doc.meta", "doc.html"), 1);
      // The watcher's echo of the HTTP write must not become a second frame.
      await metaWrite(ctx.workspace, "other.html", ["mark"]);
      await sse.waitForFrames(frameFor("doc.meta", "other.html"), 1);
      sse.close();

      expect(storeFrames(sse, "doc.meta", "doc.html")).toHaveLength(1);
    });
  });

  it("should deliver exactly three doc.meta frames for one rewrite that changes three docs", async () => {
    const seed = (workspace: string): void => {
      defaultSeed(workspace);
      mkdirSync(join(workspace, ".hreader"), { recursive: true });
      writeFileSync(
        join(workspace, ".hreader", "meta.json"),
        tableOf({
          "a.html": ["old"],
          "b.html": ["old"],
          "c.html": ["old"],
          "d.html": ["keep"],
          "e.html": ["keep"],
        }),
        "utf8",
      );
    };
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      await armMeta(sse, ctx.workspace);
      writeFileSync(
        tablePath(ctx.workspace),
        tableOf({
          "a.html": ["new"],
          "b.html": ["new"],
          "c.html": ["new"],
          "d.html": ["keep"],
          "e.html": ["keep"],
        }),
        "utf8",
      );
      await sse.waitForFrames(frameFor("doc.meta", "a.html"), 1);
      await sse.waitForFrames(frameFor("doc.meta", "b.html"), 1);
      await sse.waitForFrames(frameFor("doc.meta", "c.html"), 1);
      // A marker write queues behind the rewrite's reconcile: once its frame
      // lands, no stray frame for a keep-doc can still be in flight.
      await metaWrite(ctx.workspace, "other.html", ["mark"]);
      await sse.waitForFrames(frameFor("doc.meta", "other.html"), 1);
      sse.close();

      // Marker and arming-probe writes add their own frames — count only the seeded docs.
      const metas = sse.frames.filter(
        (frame) =>
          frame.event === "doc.meta" &&
          !frame.data.includes('"docId":"other.html"') &&
          !frame.data.includes('"docId":"probe.html"'),
      );
      expect(metas).toHaveLength(3);
      expect(storeFrames(sse, "doc.meta", "d.html")).toHaveLength(0);
      expect(storeFrames(sse, "doc.meta", "e.html")).toHaveLength(0);
    }, seed);
  });
});

describe("store events · hostile meta tables", () => {
  const hostileSeed = (workspace: string): void => {
    defaultSeed(workspace);
    mkdirSync(join(workspace, ".hreader"), { recursive: true });
    writeFileSync(
      join(workspace, ".hreader", "meta.json"),
      tableOf({ "doc.html": ["keep"], "other.html": ["keep"] }),
      "utf8",
    );
  };

  it("should deliver no frames for corrupt or over-cap tables, then diff against the last good snapshot", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      await armMeta(sse, ctx.workspace);
      const path = tablePath(ctx.workspace);
      writeFileSync(path, "{not json", "utf8");
      // Each recovery marker queues its reconcile behind the bad write's: the
      // frame landing proves the corrupt table's verdict was already taken.
      writeFileSync(
        path,
        tableOf({ "doc.html": ["keep"], "other.html": ["keep"], "m1.html": ["m"] }),
        "utf8",
      );
      await sse.waitForFrames(frameFor("doc.meta", "m1.html"), 1);
      writeFileSync(path, `{"version":1,"docs":{}}${" ".repeat(5 * 1024 * 1024)}`, "utf8");
      writeFileSync(
        path,
        tableOf({
          "doc.html": ["keep"],
          "other.html": ["keep"],
          "m1.html": ["m"],
          "m2.html": ["m"],
        }),
        "utf8",
      );
      await sse.waitForFrames(frameFor("doc.meta", "m2.html"), 1);
      sse.close();

      const metas = sse.frames.filter(
        (frame) => frame.event === "doc.meta" && !frame.data.includes('"docId":"probe.html"'),
      );
      // Only the two markers: the corrupt and over-cap reads published nothing, and the
      // recoveries diffed against the last good snapshot rather than the poisoned one.
      expect(metas).toHaveLength(2);
      expect(storeFrames(sse, "doc.meta", "doc.html")).toHaveLength(0);
      expect(storeFrames(sse, "doc.meta", "other.html")).toHaveLength(0);
    }, hostileSeed);
  });

  it("should deliver no frames and not crash when meta.json is a symlink escaping the workspace", async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "hr-meta-outside-")));
    try {
      writeFileSync(join(outside, "meta.json"), tableOf({ "doc.html": ["evil"] }), "utf8");
      const symlinkSeed = (workspace: string): void => {
        defaultSeed(workspace);
        mkdirSync(join(workspace, ".hreader", "annotations"), { recursive: true });
        writeFileSync(
          join(workspace, ".hreader", "meta.json"),
          tableOf({ "doc.html": ["keep"] }),
          "utf8",
        );
      };
      await withServer(async (ctx) => {
        const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
        await sse.waitFor(1);
        await armMeta(sse, ctx.workspace);
        const path = tablePath(ctx.workspace);
        // Removing the table publishes the disappearance — a real content change.
        // Wait for that frame first so the counts below are clean.
        unlinkSync(path);
        await sse.waitForFrames(frameFor("doc.meta", "doc.html"), 1);
        // The escaping symlink is a watcher event but never a read and never a frame.
        symlinkSync(join(outside, "meta.json"), path);
        // A sidecar write is the ordering marker: it queues after the meta
        // reconcile on the same serialized chain — its frame landing proves the
        // symlink's verdict was already taken.
        await armSidecar(sse, ctx.workspace);
        writeFileSync(
          sidecarPathOf(ctx.workspace, "doc.html"),
          serializeSidecarFile("doc.html", [ANNOTATION]),
          "utf8",
        );
        await sse.waitForFrames(frameFor("doc.annotations", "doc.html"), 1);
        expect(storeFrames(sse, "doc.meta", "doc.html")).toHaveLength(1);
        // Back to a real file: the diff resumes against the surviving snapshot.
        unlinkSync(path);
        writeFileSync(path, tableOf({ "restored.html": ["r"] }), "utf8");
        await sse.waitForFrames(frameFor("doc.meta", "restored.html"), 1);
        sse.close();

        const metas = sse.frames.filter(
          (frame) => frame.event === "doc.meta" && !frame.data.includes('"docId":"probe.html"'),
        );
        expect(metas).toHaveLength(2);
        const health = await httpCall(ctx.port, { path: "/healthz" });
        expect(health.status).toBe(200);
      }, symlinkSeed);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("store events · sidecar annotation files", () => {
  it("should deliver exactly one doc.annotations frame for an out-of-process sidecar write", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      await armSidecar(sse, ctx.workspace);
      writeFileSync(
        sidecarPathOf(ctx.workspace, "doc.html"),
        serializeSidecarFile("doc.html", [ANNOTATION]),
        "utf8",
      );
      await sse.waitForFrames(frameFor("doc.annotations", "doc.html"), 1);
      writeFileSync(
        sidecarPathOf(ctx.workspace, "other.html"),
        serializeSidecarFile("other.html", [ANNOTATION]),
        "utf8",
      );
      await sse.waitForFrames(frameFor("doc.annotations", "other.html"), 1);
      sse.close();

      expect(storeFrames(sse, "doc.annotations", "doc.html")).toHaveLength(1);
    }, sidecarSeed);
  });

  it("should deliver exactly one doc.annotations for an HTTP write even after the watcher sees the file", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      await armSidecar(sse, ctx.workspace);
      const posted = await httpCall(ctx.port, {
        method: "POST",
        path: "/api/doc/doc.html/sidecar",
        headers: withPost(ctx.token),
        body: JSON.stringify({
          anchor: { exact: "正文一", prefix: "", suffix: "", start: 0 },
          selector: "p",
          note: "via-http",
        }),
      });
      expect(posted.status).toBe(201);
      const frame = await sse.waitForFrames(frameFor("doc.annotations", "doc.html"), 1);
      expect(frame[0]?.data).toContain('"docId":"doc.html"');
      writeFileSync(
        sidecarPathOf(ctx.workspace, "other.html"),
        serializeSidecarFile("other.html", [ANNOTATION]),
        "utf8",
      );
      await sse.waitForFrames(frameFor("doc.annotations", "other.html"), 1);
      sse.close();

      expect(storeFrames(sse, "doc.annotations", "doc.html")).toHaveLength(1);
    }, sidecarSeed);
  });
});

describe("store events · other .hreader paths stay silent", () => {
  it("should deliver no events for writes under history, locks, thumbs or index", async () => {
    await withServer(async (ctx) => {
      const sse = openSse(ctx.port, "/api/events", { Cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      await armMeta(sse, ctx.workspace);
      for (const dir of ["history", "locks", "thumbs", "index"]) {
        mkdirSync(join(ctx.workspace, ".hreader", dir), { recursive: true });
        writeFileSync(join(ctx.workspace, ".hreader", dir, "noise.json"), "{}", "utf8");
      }
      // The meta write is the ordering marker: fs events keep write order and the
      // noise paths fail isLibraryPath synchronously, so once this frame lands
      // every earlier noise event has already been decided — leaked or not.
      await metaWrite(ctx.workspace, "doc.html", ["mark"]);
      await sse.waitForFrames(frameFor("doc.meta", "doc.html"), 1);
      sse.close();

      expect(storeFrames(sse, "doc.annotations", "doc.html")).toHaveLength(0);
      const metas = sse.frames.filter(
        (frame) => frame.event === "doc.meta" && !frame.data.includes('"docId":"probe.html"'),
      );
      expect(metas).toHaveLength(1);
      const leaked = sse.frames.filter(
        (frame) =>
          frame.event === "library.changed" &&
          (frame.data.includes("history") ||
            frame.data.includes("locks") ||
            frame.data.includes("thumbs") ||
            frame.data.includes("index")),
      );
      expect(leaked).toEqual([]);
    }, sidecarSeed);
  });
});
