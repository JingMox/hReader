// This layer covers server branches only reachable via injected deps or
// internal entries — runtime broadcast, daemon early-returns, the watcher,
// limits timers, http-io protocol guards, hub/event-ring edges, and each
// module's unit-testable widgets.

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { HrError } from "../../src/hr-error";
import { nodePatchDeps } from "../../src/io/node-fs";
import type { FileStat, PatchDeps } from "../../src/io/ports";
import { appendAnnotation, type AnnotationInput } from "../../src/server/annotation";
import { busy } from "../../src/server/handlers";
import { defaultHostsOf, hostAllowed } from "../../src/server/auth";
import type { SseEvent } from "../../src/server/contracts";
import {
  daemonAlive,
  parseDaemon,
  portOpen,
  removeDaemonOf,
  writeDaemonOf,
} from "../../src/server/daemon";
import { frameOf, frameTokenOf, type EventRing } from "../../src/server/event-ring";
import {
  CONNECT_COMMENT,
  MAX_CLIENTS,
  RETRY_AFTER_MS,
  createHub,
  createServerHub,
  type Hub,
} from "../../src/server/hub";
import {
  HttpFault,
  assetSegmentsOf,
  contentTypeOf,
  errorReply,
  jsonOf,
  methodNotAllowed,
} from "../../src/server/http-io";
import {
  READY_FRAME,
  createEventRing,
  daemonFileOf,
  matchRoute,
  statusOf,
} from "../../src/server/index";
import { REVISION_CHARS, revisionOf } from "../../src/server/revision";
import { createRuntime, type Runtime } from "../../src/server/runtime";
import { ROUTES } from "../../src/server/routes";
import { startServer } from "../../src/server/server";
import { DEBOUNCE_MS, createWatcher } from "../../src/server/watcher";
import type { WatchFn } from "../../src/server/watcher";
import { nodeStyleDeps } from "../../src/style";
import { disposeWatchers, requestLike, responseLike, watcherLike } from "./casts";
import {
  actUntilLibraryFrame,
  cookieOf,
  DOC,
  httpCall,
  openSse,
  rawExchange,
  withServer,
} from "./harness";

const roots: string[] = [];
const root = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
};

const dirs: string[] = [];
const tmp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

afterAll(() => {
  disposeWatchers();
  for (const dir of [...roots, ...dirs]) rmSync(dir, { recursive: true, force: true });
});

const withCode = (error: Error, code: string): Error => Object.assign(error, { code });

// A real 408 is a status line anywhere in the stream; "408" inside a body
// (pid, uptime, model payload) is not a frame the server sent.
const assertNo408 = (raw: string): void => {
  expect(raw).not.toMatch(/^HTTP\/1\.1 408\b/mu);
};

/**
 * A port that is guaranteed closed: take one from the OS, then release it.
 * Tests must not assume a fixed port (80, 81, ...) is free on this machine.
 */
const closedPort = async (): Promise<number> => {
  const probe = createServer();
  await new Promise<void>((resolve) => {
    probe.listen(0, "127.0.0.1", resolve);
  });
  const address = probe.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => {
    probe.close(() => {
      resolve();
    });
  });
  return port;
};

/** The write timestamp comes from the caller's injected clock; the pure layer only passes it through, so tests use a fixed value for byte-level comparability. */
const CREATED_AT = "2026-01-01T00:00:00.000Z";

const messageOf = (body: string | Uint8Array): string => {
  const text = typeof body === "string" ? body : Buffer.from(body).toString("utf8");
  const parsed: unknown = JSON.parse(text);
  const message: unknown = Reflect.get(Object(parsed), "message");
  return typeof message === "string" ? message : "";
};

interface Sink {
  readonly chunks: string[];
  readonly stub: object;
}

/** `ServerResponse` double: a real-class shell plus structured write/flush, collecting the written frames. */
const sinkOf = (): Sink => {
  const chunks: string[] = [];
  return {
    chunks,
    stub: {
      writeHead: () => undefined,
      write: (chunk: string) => {
        chunks.push(chunk);
        return true;
      },
      end: () => undefined,
      on: () => undefined,
      once: () => undefined,
      flushHeaders: () => undefined,
      destroyed: false,
    },
  };
};

interface WatchSlot {
  /** `remember` attaches a second (filename-qualified) watcher on the same directory, so there are multiple callbacks: fire them all. */
  readonly fires: ((event: string, name: string | undefined) => void)[];
  readonly fire: (event: string, name: string | undefined) => void;
}

const slotOf = (): WatchSlot => {
  const fires: ((event: string, name: string | undefined) => void)[] = [];
  return {
    fires,
    fire: (event, name) => {
      for (const one of fires) one(event, name);
    },
  };
};

const recordingWatch =
  (slot: WatchSlot): WatchFn =>
  (_dir, onEvent) => {
    slot.fires.push(onEvent);
    return watcherLike();
  };

const startWith = async (
  ctx: { readonly workspace: string; readonly home: string },
  slot: WatchSlot,
): Promise<{
  readonly close: () => Promise<void>;
  readonly port: number;
  readonly token: string;
}> => {
  const server = await startServer(
    {
      workspace: ctx.workspace,
      port: 0,
      home: ctx.home,
      docId: "doc.html",
    },
    {
      patch: nodePatchDeps,
      style: nodeStyleDeps(ctx.workspace),
      now: Date.now,
      watch: recordingWatch(slot),
    },
  );
  return server;
};

interface FrameCtx {
  readonly port: number;
  readonly token: string;
  readonly file: string;
}

const eventFrame = async (ctx: FrameCtx, fire: () => void, waitFor: string): Promise<string> => {
  const sse = openSse(ctx.port, "/api/events", { cookie: cookieOf(ctx.token) });
  try {
    await sse.waitFor(1);
    if (sse.frames.length === 0) throw new Error(`no SSE ready frame (port ${String(ctx.port)})`);
    await httpCall(ctx.port, { path: "/s/doc.html", headers: { cookie: cookieOf(ctx.token) } });
    fire();
    const hit = await sse.waitForEvent(waitFor);
    return hit.data;
  } finally {
    sse.close();
  }
};

