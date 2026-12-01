// Store-change events, unit level: `createStoreWatch` re-reads `.hreader/meta.json` and
// `.hreader/annotations/<sha1>.json` after watcher events, diffs them against in-memory
// fingerprints, and publishes one frame per docId whose content actually moved.
// fake fs covers every hostile branch deterministically (symlinks, escapes, corrupt
// tables, read failures); the event ring records what would have gone on the wire.

import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { serializeSidecarFile, type SidecarAnnotation } from "../../src/annotations/sidecar-model";
import { serializeDocMetaFile, type DocMetaRecord } from "../../src/docmeta";
import { encodeUtf8 } from "../../src/io/bytes";
import { sha1Hex, sha256Hex } from "../../src/io/digest";
import type { ResolvedTarget } from "../../src/io/paths";
import type { FileSystem } from "../../src/io/ports";
import type { Reply } from "../../src/server/contracts";
import { createEventRing, type EventRing } from "../../src/server/event-ring";
import type { Written } from "../../src/server/handlers";
import { createHub } from "../../src/server/hub";
import { createStoreWatch, type StoreWatch } from "../../src/server/store-watch";
import { depsOf, fakeFs, systemError, type FakeFs } from "../io/fake-fs";

const WS = "/ws";
const META_PATH = join(WS, ".hreader", "meta.json");
const ANN_DIR = join(WS, ".hreader", "annotations");
const sidecarPathOf = (rel: string): string => join(ANN_DIR, `${sha1Hex(rel)}.json`);

const tableOf = (docs: Readonly<Record<string, readonly string[]>>): string =>
  serializeDocMetaFile(new Map(Object.entries(docs).map(([rel, tags]) => [rel, { tags }])));

const ANNOTATION: SidecarAnnotation = {
  id: "an-1",
  nodeId: "hr-b",
  anchor: { exact: "正文", prefix: "", suffix: "", start: 0 },
  note: "n",
  status: "pending",
  createdAt: "2024-01-01T00:00:00.000Z",
  author: "user",
  replies: [],
};

const sidecarTextOf = (rel: string, note: string): string =>
  serializeSidecarFile(rel, [{ ...ANNOTATION, note }]);

interface Rig {
  readonly fs: FakeFs;
  readonly ring: EventRing;
  readonly stores: StoreWatch;
}

const setup = (seed: Readonly<Record<string, string>>): Rig => {
  const fs = fakeFs(seed);
  const ring = createEventRing(64);
  const hub = createHub({ ring, heartbeatMs: 60_000 });
  const stores = createStoreWatch({
    deps: depsOf(fs.port, { now: () => new Date("2024-01-01T00:00:00Z") }, () => Promise.resolve()),
    hub,
    root: () => WS,
  });
  return { fs, ring, stores };
};

const docIds = (ring: EventRing, type: string): string[] =>
  ring
    .since(0)
    .events.filter((event) => event.type === type)
    .map((event) => String(event.payload["docId"]));

const targetOf = (relative: string): ResolvedTarget => ({
  realPath: join(WS, relative),
  relative,
  workspace: WS,
  storeDir: join(WS, ".hreader"),
  lockPath: join(WS, ".hreader", "locks", "x.lock"),
});

const written = (extra: Partial<Pick<Written, "meta" | "sidecarRevision">>): Written => ({
  reply: { status: 200, headers: {}, body: "" } satisfies Reply,
  target: targetOf("doc.html"),
  revision: "rev",
  changed: false,
  changedNodes: [],
  ...extra,
});

