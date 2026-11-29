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
  it("publishes doc.meta once for each changed, appeared or disappeared docId", async () => {
    const { fs, ring, stores } = setup({
      [META_PATH]: tableOf({ "a.html": ["t1"], "b.html": ["t2"] }),
    });
    await stores.seed();
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "a.html": ["t1x"], "c.html": ["t3"] })));
    await stores.onMetaFile();
    expect(docIds(ring, "doc.meta")).toEqual(["a.html", "c.html", "b.html"]);
  });

  it("seeds nothing when the table is unreadable or corrupt at mount time", async () => {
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

  it("stays silent when a rewrite lands the same fingerprints", async () => {
    const { fs, ring, stores } = setup({ [META_PATH]: tableOf({ "a.html": ["t1"] }) });
    await stores.seed();
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "a.html": ["t1"] })));
    await stores.onMetaFile();
    expect(ring.since(0).events).toEqual([]);
  });

  it("keeps the last good snapshot when the table turns corrupt", async () => {
    const { fs, ring, stores } = setup({ [META_PATH]: tableOf({ "a.html": ["t1"] }) });
    await stores.seed();
    fs.state.files.set(META_PATH, encodeUtf8("{broken"));
    await stores.onMetaFile();
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "a.html": ["t1"], "m.html": ["t4"] })));
    await stores.onMetaFile();
    // Diff ran against the last good table: m.html appears, a.html is still "t1".
    expect(docIds(ring, "doc.meta")).toEqual(["m.html"]);
  });

  it("treats an over-cap table like a corrupt one", async () => {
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

  it("never reads through a symlinked meta.json", async () => {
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

  it("ignores a table resolving outside the workspace through a linked .hreader dir", async () => {
    const { fs, ring, stores } = setup({
      [META_PATH]: tableOf({ "a.html": ["t1"] }),
      "/outside/meta.json": tableOf({ "a.html": ["evil"] }),
    });
    await stores.seed();
    fs.state.links.set(join(WS, ".hreader"), "/outside");
    await stores.onMetaFile();
    expect(ring.since(0).events).toEqual([]);
  });

  it("keeps the snapshot when the table cannot be stat'd, resolved or read", async () => {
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

  it("publishes every known docId as disappeared when the table file is removed", async () => {
    const { fs, ring, stores } = setup({
      [META_PATH]: tableOf({ "a.html": ["t1"], "b.html": ["t2"] }),
    });
    await stores.seed();
    fs.state.files.delete(META_PATH);
    await stores.onMetaFile();
    expect(docIds(ring, "doc.meta")).toEqual(["a.html", "b.html"]);
  });

  it("diffs prototype-named and exotic docIds as plain data", async () => {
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

  it("suppresses the HTTP write's own echo through noteWritten", async () => {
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

  it("keeps records noted before the seeding read landed", async () => {
    const { fs, ring, stores } = setup({ [META_PATH]: tableOf({ "doc.html": ["old"] }) });
    stores.noteWritten(written({ meta: { tags: ["new"] } satisfies DocMetaRecord }));
    await stores.seed();
    fs.state.files.set(META_PATH, encodeUtf8(tableOf({ "doc.html": ["old"] })));
    await stores.onMetaFile();
    // The note is newer than the seeding read: "old" reads as a change against it.
    expect(docIds(ring, "doc.meta")).toEqual(["doc.html"]);
  });
});

describe("createStoreWatch · sidecar reconcile", () => {
  const seed = (rel: string, note = "n"): Record<string, string> => ({
    [sidecarPathOf(rel)]: sidecarTextOf(rel, note),
  });

  it("publishes doc.annotations carrying the docId declared inside the file", async () => {
    const { ring, stores } = setup(seed("doc.html"));
    await stores.onSidecarFile(sidecarPathOf("doc.html"));
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html"]);
  });

  it("stays silent on identical bytes and publishes on changed bytes", async () => {
    const { fs, ring, stores } = setup(seed("doc.html", "one"));
    const path = sidecarPathOf("doc.html");
    await stores.onSidecarFile(path);
    await stores.onSidecarFile(path);
    fs.state.files.set(path, encodeUtf8(sidecarTextOf("doc.html", "two")));
    await stores.onSidecarFile(path);
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html", "doc.html"]);
  });

  it("publishes a learned docId when its file disappears", async () => {
    const { fs, ring, stores } = setup(seed("doc.html"));
    const path = sidecarPathOf("doc.html");
    await stores.onSidecarFile(path);
    fs.state.files.delete(path);
    await stores.onSidecarFile(path);
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html", "doc.html"]);
  });

  it("stays silent when a never-seen file disappears", async () => {
    const { ring, stores } = setup({});
    await stores.onSidecarFile(sidecarPathOf("doc.html"));
    expect(ring.since(0).events).toEqual([]);
  });

  it("keeps the learned docId when the content stops declaring one", async () => {
    const { fs, ring, stores } = setup(seed("doc.html"));
    const path = sidecarPathOf("doc.html");
    await stores.onSidecarFile(path);
    fs.state.files.set(path, encodeUtf8("{broken"));
    await stores.onSidecarFile(path);
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html", "doc.html"]);
  });

  it("stays silent for unparseable content the store has never seen", async () => {
    const { fs, ring, stores } = setup({});
    const path = sidecarPathOf("doc.html");
    fs.state.files.set(path, encodeUtf8("{broken"));
    await stores.onSidecarFile(path);
    expect(ring.since(0).events).toEqual([]);
  });

  it("publishes nothing for a file whose declared path does not hash to its name", async () => {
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

  it("seeds sidecar fingerprints: a no-op rewrite of a pre-existing file stays silent", async () => {
    const { ring, stores } = setup(seed("doc.html"));
    await stores.seed();
    await stores.onSidecarFile(sidecarPathOf("doc.html"));
    expect(ring.since(0).events).toEqual([]);
  });

  it("seeds sidecar fingerprints: deleting a seeded file publishes its learned docId", async () => {
    const { fs, ring, stores } = setup(seed("doc.html"));
    await stores.seed();
    fs.state.files.delete(sidecarPathOf("doc.html"));
    await stores.onSidecarFile(sidecarPathOf("doc.html"));
    expect(docIds(ring, "doc.annotations")).toEqual(["doc.html"]);
  });

  it("stays silent when the file declares no usable path field", async () => {
    const { fs, ring, stores } = setup({});
    const path = sidecarPathOf("doc.html");
    for (const text of ["{}", `{"path":42}`, `{"path":{"a":1}}`, "[]", "42"]) {
      fs.state.files.set(path, encodeUtf8(text));
      await stores.onSidecarFile(path);
    }
    expect(ring.since(0).events).toEqual([]);
  });

  it("treats undecodable bytes like unparseable content: silent, unless a docId was learned", async () => {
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

  it("ignores files that are not a sha1-named json directly under annotations/", async () => {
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

  it("never reads through a symlinked sidecar file", async () => {
    const { fs, ring, stores } = setup({ "/outside/x.json": sidecarTextOf("doc.html", "n") });
    fs.state.links.set(sidecarPathOf("doc.html"), "/outside/x.json");
    await stores.onSidecarFile(sidecarPathOf("doc.html"));
    expect(ring.since(0).events).toEqual([]);
    expect(fs.state.log.some((entry) => entry.startsWith("readFile:"))).toBe(false);
  });

  it("ignores a sidecar resolving outside the workspace through a linked annotations dir", async () => {
    const { fs, ring, stores } = setup({ "/outside/x.json": sidecarTextOf("doc.html", "n") });
    fs.state.links.set(ANN_DIR, "/outside");
    fs.state.files.set("/outside/x.json", encodeUtf8(sidecarTextOf("doc.html", "n")));
    await stores.onSidecarFile(join(ANN_DIR, "x.json"));
    expect(ring.since(0).events).toEqual([]);
  });

  it("stays silent on stat and read failures and on non-file entries", async () => {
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

  it("suppresses the HTTP write's own echo through noteWritten", async () => {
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
        deps: depsOf(port, { now: () => new Date("2024-01-01T00:00:00Z") }, () => Promise.resolve()),
        hub,
        root: () => WS,
      }),
    };
  };

  it("discards a meta reconcile that raced noteWritten and re-reads once", async () => {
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

  it("discards a sidecar reconcile that raced noteWritten and re-reads once", async () => {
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
});