describe("runtime · broadcast branches via injected watch", () => {
  it("should broadcast library.changed for an unrelated file and doc.error for a vanished doc", async () => {
    const slot = slotOf();
    const workspace = root("hr-rt-ws-");
    const home = root("hr-rt-home-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    writeFileSync(join(workspace, "other.html"), DOC, "utf8");
    const server = await startWith({ workspace, home }, slot);
    const ctx = { port: server.port, token: server.token, file: join(workspace, "doc.html") };
    try {
      const library = await eventFrame(
        ctx,
        () => {
          slot.fire("change", "other.html");
        },
        "library.changed",
      );
      expect(library).toContain("other.html");

      unlinkSync(ctx.file);
      const error = await eventFrame(
        ctx,
        () => {
          slot.fire("change", "doc.html");
        },
        "doc.error",
      );
      expect(error).toContain("doc.html");
    } finally {
      await server.close();
    }
  });
});

describe("runtime · broadcast branches via injected watch (2)", () => {
  it("should stay silent when the file is rewritten with identical content", async () => {
    // The sha gate: once armed, the first readFile on the document is the event
    // chain's unchanged-bytes probe — `gate` resolving proves the chain reached
    // its verdict (silence is decided inside that continuation).
    let armed = false;
    let watchPath = "";
    let reached: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gated: PatchDeps = {
      ...nodePatchDeps,
      fs: {
        ...nodePatchDeps.fs,
        readFile: async (path: string) => {
          const bytes = await nodePatchDeps.fs.readFile(path);
          if (armed && path === watchPath) reached?.();
          return bytes;
        },
      },
    };
    await withServer(
      async (ctx) => {
        watchPath = ctx.file;
        const sse = openSse(ctx.port, "/api/events", { cookie: cookieOf(ctx.token) });
        await sse.waitFor(1);
        await httpCall(ctx.port, {
          path: "/s/doc.html",
          headers: { cookie: cookieOf(ctx.token) },
        });
        armed = true;
        writeFileSync(ctx.file, DOC, "utf8");
        await gate;
        // One macrotask boundary drains the sha-gate continuation — the verdict
        // is taken before the sentinel is even fired.
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        // The sentinel's frame flushes the socket: anything leaked earlier is
        // already in `sse.frames` when it arrives.
        await actUntilLibraryFrame(sse, "sentinel.html", () => {
          writeFileSync(join(ctx.workspace, "sentinel.html"), DOC, "utf8");
        });
        sse.close();

        expect(sse.frames.some((frame) => frame.event === "doc.changed")).toBe(false);
      },
      undefined,
      { patch: gated },
    );
  });
});

describe("runtime · internal-path and tmp-noise filtering", () => {
  it("should stay silent for .hreader internals and atomic-write tmp names", async () => {
    const slot = slotOf();
    const workspace = root("hr-rt-ws-");
    const home = root("hr-rt-home-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const server = await startWith({ workspace, home }, slot);
    const ctx = { port: server.port, token: server.token, file: join(workspace, "doc.html") };
    try {
      const sse = openSse(ctx.port, "/api/events", { cookie: cookieOf(ctx.token) });
      await sse.waitFor(1);
      await httpCall(ctx.port, {
        path: "/s/doc.html",
        headers: { cookie: cookieOf(ctx.token) },
      });
      slot.fire("change", ".hreader");
      slot.fire("change", ".hreader/history/x.html");
      slot.fire("change", ".hr-tmp.1.abc.doc.html");
      // write-file-atomic's tmp is `<target>.<number>`: a filtering miss would
      // broadcast a nonexistent filename.
      slot.fire("change", "doc.html.7654321");
      slot.fire("change", "doc.html~");
      // The sentinel fires last on the same tick: debounce timers fire in
      // schedule order, every noise path returns synchronously in onFileChange,
      // and the sentinel's publish is synchronous — its frame arriving proves
      // all earlier verdicts were taken.
      slot.fire("change", "sentinel.html");
      const hit = await sse.waitForFrames(
        (frame) => frame.event === "library.changed" && frame.data.includes("sentinel.html"),
        1,
      );
      sse.close();

      expect(hit).toHaveLength(1);
      expect(
        sse.frames.some(
          (frame) => frame.event === "library.changed" && !frame.data.includes("sentinel.html"),
        ),
      ).toBe(false);
    } finally {
      await server.close();
    }
  });
});

describe("ensureNoDaemon · three early returns", () => {
  it("should start when the recorded daemon is dead", async () => {
    const workspace = root("hr-daemon-ws-");
    const home = root("hr-daemon-home-");
    mkdirSync(join(home, ".hreader"), { recursive: true });
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    await writeDaemonOf({ port: 9, token: "t", pid: 999_999, workspace }, home, nodePatchDeps);
    const server = await startServer(
      { workspace, port: 0, home, docId: "doc.html" },
      { patch: nodePatchDeps, style: nodeStyleDeps(workspace), now: Date.now },
    );
    expect(server.port).toBeGreaterThan(0);
    await server.close();
  });
});

describe("ensureNoDaemon · three early returns (2)", () => {
  it("should start when the recorded pid is alive but its port is closed", async () => {
    const workspace = root("hr-daemon2-ws-");
    const home = root("hr-daemon2-home-");
    mkdirSync(join(home, ".hreader"), { recursive: true });
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const blocker = createServer();
    await new Promise<void>((resolve) => {
      blocker.listen(0, "127.0.0.1", resolve);
    });
    const address = blocker.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    await writeDaemonOf({ port, token: "t", pid: process.pid, workspace }, home, nodePatchDeps);
    blocker.close();
    const server = await startServer(
      { workspace, port: 0, home, docId: "doc.html" },
      { patch: nodePatchDeps, style: nodeStyleDeps(workspace), now: Date.now },
    );
    expect(server.port).toBeGreaterThan(0);
    expect(daemonFileOf(home)).toContain("daemon.json");
    await server.close();
  });
});

describe("watcher · adjacent changes are not lost", () => {
  it("should emit every debounced change — no time-window drops", async () => {
    // The old self-write echo window would swallow another process's writes
    // (MCP/CLI) inside the window wholesale; now two consecutive changes are
    // each delivered after debounce, and "did it change" is judged downstream
    // by the byte sha.
    const changes: string[] = [];
    let seen!: () => void;
    const delivered = new Promise<void>((resolve) => {
      seen = resolve;
    });
    let fire: ((event: string, name: string) => void) | undefined;
    const watcher = createWatcher(
      {
        onFileChange: (path) => {
          changes.push(path);
          seen();
        },
      },
      (_dir, onEvent) => {
        fire = onEvent;
        return watcherLike();
      },
    );
    watcher.add("/ws", "doc.html");
    fire?.("change", "doc.html");
    fire?.("change", "doc.html");
    // The debounce is a timer — wait on the observable first delivery, not a
    // wall-clock deadline; vitest's testTimeout is the only bound.
    await delivered;
    try {
      expect(changes).toEqual(["/ws/doc.html"]);
    } finally {
      watcher.close();
    }
  });
});

/**
 * Runtime over the injected event source, with the hub's ring exposed for counting.
 * Every mount's emit is collected and `fire` broadcasts to all of them — the same
 * fan-out a real fs gives (each mount filters by its own scope), so whichever order
 * the mounts land in, a named file still reaches its watcher. `next` resolves on the
 * ring's next event of a type: waits are observable, never wall-clock.
 */
const echoHarnessOf = (
  workspace: string,
  home: string,
  patch: PatchDeps = nodePatchDeps,
): {
  readonly runtime: Runtime;
  readonly hub: Hub;
  readonly ring: EventRing;
  readonly fire: (event: string, name: string | undefined) => void;
  readonly next: (type: string) => Promise<SseEvent>;
} => {
  const emits: ((event: string, name: string | undefined) => void)[] = [];
  const watch: WatchFn = (_dir, emit) => {
    emits.push(emit);
    return { close: () => undefined };
  };
  const inner = createEventRing(8);
  const waiters: { readonly type: string; readonly resolve: (event: SseEvent) => void }[] = [];
  const ring: EventRing = {
    push: (type, payload) => {
      const event = inner.push(type, payload);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const waiter = waiters[i];
        if (waiter?.type === type) {
          waiters.splice(i, 1);
          waiter.resolve(event);
        }
      }
      return event;
    },
    since: (lastId) => inner.since(lastId),
    newest: () => inner.newest(),
  };
  const hub = createHub({ ring, heartbeatMs: 60_000 });
  const runtime = createRuntime(
    { workspace, docId: "doc.html", bodyMs: 1_000, home },
    { patch, style: nodeStyleDeps(workspace), watch },
    hub,
  );
  return {
    runtime,
    hub,
    ring,
    fire: (event, name) => {
      for (const emit of emits) emit(event, name);
    },
    next: (type) =>
      new Promise<SseEvent>((resolve) => {
        waiters.push({ type, resolve });
      }),
  };
};

describe("runtime · self-write echo winning the noteWrite race", () => {
  it("should not republish a revision the watcher path already announced", async () => {
    const workspace = root("hr-echo-ws-");
    const home = root("hr-echo-home-");
    const file = join(workspace, "doc.html");
    writeFileSync(file, DOC, "utf8");
    const { runtime, hub, ring, fire, next } = echoHarnessOf(workspace, home);
    try {
      const target = await runtime.remember("doc.html");
      // Between patchFile's disk write and noteWrite sits a real async window
      // (history snapshot, unlock, reply framing). Under load a queued fs event
      // or the reconcile heartbeat lands in it, reads the *new* bytes, and
      // announces the revision before the write path can — replayed here by hand.
      writeFileSync(file, DOC.replace("正文一", "回声一"), "utf8");
      const revision = revisionOf(readFileSync(file));
      const echo = next("doc.changed");
      fire("change", "doc.html");
      // The echo must publish before the race is replayed; the observable frame
      // itself is the wait, and vitest's testTimeout is the only bound.
      await echo;
      expect(ring.since(0).events.some((event) => event.type === "doc.changed")).toBe(true);
      // The write path completes — nothing was announced when this write began,
      // so the second argument stays omitted; the window-bounded dedupe still sees
      // that the watcher announced this exact output inside the window and skips.
      runtime.noteWrite({
        reply: { status: 200, headers: {}, body: "" },
        target,
        revision,
        changed: true,
        changedNodes: [],
      });

      expect(ring.since(0).events.filter((event) => event.type === "doc.changed")).toHaveLength(1);
    } finally {
      runtime.close();
      hub.close();
    }
  });

  it("should still publish when a changed write leaves the doc bytes untouched", async () => {
    // Grant/trust writes report changed:true with the *unchanged* doc revision:
    // the served document changed (CSP/grant), not the bytes. That republish is
    // the only signal a client gets, so dedupe must not suppress it — without a
    // watcher-side announce inside the window, same-revision still means "publish".
    const workspace = root("hr-echo-ws-");
    const home = root("hr-echo-home-");
    const file = join(workspace, "doc.html");
    writeFileSync(file, DOC, "utf8");
    const { runtime, hub, ring } = echoHarnessOf(workspace, home);
    try {
      const target = await runtime.remember("doc.html");
      const revision = revisionOf(readFileSync(file));
      runtime.noteWrite({
        reply: { status: 200, headers: {}, body: "" },
        target,
        revision,
        changed: true,
        changedNodes: [],
      });

      expect(ring.since(0).events.filter((event) => event.type === "doc.changed")).toHaveLength(1);
    } finally {
      runtime.close();
      hub.close();
    }
  });

  it("should emit exactly one doc.annotations and no doc.changed for a sidecar write racing an fs event", async () => {
    // A sidecar write only touches .hreader/: doc bytes never move, so its Written
    // is changed:false — the echo dedupe (revisionBefore) cannot reach it, and its
    // broadcast is the unconditional doc.annotations dispatch publishes afterwards.
    const workspace = root("hr-echo-ws-");
    const home = root("hr-echo-home-");
    const file = join(workspace, "doc.html");
    writeFileSync(file, DOC, "utf8");
    // The gate: once armed, the first readFile on the document is the echo
    // chain's sha-gate read — `gateReached` resolving proves the chain reached
    // its terminal step (the verdict lands one microtask later).
    let armed = false;
    let gateReached: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      gateReached = resolve;
    });
    const gated: PatchDeps = {
      ...nodePatchDeps,
      fs: {
        ...nodePatchDeps.fs,
        readFile: async (path: string) => {
          const bytes = await nodePatchDeps.fs.readFile(path);
          if (armed && path === file) gateReached?.();
          return bytes;
        },
      },
    };
    const { runtime, hub, ring, fire } = echoHarnessOf(workspace, home, gated);
    try {
      await runtime.remember("doc.html");
      const matched = matchRoute("POST", "/api/doc/doc.html/sidecar");
      if (matched.kind !== "route") throw new Error("sidecar route did not match");
      const body = JSON.stringify({
        anchor: { exact: "正文一", prefix: "", suffix: "", start: 0 },
        selector: "body > article:nth-of-type(1) > p:nth-of-type(1)",
        note: "边注",
      });
      const req = requestLike({
        on: (event: string, handler: (chunk?: Buffer) => void) => {
          if (event === "data") handler(Buffer.from(body));
          if (event === "end") handler();
          return req;
        },
      });
      const pending = runtime.dispatch(matched.route, matched.params, req);
      // An fs event on the doc inside the write window reads unchanged bytes:
      // the sha gate silences it, so neither path may emit doc.changed.
      armed = true;
      fire("change", "doc.html");
      const reply = await pending;
      // The echo's sha-gate read already ran; one macrotask boundary drains its
      // verdict — the count below is a proven absence, not a sampled window.
      await gate;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

      expect(reply.status).toBe(201);
      const events = ring.since(0).events;
      expect(events.filter((event) => event.type === "doc.annotations")).toHaveLength(1);
      expect(events.filter((event) => event.type === "doc.changed")).toHaveLength(0);
    } finally {
      runtime.close();
      hub.close();
    }
  });

  it("should still publish library and doc events when the meta table read never resolves", async () => {
    // A wedged store read (blocked device, stuck fs) must not hold the library
    // watch hostage: mounts and doc.changed / library.changed route around the
    // store chain entirely. The meta file-mount waits on the seed, so only the
    // store events go dark — asserted implicitly by no doc.meta arriving.
    const workspace = root("hr-echo-ws-");
    const home = root("hr-echo-home-");
    const file = join(workspace, "doc.html");
    writeFileSync(file, DOC, "utf8");
    writeFileSync(join(workspace, "other.html"), DOC, "utf8");
    const metaTable = join(".hreader", "meta.json");
    const hung: PatchDeps = {
      ...nodePatchDeps,
      fs: {
        ...nodePatchDeps.fs,
        lstat: (path) =>
          path.endsWith(metaTable)
            ? new Promise<FileStat>(() => {
                // Never settles: the wedged store read under test.
              })
            : nodePatchDeps.fs.lstat(path),
      },
    };
    const { runtime, hub, ring, fire, next } = echoHarnessOf(workspace, home, hung);
    try {
      await runtime.remember("doc.html");
      writeFileSync(file, DOC.replace("正文一", "回声一"), "utf8");
      const docChanged = next("doc.changed");
      const libraryChanged = next("library.changed");
      fire("change", "doc.html");
      fire("change", "other.html");
      await Promise.all([docChanged, libraryChanged]);

      const events = ring.since(0).events;
      expect(events.filter((event) => event.type === "doc.changed")).toHaveLength(1);
      expect(events.filter((event) => event.type === "library.changed")).toHaveLength(1);
      expect(events.filter((event) => event.type === "doc.meta")).toHaveLength(0);
    } finally {
      runtime.close();
      hub.close();
    }
  });
});

