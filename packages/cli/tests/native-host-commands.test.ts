// This layer covers the thin command and its run.ts dispatch IN-PROCESS:
// `nativeHostCommand` (config load → serveHost → error frame + throw on
// not_configured), plus `run()` argv-level wiring over a real temp home.

import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  depsOf,
  fakeFs,
  fixedClock,
  recordingSleep,
  systemError,
} from "../../core/tests/io/harness.ts";
import { nativeHostCommand } from "../src/commands/native-host";
import { hostConfigPathOf, type HostConfig } from "../src/native-host/config";
import { EXTENSION_ORIGIN } from "../src/native-host/extension-id";
import { run, type CliIo } from "../src/run";
import { fieldOf, withTempDir } from "./harness";

const HOME = "/home/test";
const WS = "/ws";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const frameOf = (message: unknown): Uint8Array => {
  const body = bytes(JSON.stringify(message));
  const frame = new Uint8Array(4 + body.byteLength);
  new DataView(frame.buffer).setUint32(0, body.byteLength, true);
  frame.set(body, 4);
  return frame;
};

const framesIn = (chunks: readonly Uint8Array[]): unknown[] => {
  const raw = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  const out: unknown[] = [];
  let offset = 0;
  while (offset < raw.byteLength) {
    const length = raw.readUInt32LE(offset);
    out.push(JSON.parse(raw.subarray(offset + 4, offset + 4 + length).toString("utf8")));
    offset += 4 + length;
  }
  return out;
};

const stdinOf = (...chunks: readonly Uint8Array[]): AsyncIterable<Uint8Array> => {
  let index = 0;
  return {
    [Symbol.asyncIterator]: () => ({
      next: (): Promise<IteratorResult<Uint8Array>> => {
        const chunk = chunks[index];
        index += 1;
        return Promise.resolve(
          chunk === undefined ? { done: true, value: undefined } : { done: false, value: chunk },
        );
      },
    }),
  };
};

const configJson = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    version: 1,
    workspaces: [{ id: "lib", path: WS, realPath: WS, label: "lib" }],
    defaultWorkspaceId: "lib",
    ...over,
  });

const fakeDeps = (): {
  readonly deps: ReturnType<typeof depsOf>;
  readonly fake: ReturnType<typeof fakeFs>;
} => {
  const fake = fakeFs({});
  fake.state.dirs.add("/home");
  fake.state.dirs.add(HOME);
  const clock = fixedClock(0);
  return { deps: depsOf(fake.port, clock.clock, recordingSleep(clock).sleep), fake };
};

describe("nativeHostCommand", () => {
  it("should load the config and serve frames until EOF", async () => {
    const { deps, fake } = fakeDeps();
    fake.state.dirs.add(WS);
    fake.state.dirs.add(`${HOME}/.hreader`);
    fake.state.files.set(hostConfigPathOf(HOME), bytes(configJson()));
    const out: Uint8Array[] = [];
    const diagnostics: string[] = [];
    const reply = await nativeHostCommand({
      origin: EXTENSION_ORIGIN,
      stdin: stdinOf(frameOf({ type: "hello" })),
      stdoutBytes: (chunk) => out.push(chunk),
      home: HOME,
      cwd: "/cwd",
      deps,
      diagnose: (line) => diagnostics.push(line),
    });
    expect(reply).toBe("");
    expect(fieldOf(framesIn(out)[0], "protocol")).toBe(1);
  });

  it("should answer not_configured with one error frame then rethrow", async () => {
    const { deps } = fakeDeps();
    const out: Uint8Array[] = [];
    let thrown: unknown;
    try {
      await nativeHostCommand({
        origin: EXTENSION_ORIGIN,
        stdin: stdinOf(),
        stdoutBytes: (chunk) => out.push(chunk),
        home: HOME,
        cwd: "/cwd",
        deps,
        diagnose: () => undefined,
      });
    } catch (error: unknown) {
      thrown = error;
    }
    expect(fieldOf(thrown, "code")).toBe("not_configured");
    expect(framesIn(out)).toEqual([
      { ok: false, code: "not_configured", message: expect.any(String) as string },
    ]);
  });

  it("should redact every root in an echoed path — even when roots share prefixes", async () => {
    const { deps, fake } = fakeDeps();
    // Roots chosen so each is a prefix of the next: a shortest-first replace
    // order would leak "/sub/deep" residue instead of a clean <host>.
    const home = "/h";
    const cwd = "/h/sub";
    const ws = "/h/sub/deep";
    fake.state.dirs.add(home);
    fake.state.dirs.add(`${home}/.hreader`);
    fake.state.dirs.add(cwd);
    fake.state.dirs.add(ws);
    fake.state.files.set(
      hostConfigPathOf(home),
      bytes(
        JSON.stringify({
          version: 1,
          workspaces: [{ id: "lib", path: ws, realPath: ws, label: "lib" }],
          defaultWorkspaceId: "lib",
        }),
      ),
    );
    // A dir-chain lstat fault inside writeCapture -> io_failure echoing the abs path.
    fake.fail("lstat", systemError("EIO"), (path) => path === `${ws}/d`);
    const out: Uint8Array[] = [];
    await nativeHostCommand({
      origin: EXTENSION_ORIGIN,
      stdin: stdinOf(
        frameOf({ type: "capture", workspace: "lib", dir: "d", title: "t", html: "<p>x</p>" }),
      ),
      stdoutBytes: (chunk) => out.push(chunk),
      home,
      cwd,
      deps,
      diagnose: () => undefined,
    });
    const frame = framesIn(out)[0];
    expect(fieldOf(frame, "code")).toBe("io_failure");
    const message = String(fieldOf(frame, "message"));
    expect(message).toContain("<host>");
    for (const residue of ["deep", "sub", "/h/"]) {
      expect(message).not.toContain(residue);
    }
  });

  it("should rethrow a non-config HrError without an extra frame", async () => {
    const { deps, fake } = fakeDeps();
    fake.state.dirs.add(WS);
    fake.state.dirs.add(`${HOME}/.hreader`);
    fake.state.files.set(hostConfigPathOf(HOME), bytes(configJson()));
    const out: Uint8Array[] = [];
    let thrown: unknown;
    try {
      await nativeHostCommand({
        origin: "chrome-extension://evil/",
        stdin: stdinOf(),
        stdoutBytes: (chunk) => out.push(chunk),
        home: HOME,
        cwd: "/cwd",
        deps,
        diagnose: () => undefined,
      });
    } catch (error: unknown) {
      thrown = error;
    }
    expect(fieldOf(thrown, "code")).toBe("unknown_origin");
    expect(framesIn(out)).toEqual([
      { ok: false, code: "unknown_origin", message: expect.any(String) as string },
    ]);
  });
});