describe("createStoreWatch · meta table reconcile", () => {
  it("should publish doc.meta once for each changed, appeared or disappeared docId", async () => {
    const { fs, ring, stores } = setup({
      [META_PATH]: tableOf({ "a.html": ["t1"], "b.html": ["t2"] }),
    });
    await stores.seed();
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "a.html": ["t1x"], "c.html": ["t3"] })));
    await stores.onMetaFile();
    expect(docIds(ring, "doc.meta")).toEqual(["a.html", "c.html", "b.html"]);
  });

  it("should seed nothing when the table is unreadable or corrupt at mount time", async () => {
    const { fs, ring, stores } = setup({ "/outside/meta.json": tableOf({ "a.html": ["t1"] }) });
    // Symlinked at seed: readContained refuses before any read → snapshot stays empty.
    fs.state.links.set(META_PATH, "/outside/meta.json");
    await stores.seed();
    // Corrupt at seed: same early-return via file.corrupt.
    fs.state.links.delete(META_PATH);
    fs.state.files.set(META_PATH, encodeUtf8("{broken"));
    await stores.seed();
    // A valid table then diffs against the empty snapshot: docIds publish as appeared.
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "a.html": ["t1"] })));
    await stores.onMetaFile();
    expect(docIds(ring, "doc.meta")).toEqual(["a.html"]);
  });

  it("should stay silent when a rewrite lands the same fingerprints", async () => {
    const { fs, ring, stores } = setup({ [META_PATH]: tableOf({ "a.html": ["t1"] }) });
    await stores.seed();
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "a.html": ["t1"] })));
    await stores.onMetaFile();
    expect(ring.since(0).events).toEqual([]);
  });

  it("should keep the last good snapshot when the table turns corrupt", async () => {
    const { fs, ring, stores } = setup({ [META_PATH]: tableOf({ "a.html": ["t1"] }) });
    await stores.seed();
    fs.state.files.set(META_PATH, encodeUtf8("{broken"));
    await stores.onMetaFile();
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "a.html": ["t1"], "m.html": ["t4"] })));
    await stores.onMetaFile();
    // Diff ran against the last good table: m.html appears, a.html is still "t1".
    expect(docIds(ring, "doc.meta")).toEqual(["m.html"]);
  });

  it("should treat an over-cap table like a corrupt one", async () => {
    const { fs, ring, stores } = setup({ [META_PATH]: tableOf({ "a.html": ["t1"] }) });
    await stores.seed();
    fs.state.files.set(
      META_PATH,
      encodeUtf8(`{"version":1,"docs":{}}${" ".repeat(5 * 1024 * 1024)}`),
    );
    await stores.onMetaFile();
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "a.html": ["t2"] })));
    await stores.onMetaFile();
    expect(docIds(ring, "doc.meta")).toEqual(["a.html"]);
  });

  it("should never read through a symlinked meta.json", async () => {
    const { fs, ring, stores } = setup({
      [META_PATH]: tableOf({ "a.html": ["t1"] }),
      "/outside/meta.json": tableOf({ "a.html": ["evil"] }),
    });
    await stores.seed();
    fs.state.files.delete(META_PATH);
    fs.state.links.set(META_PATH, "/outside/meta.json");
    fs.state.log.length = 0;
    await stores.onMetaFile();
    expect(ring.since(0).events).toEqual([]);
    expect(fs.state.log.some((entry) => entry.startsWith("readFile:"))).toBe(false);
  });

  it("should ignore a table resolving outside the workspace through a linked .hreader dir", async () => {
    const { fs, ring, stores } = setup({
      [META_PATH]: tableOf({ "a.html": ["t1"] }),
      "/outside/meta.json": tableOf({ "a.html": ["evil"] }),
    });
    await stores.seed();
    fs.state.links.set(join(WS, ".hreader"), "/outside");
    await stores.onMetaFile();
    expect(ring.since(0).events).toEqual([]);
  });

  it("should keep the snapshot when the table cannot be stat'd, resolved or read", async () => {
    const { fs, ring, stores } = setup({ [META_PATH]: tableOf({ "a.html": ["t1"] }) });
    await stores.seed();
    fs.fail("lstat", systemError("EIO"), (path) => path === META_PATH);
    await stores.onMetaFile();
    fs.fail("realpath", systemError("EIO"), (path) => path === META_PATH);
    await stores.onMetaFile();
    fs.fail("readFile", systemError("EACCES"), (path) => path === META_PATH);
    await stores.onMetaFile();
    expect(ring.since(0).events).toEqual([]);
    // Every failure kept the snapshot: the next clean read diffs against it.
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "a.html": ["t1"], "b.html": ["t9"] })));
    await stores.onMetaFile();
    expect(docIds(ring, "doc.meta")).toEqual(["b.html"]);
  });

  it("should publish every known docId as disappeared when the table file is removed", async () => {
    const { fs, ring, stores } = setup({
      [META_PATH]: tableOf({ "a.html": ["t1"], "b.html": ["t2"] }),
    });
    await stores.seed();
    fs.state.files.delete(META_PATH);
    await stores.onMetaFile();
    expect(docIds(ring, "doc.meta")).toEqual(["a.html", "b.html"]);
  });

  it("should diff prototype-named and exotic docIds as plain data", async () => {
    const { fs, ring, stores } = setup({ [META_PATH]: tableOf({}) });
    await stores.seed();
    fs.state.files.set(
      META_PATH,
      encodeUtf8(
        tableOf({
          "__proto__.html": ["x"],
          "a#b?c.html": ["x"],
          "constructor.html": ["x"],
          "emoji 🗂.html": ["x"],
        }),
      ),
    );
    await stores.onMetaFile();
    expect(docIds(ring, "doc.meta")).toEqual([
      "__proto__.html",
      "a#b?c.html",
      "constructor.html",
      "emoji 🗂.html",
    ]);
  });

  it("should suppress the HTTP write's own echo through noteWritten", async () => {
    const { fs, ring, stores } = setup({ [META_PATH]: tableOf({}) });
    await stores.seed();
    stores.noteWritten(written({ meta: { tags: ["http"] } satisfies DocMetaRecord }));
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "doc.html": ["http"] })));
    await stores.onMetaFile();
    expect(ring.since(0).events).toEqual([]);
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "doc.html": ["http", "more"] })));
    await stores.onMetaFile();
    expect(docIds(ring, "doc.meta")).toEqual(["doc.html"]);
  });

  it("should keep records noted before the seeding read landed", async () => {
    const { fs, ring, stores } = setup({ [META_PATH]: tableOf({ "doc.html": ["old"] }) });
    stores.noteWritten(written({ meta: { tags: ["new"] } satisfies DocMetaRecord }));
    await stores.seed();
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "doc.html": ["old"] })));
    await stores.onMetaFile();
    // The note is newer than the seeding read: "old" reads as a change against it.
    expect(docIds(ring, "doc.meta")).toEqual(["doc.html"]);
  });

  it("should re-announce an identical record restored through an HTTP write after its removal was announced", async () => {
    const { fs, stores } = setup({ [META_PATH]: tableOf({}) });
    await stores.seed();
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "doc.html": ["x"] })));
    await stores.onMetaFile();
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({})));
    await stores.onMetaFile();
    // The announced state is now "removed": an HTTP write restoring the same
    // fingerprint must publish again, or readers keep the record removed.
    const again = stores.noteWritten(written({ meta: { tags: ["x"] } satisfies DocMetaRecord }));
    expect(again.metaAlreadyAnnounced).toBe(false);
  });

  it("should re-announce a record written back after an intervening announced state", async () => {
    const { fs, stores } = setup({ [META_PATH]: tableOf({}) });
    await stores.seed();
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "doc.html": ["x"] })));
    await stores.onMetaFile();
    stores.noteWritten(written({ meta: { tags: ["y"] } satisfies DocMetaRecord }));
    // The announced fingerprint moved to Y: writing X back is a real change.
    const back = stores.noteWritten(written({ meta: { tags: ["x"] } satisfies DocMetaRecord }));
    expect(back.metaAlreadyAnnounced).toBe(false);
  });
});