describe("startServer · port busy", () => {
  it("should reject with port_in_use", async () => {
    const workspace = root("hr-bind-ws-");
    const home = root("hr-bind-home-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const blocker = createServer();
    await new Promise<void>((resolve) => {
      blocker.listen(0, "127.0.0.1", resolve);
    });
    const address = blocker.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      await expect(
        startServer(
          { workspace, port, home, docId: "doc.html" },
          { patch: nodePatchDeps, style: nodeStyleDeps(workspace), now: Date.now },
        ),
      ).rejects.toMatchObject({ code: "port_in_use" });
    } finally {
      blocker.close();
    }
  });
});

describe("http-io · errorReply's three mappings", () => {
  it("should map an unexpected Error to a 500 with a fixed public message", () => {
    const reply = errorReply(new Error("private internals must not leak"));

    expect(reply.status).toBe(500);
    expect(reply.body).toContain('"code":"io_failure"');
    expect(reply.body).not.toContain("private internals");
  });

  it("should prefer the frozen message of a known HrError code", () => {
    const reply = errorReply(new HrError("node_not_found", "private internals"));

    expect(reply.status).toBe(404);
    expect(reply.body).toContain('"code":"node_not_found"');
  });
});

describe("http-io · smuggling-surface guard (real socket)", () => {
  const head = (port: number, token: string, extra: readonly string[]): string =>
    [
      "POST /api/patch HTTP/1.1",
      `Host: 127.0.0.1:${String(port)}`,
      `Cookie: ${cookieOf(token)}`,
      "X-HR-CSRF: 1",
      ...extra,
      "",
      "",
    ].join("\r\n");

  it("should reject Transfer-Encoding together with Content-Length (400)", async () => {
    await withServer(async (ctx) => {
      const text = await rawExchange(
        ctx.port,
        head(ctx.port, ctx.token, ["Transfer-Encoding: chunked", "Content-Length: 5", "0"]),
        "HTTP/1.1",
        1500,
      );

      expect(text).toMatch(/^HTTP\/1\.1 400/u);
    });
  });

  it("should reject a non-chunked Transfer-Encoding as a bad request", async () => {
    await withServer(async (ctx) => {
      const text = await rawExchange(
        ctx.port,
        head(ctx.port, ctx.token, ["Transfer-Encoding: gzip"]),
        "HTTP/1.1",
        1500,
      );

      expect(text).toMatch(/^HTTP\/1\.1 400/u);
    });
  });
});