describe("run · native-host dispatch", () => {
  const ioOf = (
    home: string | undefined,
    cwd: string,
    over: Partial<CliIo> = {},
  ): {
    readonly io: CliIo;
    readonly out: string[];
    readonly err: string[];
    readonly frames: Uint8Array[];
  } => {
    const out: string[] = [];
    const err: string[] = [];
    const frames: Uint8Array[] = [];
    return {
      out,
      err,
      frames,
      io: {
        cwd,
        stdout: (text) => out.push(text),
        stderr: (text) => err.push(text),
        readStdin: () => Promise.resolve(new Uint8Array()),
        ...(home === undefined ? {} : { home }),
        stdoutBytes: (chunk) => frames.push(chunk),
        stdinStream: stdinOf(frameOf({ type: "hello" })),
        debug: false,
        launchParentPid: process.ppid,
        ...over,
      },
    };
  };

  const seedConfig = (home: string, workspace: string): void => {
    mkdirSync(join(home, ".hreader"), { recursive: true });
    writeFileSync(
      join(home, ".hreader", "browser-host.json"),
      JSON.stringify({
        version: 1,
        workspaces: [
          {
            id: "lib",
            path: realpathSync(workspace),
            realPath: realpathSync(workspace),
            label: "lib",
          },
        ],
        defaultWorkspaceId: "lib",
      } satisfies HostConfig),
      // The registry must be owner-only — the real load path refuses wider modes.
      { mode: 0o600 },
    );
  };

  it("should dispatch native-host argv into the frame loop", async () => {
    await withTempDir(async (dir) => {
      seedConfig(dir, dir);
      const { io, frames } = ioOf(dir, dir);
      const code = await run(["native-host", EXTENSION_ORIGIN], io);
      expect(code).toBe(0);
      expect(fieldOf(framesIn(frames)[0], "protocol")).toBe(1);
    });
  });

  it("should treat an absent stdinStream as an already-closed peer (EOF, exit 0)", async () => {
    await withTempDir(async (dir) => {
      seedConfig(dir, dir);
      const { io: base, frames } = ioOf(dir, dir);
      const io = { ...base };
      Reflect.deleteProperty(io, "stdinStream");
      expect(await run(["native-host", EXTENSION_ORIGIN], io)).toBe(0);
      expect(frames).toEqual([]);
    });
  });

  it("should exit 1 when the registry is missing (frame answered first)", async () => {
    await withTempDir(async (dir) => {
      const { io, frames } = ioOf(dir, dir);
      const code = await run(["native-host", EXTENSION_ORIGIN], io);
      expect(code).toBe(1);
      expect(fieldOf(framesIn(frames)[0], "code")).toBe("not_configured");
    });
  });

  it("should exit 2 on a bad native-host argv", async () => {
    await withTempDir(async (dir) => {
      const { io } = ioOf(dir, dir);
      expect(await run(["native-host", "a", "bogus"], io)).toBe(2);
    });
  });

  it("should fall back to homedir() when HREADER_HOME is empty or absent", async () => {
    // native-host only READS its home — landing on the worker's isolated homedir()
    // answers not_configured and leaves nothing behind for the worker-home guard.
    const empty = ioOf(undefined, "", { env: { HREADER_HOME: "" } });
    expect(await run(["native-host", EXTENSION_ORIGIN], empty.io)).toBe(1);
    const absent = ioOf(undefined, "", { env: {} });
    expect(await run(["native-host", EXTENSION_ORIGIN], absent.io)).toBe(1);
    const noEnv = ioOf(undefined, "");
    expect(await run(["native-host", EXTENSION_ORIGIN], noEnv.io)).toBe(1);
  });
});