describe("createStoreWatch · sidecar reconcile", () => {
  const seed = (rel: string, note = "n"): Record<string, string> => ({
    [sidecarPathOf(rel)]: sidecarTextOf(rel, note),
  });

  it("should publish doc.annotations carrying the docId declared inside the file", async () => {
    const { ring, stores } = setup(seed("doc.html"));
    await stores.onSidecarFile(sidecarPathOf("doc.html"));
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html"]);
  });

  it("should stay silent on identical bytes and publish on changed bytes", async () => {
    const { fs, ring, stores } = setup(seed("doc.html", "one"));
    const path = sidecarPathOf("doc.html");
    await stores.onSidecarFile(path);
    await stores.onSidecarFile(path);
    fs.state.files.set(path, encodeUtf8(sidecarTextOf("doc.html", "two")));
    await stores.onSidecarFile(path);
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html", "doc.html"]);
  });

  it("should publish a learned docId when its file disappears", async () => {
    const { fs, ring, stores } = setup(seed("doc.html"));
    const path = sidecarPathOf("doc.html");
    await stores.onSidecarFile(path);
    fs.state.files.delete(path);
    await stores.onSidecarFile(path);
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html", "doc.html"]);
  });

  it("should stay silent when a never-seen file disappears", async () => {
    const { ring, stores } = setup({});
    await stores.onSidecarFile(sidecarPathOf("doc.html"));
    expect(ring.since(0).events).toEqual([]);
  });

  it("should keep the learned docId when the content stops declaring one", async () => {
    const { fs, ring, stores } = setup(seed("doc.html"));
    const path = sidecarPathOf("doc.html");
    await stores.onSidecarFile(path);
    fs.state.files.set(path, encodeUtf8("{broken"));
    await stores.onSidecarFile(path);
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html", "doc.html"]);
  });

  it("should stay silent for unparseable content the store has never seen", async () => {
    const { fs, ring, stores } = setup({});
    const path = sidecarPathOf("doc.html");
    fs.state.files.set(path, encodeUtf8("{broken"));
    await stores.onSidecarFile(path);
    expect(ring.since(0).events).toEqual([]);
  });

  it("should publish nothing for a file whose declared path does not hash to its name", async () => {
    // The filename is the docId binding: <sha1 of the relative path>.json. A file
    // named for a.html that declares path:"b.html" belongs to another document —
    // parseSidecarFile reads the same mismatch as corruption.
    const { fs, ring, stores } = setup({});
    const path = sidecarPathOf("a.html");
    fs.state.files.set(path, encodeUtf8(sidecarTextOf("b.html", "n")));
    await stores.onSidecarFile(path);
    expect(ring.since(0).events).toEqual([]);
    // Repaired to declare the path its name binds: the changed bytes publish a.html.
    fs.state.files.set(path, encodeUtf8(sidecarTextOf("a.html", "n")));
    await stores.onSidecarFile(path);
    expect(docIds(ring, "doc.annotations")).toEqual(["a.html"]);
  });

  it("should seed sidecar fingerprints: a no-op rewrite of a pre-existing file stays silent", async () => {
    const { ring, stores } = setup(seed("doc.html"));
    await stores.seed();
    await stores.onSidecarFile(sidecarPathOf("doc.html"));
    expect(ring.since(0).events).toEqual([]);
  });

  it("should seed sidecar fingerprints: deleting a seeded file publishes its learned docId", async () => {
    const { fs, ring, stores } = setup(seed("doc.html"));
    await stores.seed();
    fs.state.files.delete(sidecarPathOf("doc.html"));
    await stores.onSidecarFile(sidecarPathOf("doc.html"));
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html"]);
  });

  it("should skip hostile and unusable entries when seeding the annotations dir", async () => {
    const good = sidecarPathOf("good.html");
    const { fs, ring, stores } = setup({
      [good]: sidecarTextOf("good.html", "n"),
      [join(ANN_DIR, "not-a-sha1.json")]: sidecarTextOf("x.html", "n"),
      [sidecarPathOf("broken.html")]: "{broken",
      [sidecarPathOf("vanished.html")]: sidecarTextOf("vanished.html", "n"),
      [sidecarPathOf("no-real.html")]: sidecarTextOf("no-real.html", "n"),
      [sidecarPathOf("no-read.html")]: sidecarTextOf("no-read.html", "n"),
      "/outside/escape.json": sidecarTextOf("linked.html", "n"),
    });
    // Skipped: non-sha1 names, a symlinked entry, a directory under a sha1 name,
    // an lstat failure, a realpath failure, a readFile failure — and a wholesale
    // readdir failure on the first seed attempt.
    fs.state.links.set(sidecarPathOf("linked.html"), "/outside/escape.json");
    fs.state.dirs.add(sidecarPathOf("dir.html"));
    fs.fail("lstat", systemError("ENOENT"), (entry) => entry === sidecarPathOf("vanished.html"));
    fs.fail("realpath", systemError("EIO"), (entry) => entry === sidecarPathOf("no-real.html"));
    fs.fail("readFile", systemError("EACCES"), (entry) => entry === sidecarPathOf("no-read.html"));
    fs.fail("readdir", systemError("EIO"), (entry) => entry === ANN_DIR);
    await stores.seed();
    await stores.seed();
    // Nothing published while seeding; only the good file's docId was learned.
    expect(ring.since(0).events).toEqual([]);
    fs.state.files.delete(good);
    await stores.onSidecarFile(good);
    fs.state.files.delete(sidecarPathOf("broken.html"));
    await stores.onSidecarFile(sidecarPathOf("broken.html"));
    expect(docIds(ring, "doc.annotations")).toEqual(["good.html"]);
  });

  it("should keep noteWritten-folded sidecar entries across the seed scan", async () => {
    const path = sidecarPathOf("doc.html");
    const { ring, stores } = setup({ [path]: sidecarTextOf("doc.html", "one") });
    const bytes = encodeUtf8(sidecarTextOf("doc.html", "two"));
    stores.noteWritten(written({ sidecarRevision: sha256Hex(bytes) }));
    await stores.seed();
    // The seed must not roll the fold back to the on-disk bytes: the stale file
    // still diffs as a change against the folded fingerprint.
    await stores.onSidecarFile(path);
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html"]);
  });

  it("should stay silent when the file declares no usable path field", async () => {
    const { fs, ring, stores } = setup({});
    const path = sidecarPathOf("doc.html");
    for (const text of ["{}", `{"path":42}`, `{"path":{"a":1}}`, "[]", "42"]) {
      fs.state.files.set(path, encodeUtf8(text));
      await stores.onSidecarFile(path);
    }
    expect(ring.since(0).events).toEqual([]);
  });

  it("should treat undecodable bytes like unparseable content: silent, unless a docId was learned", async () => {
    const { fs, ring, stores } = setup({});
    const path = sidecarPathOf("doc.html");
    fs.state.files.set(path, new Uint8Array([0xff, 0xfe, 0xfd]));
    await stores.onSidecarFile(path);
    expect(ring.since(0).events).toEqual([]);
    // Same file after it once declared a docId: the learned id still names it.
    fs.state.files.set(path, encodeUtf8(sidecarTextOf("doc.html", "n")));
    await stores.onSidecarFile(path);
    fs.state.files.set(path, new Uint8Array([0xff, 0xfe, 0xfd]));
    await stores.onSidecarFile(path);
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html", "doc.html"]);
  });

  it("should ignore files that are not a sha1-named json directly under annotations/", async () => {
    const { fs, ring, stores } = setup({});
    for (const path of [
      join(ANN_DIR, "x.json"),
      join(ANN_DIR, "backup.corrupt-2024.json"),
      join(ANN_DIR, "nested", `${sha1Hex("doc.html")}.json`),
      join(ANN_DIR, `${sha1Hex("doc.html")}.tmp`),
    ]) {
      fs.state.files.set(path, encodeUtf8(sidecarTextOf("doc.html", "n")));
      await stores.onSidecarFile(path);
    }
    expect(ring.since(0).events).toEqual([]);
  });

  it("should never read through a symlinked sidecar file", async () => {
    const { fs, ring, stores } = setup({ "/outside/x.json": sidecarTextOf("doc.html", "n") });
    fs.state.links.set(sidecarPathOf("doc.html"), "/outside/x.json");
    await stores.onSidecarFile(sidecarPathOf("doc.html"));
    expect(ring.since(0).events).toEqual([]);
    expect(fs.state.log.some((entry) => entry.startsWith("readFile:"))).toBe(false);
  });

  it("should ignore a sidecar resolving outside the workspace through a linked annotations dir", async () => {
    const { fs, ring, stores } = setup({ "/outside/x.json": sidecarTextOf("doc.html", "n") });
    fs.state.links.set(ANN_DIR, "/outside");
    fs.state.files.set("/outside/x.json", encodeUtf8(sidecarTextOf("doc.html", "n")));
    await stores.onSidecarFile(join(ANN_DIR, "x.json"));
    expect(ring.since(0).events).toEqual([]);
  });

  it("should stay silent on stat and read failures and on non-file entries", async () => {
    const { fs, ring, stores } = setup(seed("doc.html"));
    const path = sidecarPathOf("doc.html");
    fs.fail("lstat", systemError("EIO"), (entry) => entry === path);
    await stores.onSidecarFile(path);
    fs.fail("realpath", systemError("EIO"), (entry) => entry === path);
    await stores.onSidecarFile(path);
    fs.fail("readFile", systemError("EACCES"), (entry) => entry === path);
    await stores.onSidecarFile(path);
    fs.state.files.delete(path);
    fs.state.dirs.add(path);
    await stores.onSidecarFile(path);
    expect(ring.since(0).events).toEqual([]);
  });

  it("should suppress the HTTP write's own echo through noteWritten", async () => {
    const { fs, ring, stores } = setup({});
    const path = sidecarPathOf("doc.html");
    const bytes = encodeUtf8(sidecarTextOf("doc.html", "via-http"));
    stores.noteWritten(written({ sidecarRevision: sha256Hex(bytes) }));
    fs.state.files.set(path, bytes);
    await stores.onSidecarFile(path);
    expect(ring.since(0).events).toEqual([]);
    fs.state.files.set(path, encodeUtf8(sidecarTextOf("doc.html", "changed")));
    await stores.onSidecarFile(path);
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html"]);
  });
});