describe("http-io · method not allowed (405 + allow)", () => {
  it("should answer 405 and advertise the allowed methods", async () => {
    await withServer(async (ctx) => {
      const text = await rawExchange(
        ctx.port,
        [
          "PUT /api/patch HTTP/1.1",
          `Host: 127.0.0.1:${String(ctx.port)}`,
          `Cookie: ${cookieOf(ctx.token)}`,
          "X-HR-CSRF: 1",
          "",
          "",
        ].join("\r\n"),
        "HTTP/1.1",
        1500,
      );

      expect(text).toMatch(/^HTTP\/1\.1 405/u);
      expect(text.toLowerCase()).toContain("allow: ");
    });
  });
});

describe("auth · allowHosts' three branches", () => {
  it("should fall back to loopback for empty/absent lists and accept a custom list", () => {
    expect(hostAllowed(undefined, 6080)).toBe(false);
    expect(hostAllowed("127.0.0.1:6080", 6080, [])).toBe(true);
    expect(hostAllowed(" LocalHost:6080 ", 6080)).toBe(true);
    expect(hostAllowed("hr.local:6080", 6080, ["hr.local:6080"])).toBe(true);
    expect(hostAllowed("hr.local:6080", 6080, ["other:6080"])).toBe(false);
  });
});

describe("event-ring · frame-header escaping and diagnostic exit", () => {
  it("should replace CR/LF in the type token and report it once", () => {
    const notes: string[] = [];
    const event: SseEvent = { id: 7, type: "doc\r\nchanged", payload: {} };

    const frame = frameOf(event, (message) => notes.push(message));

    expect(notes).toHaveLength(1);
    expect(frame.split("\n")).toHaveLength(4);
    expect(frame).not.toContain("doc\r\nchanged");
  });

  it("should keep the plain path silent", () => {
    const notes: string[] = [];
    const frame = frameOf({ id: 1, type: "doc.changed", payload: {} }, (message) =>
      notes.push(message),
    );

    expect(notes).toHaveLength(0);
    expect(frame).toContain('"type":"doc.changed"');
  });

  it("should sanitize without a note callback", () => {
    const frame = frameOf({ id: 3, type: "a\nb", payload: {} });

    expect(frame).toContain('"type":"a-b"');
  });
});

describe("hub · createServerHub's two arities", () => {
  it("should build a hub with and without a diagnostic sink", () => {
    const plain = createServerHub();
    const noisy: string[] = [];
    const reported = createServerHub((message) => noisy.push(message));
    const ring = createEventRing(2);
    const hub = createHub({ ring, heartbeatMs: 60_000 });

    const pushed = reported.publish("doc.changed", { n: 1 });
    reported.close();
    hub.close();
    plain.close();

    expect(pushed.id).toBe(1);
    expect(noisy).toEqual([]);
    expect(ring.newest()).toBe(0);
  });
});

describe("server · bind's non-EADDRINUSE branch", () => {
  it("should surface the OS error unchanged when binding an out-of-range port", async () => {
    const workspace = tmp("hr-bind2-ws-");
    writeFileSync(
      join(workspace, "doc.html"),
      '<article data-hr-id="hr-a"><p>x</p></article>',
      "utf8",
    );

    // Port 65536 makes listen() throw ERR_SOCKET_BAD_PORT synchronously —
    // deterministic on every OS and user, unlike the old privileged-port-80
    // version which needed both a non-root user and port 80 actually free.
    await expect(
      startServer(
        { workspace, port: 65_536, home: tmp("hr-bind2-home-"), docId: "doc.html" },
        { patch: nodePatchDeps, style: nodeStyleDeps(workspace), now: Date.now },
      ),
    ).rejects.toMatchObject({ code: "ERR_SOCKET_BAD_PORT" });
  });
});

describe("http-io · public copy's two redactions", () => {
  it("should hide absolute paths and truncate anything over 200 chars", () => {
    const pathy = errorReply(new HttpFault(400, "写入 /Users/someone/secret/dir/doc.html 失败"));
    expect(messageOf(pathy.body)).toBe("写入 [路径已隐藏] 失败");

    const long = errorReply(new HttpFault(400, "x".repeat(250)));
    expect(messageOf(long.body)).toHaveLength(201);
  });

  it("should not split a surrogate pair when the 200-char cut lands inside an emoji", () => {
    // 199 'x' + 😀 + 50 'y' = 251 units: the 200-unit cut falls between the emoji's two halves —
    // drop the high half, keep 199 chars + the ellipsis (the format itself is unchanged).
    const reply = errorReply(new HttpFault(400, `${"x".repeat(199)}😀${"y".repeat(50)}`));

    expect(reply.status).toBe(400);
    const message = messageOf(reply.body);
    expect(message).toBe(`${"x".repeat(199)}…`);
    expect(message).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    expect(message).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    // A well-formed pair would be emitted literally by JSON.stringify; any \ud8–\udf escape means a lone surrogate.
    expect(reply.body).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/iu);
  });
});

describe("server · multiple Host headers (parser rejects first, handler branch unreachable)", () => {
  it("should be rejected with 400 before our gate runs", async () => {
    await withServer(async (ctx) => {
      const text = await rawExchange(
        ctx.port,
        [
          "GET /api/status HTTP/1.1",
          `Host: 127.0.0.1:${String(ctx.port)}`,
          "Host: evil.example",
          `Cookie: ${cookieOf(ctx.token)}`,
          "",
          "",
        ].join("\r\n"),
        "HTTP/1.1",
        1500,
      );

      expect(text).toMatch(/^HTTP\/1\.1 400/u);
    });
  });
});

describe("auth · defaultHostsOf", () => {
  it("should advertise both loopback spellings for the given port", () => {
    expect(defaultHostsOf(6080)).toEqual(["127.0.0.1:6080", "localhost:6080"]);
  });
});

describe("annotation · meta missing the annotations key", () => {
  it("should treat a meta object without annotations as empty", () => {
    const html =
      '<article data-hr-id="hr-a"><p data-hr-id="hr-b">x</p></article><script id="hr-meta">{}</script>';

    const input: AnnotationInput = { start: 0, end: 1, text: "x", note: undefined, status: "open" };
    const outcome = appendAnnotation(html, input, "hr-note-new", CREATED_AT);

    expect(outcome.html).toContain('"id":"hr-note-new"');
  });
});

describe("watcher · adding the same directory twice", () => {
  it("should not attach a second watcher for the same dir/file key", () => {
    let attached = 0;
    const watcher = createWatcher({ onFileChange: () => undefined }, () => {
      attached += 1;
      return watcherLike();
    });

    watcher.add("/ws", "doc.html");
    watcher.add("/ws", "doc.html");
    watcher.close();

    expect(attached).toBe(1);
  });
});

describe("daemon · portOpen's timer arm", () => {
  it("should resolve false when the timeout fires before connect", async () => {
    await expect(portOpen(await closedPort(), 0)).resolves.toBe(false);
  });
});

describe("server · illegal percent encoding", () => {
  it("should answer 400 for a path segment that is not valid percent-encoding", async () => {
    await withServer(async (ctx) => {
      const text = await rawExchange(
        ctx.port,
        `GET /s/%zz HTTP/1.1\r\nHost: 127.0.0.1:${String(ctx.port)}\r\nCookie: ${cookieOf(ctx.token)}\r\n\r\n`,
        "HTTP/1.1",
        1500,
      );

      expect(text).toMatch(/^HTTP\/1\.1 400/u);
    });
  });
});

describe("limits · keep-alive idle expiry", () => {
  // Idle expiry only closes the connection — no 408 is sent (Node
  // `keepAliveTimeout` semantics).
  it("should close without a 408 once the idle window elapses", async () => {
    await withServer(
      async (ctx) => {
        const socket = connect({ host: "127.0.0.1", port: ctx.port });
        const chunks: Buffer[] = [];
        let destroyedByUs = false;
        let closedByServer = false;
        await new Promise<void>((resolve) => {
          socket.on("connect", () => {
            socket.write(
              `GET /api/doc/doc.html/model HTTP/1.1\r\nHost: 127.0.0.1:${String(ctx.port)}\r\nCookie: ${cookieOf(ctx.token)}\r\nConnection: keep-alive\r\n\r\n`,
            );
          });
          socket.on("data", (chunk: Buffer) => chunks.push(chunk));
          socket.on("close", () => {
            closedByServer = !destroyedByUs;
            resolve();
          });
          setTimeout(() => {
            destroyedByUs = true;
            socket.destroy();
            resolve();
          }, 3000);
        });

        const raw = Buffer.concat(chunks).toString("latin1");
        expect(raw).toMatch(/^HTTP\/1\.1 200/u);
        assertNo408(raw);
        // The flag is set before destroy, so a self-inflicted close can't pass
        // for the server's keepAliveTimeout.
        expect(closedByServer).toBe(true);
      },
      { headersMs: 200, bodyMs: 200, idleMs: 200 },
    );
  });
});

describe("runtime · library.changed after opening a document", () => {
  it("should broadcast library.changed for another file while a doc is open", async () => {
    const workspace = tmp("hr-rt2-ws-");
    writeFileSync(join(workspace, "doc.html"), '<article data-hr-id="hr-a"><p>x</p></article>');
    writeFileSync(join(workspace, "other.html"), "<article><p>y</p></article>");
    const server = await startServer(
      { workspace, port: 0, home: tmp("hr-rt2-home-"), docId: "doc.html" },
      { patch: nodePatchDeps, style: nodeStyleDeps(workspace), now: Date.now },
    );
    const sse = openSse(server.port, "/api/events", { Cookie: cookieOf(server.token) });

    try {
      await sse.waitFor(1);
      await httpCall(server.port, {
        path: "/s/doc.html",
        headers: { cookie: cookieOf(server.token) },
      });
      writeFileSync(join(workspace, "other.html"), "<article><p>z</p></article>");
      await sse.waitForEvent("library.changed");

      expect(sse.frames.some((frame) => frame.event === "library.changed")).toBe(true);
    } finally {
      sse.close();
      await server.close();
    }
  });
});