describe("createStoreWatch · reconcile vs noteWritten interleave", () => {
  /**
   * A readFile on `path` that, once `arm` has run, parks its next call after
   * capturing bytes: it resolves when `open` fires; later calls pass through.
   * `parked` resolves when the reconcile is actually sitting inside the read —
   * the deterministic point where noteWritten can interleave.
   */
  const parkedReadOf = (
    fs: FakeFs,
    path: string,
  ): {
    readonly port: FileSystem;
    readonly parked: Promise<void>;
    readonly arm: () => void;
    readonly open: () => void;
  } => {
    let gate: Promise<void> | undefined;
    let open: (() => void) | undefined;
    let parked: (() => void) | undefined;
    const parkedPromise = new Promise<void>((resolve) => {
      parked = resolve;
    });
    return {
      parked: parkedPromise,
      arm: () => {
        gate = new Promise<void>((resolve) => {
          open = () => {
            gate = undefined;
            resolve();
          };
        });
      },
      open: () => open?.(),
      port: {
        ...fs.port,
        readFile: (entry) => {
          if (entry === path && gate !== undefined) {
            const held = gate;
            const bytes = fs.port.readFile(entry); // pre-commit bytes, captured now
            parked?.();
            return held.then(() => bytes);
          }
          return fs.port.readFile(entry);
        },
      },
    };
  };

  const rigWith = (port: FileSystem): { ring: EventRing; stores: StoreWatch } => {
    const ring = createEventRing(64);
    const hub = createHub({ ring, heartbeatMs: 60_000 });
    return {
      ring,
      stores: createStoreWatch({
        deps: depsOf(port, { now: () => new Date("2024-01-01T00:00:00Z") }, () =>
          Promise.resolve(),
        ),
        hub,
        root: () => WS,
      }),
    };
  };

  it("should discard a meta reconcile that raced noteWritten and re-read once", async () => {
    const fs = fakeFs({ [META_PATH]: tableOf({ "doc.html": ["old"] }) });
    const { port, parked, arm, open } = parkedReadOf(fs, META_PATH);
    const { ring, stores } = rigWith(port);
    await stores.seed();
    arm();

    const pending = stores.onMetaFile();
    await parked;
    // The HTTP write commits and folds while the echo's read is still parked with
    // pre-commit bytes: applying them would publish a spurious frame and roll the
    // snapshot back over the fold.
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "doc.html": ["http"] })));
    stores.noteWritten(written({ meta: { tags: ["http"] } satisfies DocMetaRecord }));
    open();
    await pending;

    expect(ring.since(0).events).toEqual([]);
  });

  it("should discard a sidecar reconcile that raced noteWritten and re-read once", async () => {
    const path = sidecarPathOf("doc.html");
    const fs = fakeFs({ [path]: sidecarTextOf("doc.html", "one") });
    const { port, parked, arm, open } = parkedReadOf(fs, path);
    const { ring, stores } = rigWith(port);
    await stores.seed();
    arm();

    const pending = stores.onSidecarFile(path);
    await parked;
    const bytes = encodeUtf8(sidecarTextOf("doc.html", "two"));
    fs.state.files.set(path, bytes);
    stores.noteWritten(written({ sidecarRevision: sha256Hex(bytes) }));
    open();
    await pending;

    expect(ring.since(0).events).toEqual([]);
  });

  /**
   * Parks every call `port[method](path)` while armed; `releaseOne` runs the
   * real call for the oldest parked invocation and settles it. `parkedAt(n)`
   * resolves when the nth gated call is sitting inside the gate.
   */
  const gateCallsOf = (
    fs: FakeFs,
    method: "readFile" | "lstat",
    path: string,
  ): {
    readonly port: FileSystem;
    readonly arm: () => void;
    readonly parkedAt: (n: number) => Promise<void>;
    readonly releaseOne: () => void;
    readonly disarm: () => void;
  } => {
    let armed = false;
    let calls = 0;
    const arrived: boolean[] = [];
    const waiters: (() => void)[] = [];
    const arrivals: (() => void)[] = [];
    const parked: Promise<void>[] = [];
    const gated = (entry: string): Promise<unknown> => {
      if (entry !== path || !armed) return fs.port[method](entry);
      const index = calls;
      calls += 1;
      arrived[index] = true;
      arrivals[index]?.();
      return new Promise((resolve, reject) => {
        waiters.push(() => {
          try {
            resolve(fs.port[method](entry));
          } catch (error: unknown) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      });
    };
    return {
      arm: () => {
        armed = true;
      },
      parkedAt: (n) => {
        parked[n] ??= arrived[n]
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              arrivals[n] = () => {
                resolve();
              };
            });
        return parked[n];
      },
      releaseOne: () => {
        waiters.shift()?.();
      },
      disarm: () => {
        armed = false;
      },
      port: { ...fs.port, [method]: gated },
    };
  };

  it("should give up after two raced rounds and defer the diff to the next event", async () => {
    const fs = fakeFs({ [META_PATH]: tableOf({ "doc.html": ["v0"] }) });
    const gate = gateCallsOf(fs, "readFile", META_PATH);
    const { ring, stores } = rigWith(gate.port);
    await stores.seed();
    gate.arm();

    const pending = stores.onMetaFile();
    await gate.parkedAt(0);
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "doc.html": ["v1"] })));
    stores.noteWritten(written({ meta: { tags: ["v1"] } satisfies DocMetaRecord }));
    gate.releaseOne();
    await gate.parkedAt(1);
    // A second write lands mid-retry: the round-1 verdict is stale the moment it
    // resolves, and the bounded loop lets it go instead of spinning.
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "doc.html": ["v2"] })));
    stores.noteWritten(written({ meta: { tags: ["v2"] } satisfies DocMetaRecord }));
    gate.releaseOne();
    await pending;

    expect(ring.since(0).events).toEqual([]);
    // The next event reconciles normally against the folded fingerprint.
    gate.disarm();
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "doc.html": ["v3"] })));
    await stores.onMetaFile();
    expect(docIds(ring, "doc.meta")).toEqual(["doc.html"]);
  });

  it("should retry a missing-file verdict once when the generation moved", async () => {
    const path = sidecarPathOf("doc.html");
    const fs = fakeFs({ [path]: sidecarTextOf("doc.html", "one") });
    const gate = gateCallsOf(fs, "lstat", path);
    const { ring, stores } = rigWith(gate.port);
    await stores.seed();
    gate.arm();

    const pending = stores.onSidecarFile(path);
    await gate.parkedAt(0);
    fs.state.files.delete(path);
    stores.noteWritten(written({ sidecarRevision: sha256Hex(encodeUtf8("x")) }));
    gate.releaseOne();
    // Round 0's verdict was taken before the bump, so the reconcile retried; the
    // round-1 lstat sees a stable generation and publishes the deletion once.
    await gate.parkedAt(1);
    gate.releaseOne();
    await pending;

    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html"]);
  });

  it("should ignore a noteWritten that carries neither fold", async () => {
    const path = sidecarPathOf("doc.html");
    const fs = fakeFs({});
    const gate = gateCallsOf(fs, "readFile", path);
    const { ring, stores } = rigWith(gate.port);
    await stores.seed();
    gate.arm();
    fs.state.files.set(path, encodeUtf8(sidecarTextOf("doc.html", "one")));

    stores.noteWritten(written({}));
    const pending = stores.onSidecarFile(path);
    await gate.parkedAt(0);
    gate.releaseOne();
    await pending;

    // The empty fold bumped nothing: the parked verdict still applies and the
    // first sighting publishes exactly once.
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html"]);
  });
});