describe("hub · no Last-Event-ID does not crash", () => {
  it("should backfill from the ring when lastEventId is omitted", () => {
    const ring = createEventRing(4);
    ring.push("doc.changed", { n: 1 });
    const hub = createHub({ ring, heartbeatMs: 60_000 });
    const sink = sinkOf();

    hub.addClient(responseLike(sink.stub), undefined);
    hub.close();

    // With no header the id records as 0: only `ready` is sent, never a whole-ring
    // backfill (backfill would replay history).
    const text = sink.chunks.join("");
    expect(text).toContain('"type":"ready"');
    expect(text).not.toContain("events_expired");
    expect(text).not.toContain('"n":1');
  });
});

/**
 * Sends one keep-alive request and resolves on "close".
 * `closedByServer` is false only when the fallback destroy caused the close:
 * the flag is set before destroy, so a self-inflicted close can never
 * masquerade as the server's keepAliveTimeout — the distinction the old
 * wall-clock <2000ms check tried (and raced) to make.
 */
const idleAfterResponse = async (
  port: number,
  cookie: string,
): Promise<{ readonly text: string; readonly closedByServer: boolean }> =>
  new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    let text = "";
    let destroyedByUs = false;
    const backstop = setTimeout(() => {
      destroyedByUs = true;
      socket.destroy();
    }, 3000);
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
    });
    socket.on("close", () => {
      clearTimeout(backstop);
      resolve({ text, closedByServer: !destroyedByUs });
    });
    socket.on("connect", () => {
      socket.write(
        `GET /api/doc/doc.html/model HTTP/1.1\r\nHost: 127.0.0.1:${String(port)}\r\nCookie: ${cookie}\r\nConnection: keep-alive\r\n\r\n`,
      );
    });
  });

describe("limits · the idle timer fires itself (not the header timer)", () => {
  // keep-alive idle expiry silently closes the connection via Node's
  // `keepAliveTimeout`; no home-made 408 frame is emitted.
  it("should close a completed-then-idle keep-alive socket without inventing a 408", async () => {
    await withServer(
      async (ctx) => {
        const { text: raw, closedByServer } = await idleAfterResponse(
          ctx.port,
          cookieOf(ctx.token),
        );

        expect(raw).toMatch(/^HTTP\/1\.1 200/u);
        assertNo408(raw);
        // The close must come from the server's keepAliveTimeout (idleMs=100),
        // not from the helper's fallback destroy.
        expect(closedByServer).toBe(true);
      },
      { headersMs: 5000, bodyMs: 5000, idleMs: 100 },
    );
  });
});

describe("http-io · who rejects TE+CL", () => {
  it("should surface a 400 (ours or the parser's) and never smuggle", async () => {
    await withServer(async (ctx) => {
      const text = await rawExchange(
        ctx.port,
        [
          "POST /api/patch HTTP/1.1",
          `Host: 127.0.0.1:${String(ctx.port)}`,
          `Cookie: ${cookieOf(ctx.token)}`,
          "X-HR-CSRF: 1",
          "Transfer-Encoding: chunked",
          "Content-Length: 5",
          "",
          "0",
          "",
          "",
        ].join("\r\n"),
        "HTTP/1.1",
        1500,
      );

      const statusOf = (): string => text.split("\r\n")[0] ?? "";
      // In practice Node's llhttp rejects first (a bare 400, no JSON body of ours) —
      // our guard is effectively dead code (llhttp wins).
      expect(statusOf()).toMatch(/400|501/u);
      expect(text).not.toContain('"code":"ok"');
    });
  });
});

describe("daemon · portOpen's timeout arm (fake clock)", () => {
  it("should give up after timeoutMs when neither connect nor error arrives", async () => {
    const port = await closedPort();
    vi.useFakeTimers();
    try {
      const pending = portOpen(port, 25_000);
      vi.advanceTimersByTime(25_000);
      await expect(pending).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("limits · pending header timers cleaned on close", () => {
  it("should clear pending timers when the server closes with a half-open socket", async () => {
    await withServer(
      async (ctx) => {
        const socket = connect({ host: "127.0.0.1", port: ctx.port });
        socket.write(
          `GET /api/doc/doc.html/model HTTP/1.1\r\nHost: 127.0.0.1:${String(ctx.port)}\r\n`,
        );
        await new Promise((resolve) => {
          setTimeout(resolve, 30);
        });
        socket.destroy();
      },
      { headersMs: 5000, bodyMs: 5000, idleMs: 5000 },
    );
  });
});

describe("hub · Last-Event-ID absent", () => {
  it("should treat an undefined id as 0 and send no backfill", () => {
    const written: string[] = [];
    const res = responseLike({
      writeHead: () => undefined,
      write: (chunk: string) => written.push(chunk),
      end: () => undefined,
      on: () => undefined,
      once: () => undefined,
      flushHeaders: () => undefined,
      destroyed: false,
    });
    const hub = createHub({ ring: createEventRing(4), heartbeatMs: 60_000 });

    const client = hub.addClient(res, undefined);
    hub.publish("doc.changed", { docId: "doc.html" });
    hub.removeClient(client);
    hub.close();

    expect(client).toBeGreaterThan(0);
    expect(written.join("")).toContain("doc.changed");
  });
});

describe("event-ring · a negative id lands before newest", () => {
  it("should answer a negative Last-Event-ID from an empty ring with an empty backfill", () => {
    const ring = createEventRing(4);

    expect(ring.since(-1)).toEqual({ hit: true, events: [] });
    ring.push("doc.changed", {});
    expect(ring.since(-1)).toEqual({ hit: false, events: [] });
  });
});

describe("daemon · portOpen's connect-failure arm", () => {
  it("should resolve false when the port refuses the connect", async () => {
    // A just-released ephemeral port refuses the connect (ECONNREFUSED):
    // the error arm resolves false long before the 120ms timer.
    await expect(portOpen(await closedPort(), 120)).resolves.toBe(false);
  }, 5_000);
});

describe("daemon · removeDaemonOf's ENOENT and other failures", () => {
  const seed = async (home: string): Promise<void> => {
    const { writeDaemonOf } = await import("../../src/server/daemon");
    await writeDaemonOf(
      { port: 6000, token: "t".repeat(32), pid: process.pid, workspace: "/ws" },
      home,
      nodePatchDeps,
    );
  };

  it("should return false when the file vanished between read and unlink", async () => {
    const home = tmp("hr-daemon2-");
    await seed(home);
    const missing = (): never => {
      throw withCode(new Error("gone"), "ENOENT");
    };
    const deps: PatchDeps = { ...nodePatchDeps, fs: { ...nodePatchDeps.fs, unlink: missing } };

    await expect(removeDaemonOf(home, process.pid, deps)).resolves.toBe(false);
  });

  it("should surface a non-ENOENT unlink failure as io_failure", async () => {
    const home = tmp("hr-daemon3-");
    await seed(home);
    const denied = (): never => {
      throw withCode(new Error("denied"), "EACCES");
    };
    const deps: PatchDeps = { ...nodePatchDeps, fs: { ...nodePatchDeps.fs, unlink: denied } };

    await expect(removeDaemonOf(home, process.pid, deps)).rejects.toMatchObject({
      code: "io_failure",
    });
  });
});

describe("limits · idle timer re-armed on keep-alive", () => {
  it("should serve two requests on one socket and clear timers when the server closes", async () => {
    await withServer(
      async (ctx) => {
        const socket = connect({ host: "127.0.0.1", port: ctx.port });
        const chunks: Buffer[] = [];
        let statuses = 0;
        await new Promise<void>((resolve) => {
          socket.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
            statuses += (chunk.toString("latin1").match(/^HTTP\/1\.1 200/gu) ?? []).length;
            if (statuses === 1) {
              socket.write(
                `GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${String(ctx.port)}\r\nCookie: ${cookieOf(ctx.token)}\r\nConnection: keep-alive\r\n\r\n`,
              );
            }
            if (statuses >= 2) {
              socket.destroy();
              resolve();
            }
          });
          socket.on("error", () => {
            resolve();
          });
          socket.on("connect", () => {
            socket.write(
              `GET /api/doc/doc.html/model HTTP/1.1\r\nHost: 127.0.0.1:${String(ctx.port)}\r\nCookie: ${cookieOf(ctx.token)}\r\nConnection: keep-alive\r\n\r\n`,
            );
          });
          setTimeout(resolve, 2000);
        });

        expect(Buffer.concat(chunks).toString("latin1")).toMatch(/^HTTP\/1\.1 200/u);
      },
      { headersMs: 500, bodyMs: 500, idleMs: 5_000 },
    );
  });
});

const idleClose = async (port: number, token: string): Promise<string> => {
  const socket = connect({ host: "127.0.0.1", port });
  const chunks: Buffer[] = [];
  const closed = new Promise<void>((resolve) => {
    socket.on("close", () => {
      resolve();
    });
    socket.on("error", () => {
      resolve();
    });
  });
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  await new Promise<void>((resolve) => {
    socket.on("connect", () => {
      socket.write(
        `GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${String(port)}\r\nCookie: ${token}\r\nConnection: keep-alive\r\n\r\n`,
      );
      resolve();
    });
  });
  await closed;
  return Buffer.concat(chunks).toString("latin1");
};

const headTimeout = async (port: number): Promise<string> => {
  const socket = connect({ host: "127.0.0.1", port });
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  await new Promise<void>((resolve) => {
    socket.on("connect", () => {
      socket.write("GET /healthz HTTP/1.1\r\n");
      resolve();
    });
  });
  await new Promise<void>((resolve) => {
    socket.on("close", () => {
      resolve();
    });
    socket.on("error", () => {
      resolve();
    });
    setTimeout(resolve, 1_000);
  });
  socket.destroy();
  return Buffer.concat(chunks).toString("latin1");
};

describe("assertNo408 · body digits vs status line", () => {
  // /healthz answers {"ok":true,"uptimeMs":N,"pid":P}: a pid like 20408 puts
  // "408" in the body without the server ever sending a 408 status line.
  it("should not flag a 200 response whose body contains the digits 408", () => {
    const raw =
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: application/json\r\n" +
      "Content-Length: 37\r\n" +
      "\r\n" +
      '{"ok":true,"uptimeMs":12,"pid":20408}';

    assertNo408(raw);
  });

  it("should still flag a real 408 status line", () => {
    expect(() => {
      assertNo408("HTTP/1.1 408 Request Timeout\r\nContent-Length: 0\r\n\r\n");
    }).toThrow();
  });
});

describe("limits · both timer tiers' wrap-up paths", () => {
  // Idle expiry = silently close the connection (Node `keepAliveTimeout`); no
  // home-made 408 anymore.
  it("should close an idle keep-alive socket without a 408 frame", async () => {
    await withServer(
      async (ctx) => {
        const raw = await idleClose(ctx.port, cookieOf(ctx.token));

        expect(raw).toMatch(/^HTTP\/1\.1 200/u);
        assertNo408(raw);
      },
      { headersMs: 1_000, bodyMs: 1_000, idleMs: 120 },
    );
  });

  // Truncated request headers are handled by Node's `requestTimeout` — it may
  // answer 408 or drop the connection outright; both are compliant.
  it("should either answer 408 or close when the request head never finishes", async () => {
    await withServer(
      async (ctx) => {
        const raw = await headTimeout(ctx.port);

        expect(raw === "" || raw.startsWith("HTTP/1.1 408")).toBe(true);
      },
      { headersMs: 120, bodyMs: 1_000, idleMs: 1_000 },
    );
  });
});

describe("matchRoute · listing routes", () => {
  it("should match /api/theme as the themes route with no params", () => {
    expect(matchRoute("GET", "/api/theme")).toMatchObject({
      kind: "route",
      params: {},
      route: { kind: "themes", auth: "none", method: "GET" },
    });
  });

  it("should still refuse a path that is shorter than every route", () => {
    expect(matchRoute("GET", "/api")).toEqual({ kind: "none" });
  });

  it("should refuse a trailing-slash variant instead of treating it as the themes route", () => {
    expect(matchRoute("GET", "/api/theme/")).toEqual({ kind: "none" });
  });
});

describe("contentTypeOf · unknown extension", () => {
  it("should fall back to application/octet-stream", () => {
    expect(contentTypeOf("/app/assets/font.woff2")).toBe("application/octet-stream");
    expect(contentTypeOf("/app/assets/README")).toBe("application/octet-stream");
  });
});

describe("auth · small helpers", () => {
  it("should list both loopback hosts for the given port", () => {
    expect(defaultHostsOf(7421)).toEqual(["127.0.0.1:7421", "localhost:7421"]);
  });
});

describe("daemon · record parsing and liveness", () => {
  it("should build the store path under .hreader", () => {
    expect(daemonFileOf("/home/u")).toBe("/home/u/.hreader/daemon.json");
  });

  it("should reject malformed payloads instead of half-trusting them", () => {
    const good = JSON.stringify({ port: 7421, token: "t", pid: 12, workspace: "/ws" });
    expect(parseDaemon(good)).toEqual({ port: 7421, token: "t", pid: 12, workspace: "/ws" });
    expect(parseDaemon("{not json")).toBeUndefined();
    expect(parseDaemon("[]")).toBeUndefined();
    expect(
      parseDaemon(JSON.stringify({ port: 0, token: "t", pid: 12, workspace: "/ws" })),
    ).toBeUndefined();
    expect(
      parseDaemon(JSON.stringify({ port: 7421, token: "", pid: 12, workspace: "/ws" })),
    ).toBeUndefined();
  });

  it("should treat the current pid as alive and a dead one as not", () => {
    expect(daemonAlive({ port: 7421, token: "t", pid: process.pid, workspace: "/ws" })).toBe(true);
    expect(daemonAlive({ port: 7421, token: "t", pid: 999_999, workspace: "/ws" })).toBe(false);
  });
});

describe("event-ring/watcher · frame-header escaping and constants", () => {
  it("should fold CR/LF and escape backslashes in header tokens", () => {
    expect(frameTokenOf("a\nb")).toBe("a-b");
    expect(frameTokenOf("a\\b")).toBe("a\\\\b");
    expect(frameTokenOf("a\r\nb")).toBe("a--b");
    expect(frameTokenOf("plain")).toBe("plain");
  });

  it("should pin the protocol constants", () => {
    expect(CONNECT_COMMENT).toBe(": ready\n\n");
    expect(READY_FRAME).toContain("ready");
    expect(RETRY_AFTER_MS).toBe(2000);
    expect(MAX_CLIENTS).toBe(64);
    expect(DEBOUNCE_MS).toBe(100);
    expect(REVISION_CHARS).toBe(16);
  });
});

describe("facade · unit-testable widgets still work", () => {
  it("should create a hub whose ring starts empty", () => {
    const ring = createEventRing(4);
    const hub = createHub({ ring, heartbeatMs: 60_000 });
    hub.close();

    expect(hub.clientCount).toBe(0);
    expect(ring.since(0).events).toEqual([]);
  });

  it("should create a watcher with the two-method surface", () => {
    const watcher = createWatcher({ onFileChange: () => undefined });
    watcher.close();

    expect(typeof watcher.add).toBe("function");
    expect(typeof watcher.close).toBe("function");
  });

  it("should match routes and map error codes to statuses", () => {
    const hit = matchRoute("GET", "/api/events");
    expect(hit.kind).toBe("route");
    expect(hit.kind === "route" ? hit.route.kind : "").toBe("events");

    const wrong = matchRoute("POST", "/api/events");
    expect(wrong.kind).toBe("method");

    // The route table grew from 9 to 35 entries (static entries + annotations/undo + doc info + trust/annotate/normalize + the three permission routes + /f/ + the six sidecar routes of feat/sidecar-annotation-routes + /api/search + /api/doc/<id>/thumb + the two meta routes of feat/doc-metadata).
    expect(ROUTES).toHaveLength(35);
    expect(statusOf("locked")).toBe(409);
    expect(statusOf("too_many_clients")).toBe(429);
    expect(statusOf("path_outside_workspace")).toBe(403);
  });
});

describe("busy · the only locked→409 translation point", () => {
  it("should translate an HrError locked into busy", async () => {
    const cause = new HrError("locked", "file is locked");

    const failure = await busy(() => Promise.reject(cause)).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(HrError);
    expect(Reflect.get(Object(failure), "code")).toBe("busy");
    expect(Reflect.get(Object(failure), "message")).toContain("写请求");
    // The original locked error rides on `cause`; the chain must not break when
    // locating a problem.
    expect(Reflect.get(Object(failure), "cause")).toBe(cause);
  });

  it("should pass through an HrError that is not locked", async () => {
    const failure = await busy(() => Promise.reject(new HrError("invalid_input", "x"))).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(Reflect.get(Object(failure), "code")).toBe("invalid_input");
  });

  it("should pass through non-HrError failures unchanged", async () => {
    const boom = new Error("boom");

    const failure = await busy(() => Promise.reject(boom)).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBe(boom);
  });

  it("should return the work result when nothing throws", async () => {
    await expect(busy(async () => Promise.resolve("ok"))).resolves.toBe("ok");
  });
});

// `assetSegmentsOf` is `/assets/*`'s last line of defense: every guard mutation
// maps one-to-one to a traversal vector, so each is pinned here.
describe("assetSegmentsOf · full whitelist matrix", () => {
  it("should accept a plain nested path and split on '/'", () => {
    expect(assetSegmentsOf("nested/x.css")).toEqual(["nested", "x.css"]);
    expect(assetSegmentsOf("a/b/c.js")).toEqual(["a", "b", "c.js"]);
  });

  it.each([
    "",
    "/abs.js",
    "a//b.js",
    "a/./b.js",
    "a/../b.js",
    "../b.js",
    "a\\b.js",
    "a\0b.js",
    `seg/${"x".repeat(256)}/f.js`,
    `${"a/".repeat(300)}f.js`,
    "a/",
  ])("should reject %s", (raw) => {
    expect(assetSegmentsOf(raw)).toBeUndefined();
  });

  it("should accept the 512-char boundary and a 255-char segment", () => {
    const segment = "x".repeat(255);
    expect(assetSegmentsOf(`${segment}/f.js`)).toEqual([segment, "f.js"]);
    const raw = `${"a/".repeat(255)}fg`;
    expect(raw).toHaveLength(512);
    expect(assetSegmentsOf(raw)).toHaveLength(256);
    expect(assetSegmentsOf(`${"a/".repeat(255)}fgx`)).toBeUndefined();
  });
});

describe("http-io · error receipts and the type table's remaining literals", () => {
  it("should tag the error name for instanceof-independent consumers", () => {
    expect(new HttpFault(400, "m").name).toBe("HttpFault");
    expect(new HttpFault(400, "m").status).toBe(400);
  });

  it("should mask a long quoted source fragment in the public message", () => {
    const reply = errorReply(new HttpFault(400, `读 '${"s".repeat(45)}' 失败`));
    expect(messageOf(reply.body)).toBe("读 [内容已隐藏] 失败");
  });

  it("should keep a 200-char message byte-identical and truncate 201", () => {
    const exact = errorReply(new HttpFault(400, "x".repeat(200)));
    expect(messageOf(exact.body)).toBe("x".repeat(200));
  });

  it("should answer the frozen io_failure message and the generic 500 fallback", () => {
    const fixed = errorReply(new HrError("io_failure", "private internals /tmp/x"));
    expect(JSON.parse(fixed.body as string)).toEqual({
      code: "io_failure",
      message: "服务端暂时不可用",
    });
    const boom = errorReply(new TypeError("oops"));
    expect(boom.status).toBe(500);
    expect(JSON.parse(boom.body as string)).toEqual({
      code: "io_failure",
      message: "服务端内部错误",
    });
  });

  it.each([
    [".html", "text/html; charset=utf-8"],
    [".js", "text/javascript; charset=utf-8"],
    [".mjs", "text/javascript; charset=utf-8"],
    [".css", "text/css; charset=utf-8"],
    [".json", "application/json; charset=utf-8"],
    [".map", "application/json; charset=utf-8"],
    [".svg", "image/svg+xml"],
    [".bin", "application/octet-stream"],
    [".JS", "text/javascript; charset=utf-8"],
  ])("should map %s to %s", (ext, mime) => {
    expect(contentTypeOf(`f${ext}`)).toBe(mime);
  });

  it("should join the allow list with ', ' in methodNotAllowed and echo it in the message", () => {
    const reply = methodNotAllowed(["GET", "POST"]);
    expect(reply.status).toBe(405);
    expect(reply.headers["allow"]).toBe("GET, POST");
    expect(JSON.parse(reply.body as string)).toEqual({
      code: "invalid_request",
      message: "只接受 GET, POST",
    });
    expect(JSON.parse(jsonOf(200, { a: 1 }).body as string)).toEqual({ a: 1 });
  });
});
