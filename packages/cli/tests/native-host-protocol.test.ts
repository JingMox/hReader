// This layer covers the native-messaging protocol end to end at the unit level:
// frame codec (length caps, truncation, JSON gates), the dispatcher (hello /
// listTargets / capture / unknown_type), and the origin allowlist — all over the
// fake fs. The spawned-stdio e2e lives in native-host-e2e.test.ts.

import { describe, expect, it } from "vitest";

import {
  depsOf,
  fakeFs,
  fixedClock,
  recordingSleep,
  systemError,
  type FakeFs,
} from "../../core/tests/io/harness.ts";
import type { HostConfig } from "../src/native-host/config";
import { EXTENSION_ORIGIN } from "../src/native-host/extension-id";
import {
  errorReply,
  INBOUND_MAX_BYTES,
  OUTBOUND_MAX_BYTES,
  PROTOCOL_VERSION,
  serveHost,
  writeFrame,
} from "../src/native-host/protocol";
import { fieldOf, listOf } from "./harness";

const WS = "/ws";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Serialize one request frame (4-byte LE length + UTF-8 JSON); `body` lets a case send raw garbage. */
const frameOf = (message: unknown, body?: string): Uint8Array => {
  const payload = body === undefined ? bytes(JSON.stringify(message)) : bytes(body);
  const frame = new Uint8Array(4 + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, true);
  frame.set(payload, 4);
  return frame;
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

const concatBytes = (chunks: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/** Parse every frame out of the recorded stdout bytes; a stray byte fails loudly (stdout is frames only). */
const parseFrames = (raw: Uint8Array): unknown[] => {
  const out: unknown[] = [];
  let offset = 0;
  while (offset < raw.byteLength) {
    const length = new DataView(raw.buffer, raw.byteOffset + offset).getUint32(0, true);
    out.push(JSON.parse(new TextDecoder().decode(raw.subarray(offset + 4, offset + 4 + length))));
    offset += 4 + length;
  }
  return out;
};

const configOf = (over: Partial<HostConfig> = {}): HostConfig => ({
  version: 1,
  workspaces: [{ id: "lib", path: WS, realPath: WS, label: "lib" }],
  defaultWorkspaceId: "lib",
  ...over,
});

interface ServeRig {
  readonly fake: FakeFs;
  readonly frames: readonly unknown[];
  readonly diagnose: readonly string[];
  readonly thrown: unknown;
}

const serve = async (
  stdin: AsyncIterable<Uint8Array>,
  options: {
    readonly config?: HostConfig;
    readonly origin?: string;
    readonly noOrigin?: boolean;
    readonly seed?: Readonly<Record<string, string>>;
    /** Post-setup state edits (swap a root to a symlink, drop a dir, arm failures). */
    readonly mutate?: (fake: FakeFs) => void;
  } = {},
): Promise<ServeRig> => {
  const fake = fakeFs(options.seed ?? {});
  fake.state.dirs.add(WS);
  options.mutate?.(fake);
  const clock = fixedClock(0);
  const out: Uint8Array[] = [];
  const diagnostics: string[] = [];
  let thrown: unknown;
  try {
    await serveHost({
      stdin,
      stdout: (chunk) => out.push(chunk),
      origin: options.noOrigin === true ? undefined : (options.origin ?? EXTENSION_ORIGIN),
      config: options.config ?? configOf(),
      deps: depsOf(fake.port, clock.clock, recordingSleep(clock).sleep),
      roots: [WS],
      diagnose: (line) => diagnostics.push(line),
    });
  } catch (error: unknown) {
    thrown = error;
  }
  return { fake, frames: parseFrames(concatBytes(out)), diagnose: diagnostics, thrown };
};

describe("serveHost · frames and dispatch", () => {
  it("should answer hello with protocol 1 and capabilities", async () => {
    const { frames } = await serve(stdinOf(frameOf({ type: "hello" })));
    expect(frames).toEqual([
      { ok: true, protocol: PROTOCOL_VERSION, capabilities: { capture: true, listTargets: true } },
    ]);
  });

  it("should serve multiple requests sequentially until EOF", async () => {
    const { frames } = await serve(
      stdinOf(
        frameOf({ type: "hello" }),
        frameOf({ type: "listTargets" }),
        frameOf({ type: "bogus" }),
      ),
    );
    expect(frames.length).toBe(3);
    expect(fieldOf(frames[2], "code")).toBe("unknown_type");
  });

  it("should answer capture by landing the page and returning the workspace-relative path", async () => {
    const { frames, fake } = await serve(
      stdinOf(
        frameOf({
          type: "capture",
          dir: "clips",
          title: "An Article",
          html: "<p>body</p>",
          sourceUrl: "https://example.com/a",
          assets: [
            { path: "a.png", mime: "image/png", bytes: Buffer.from("pngbytes").toString("base64") },
          ],
        }),
      ),
    );
    expect(frames).toEqual([{ ok: true, path: "clips/an-article/index.html" }]);
    expect(
      new TextDecoder().decode(fake.state.files.get(`${WS}/clips/an-article/assets/a.png`)),
    ).toBe("pngbytes");
  });

  it("should refuse an unlisted origin with one error frame then throw", async () => {
    const { frames, thrown } = await serve(stdinOf(), { origin: "chrome-extension://evil/" });
    expect(frames).toEqual([
      { ok: false, code: "unknown_origin", message: expect.any(String) as string },
    ]);
    expect(fieldOf(thrown, "code")).toBe("unknown_origin");
  });

  it("should refuse a missing origin argv the same way", async () => {
    const { frames, thrown } = await serve(stdinOf(), { noOrigin: true });
    expect(fieldOf(frames[0], "code")).toBe("unknown_origin");
    expect(fieldOf(thrown, "code")).toBe("unknown_origin");
  });

  it("should honor the config's dev allowedOrigins override", async () => {
    const devOrigin = "chrome-extension://dddddddddddddddddddddddddddddddd/";
    const { frames } = await serve(stdinOf(frameOf({ type: "hello" })), {
      origin: devOrigin,
      config: configOf({ allowedOrigins: [devOrigin] }),
    });
    expect(fieldOf(frames[0], "ok")).toBe(true);
  });

  it("should answer unknown/garbage messages with unknown_type and keep serving", async () => {
    const { frames } = await serve(
      stdinOf(
        frameOf(42),
        frameOf([]),
        frameOf(null),
        frameOf("text"),
        frameOf({}),
        frameOf({ type: 7 }),
        frameOf({ type: "x".repeat(500) }),
      ),
    );
    expect(frames.length).toBe(7);
    for (const frame of frames) expect(fieldOf(frame, "code")).toBe("unknown_type");
    const longMessage = String(fieldOf(frames[6], "message"));
    expect(longMessage.length).toBeLessThan(200);
  });

  it("should answer a too-long frame header once and exit", async () => {
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, INBOUND_MAX_BYTES + 1, true);
    const { frames, diagnose } = await serve(stdinOf(header));
    expect(fieldOf(frames[0], "code")).toBe("too_large");
    expect(frames.length).toBe(1);
    expect(diagnose.length).toBe(1);
  });

  it("should answer a mid-header EOF once and exit", async () => {
    const { frames, diagnose } = await serve(stdinOf(new Uint8Array([1, 2])));
    expect(fieldOf(frames[0], "code")).toBe("invalid_payload");
    expect(diagnose.length).toBe(1);
  });

  it("should answer a mid-body EOF once and exit", async () => {
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, 100, true);
    const { frames } = await serve(stdinOf(header, new Uint8Array([123, 125])));
    expect(fieldOf(frames[0], "code")).toBe("invalid_payload");
  });

  it("should answer invalid JSON once and exit", async () => {
    const { frames, diagnose } = await serve(stdinOf(frameOf(null, "not json")));
    expect(fieldOf(frames[0], "code")).toBe("invalid_payload");
    expect(diagnose.length).toBe(1);
  });

  it("should answer a zero-length frame as invalid JSON", async () => {
    const { frames } = await serve(stdinOf(new Uint8Array(4)));
    expect(fieldOf(frames[0], "code")).toBe("invalid_payload");
  });

  it("should propagate a non-transport stdin failure during the header read", async () => {
    const { thrown, frames } = await serve({
      [Symbol.asyncIterator]: () => ({
        next: (): Promise<IteratorResult<Uint8Array>> => Promise.reject(new Error("stdin died")),
      }),
    });
    expect(frames).toEqual([]);
    expect(String(thrown)).toContain("stdin died");
  });

  it("should propagate a non-transport stdin failure during the payload read", async () => {
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, 50, true);
    const { thrown, frames } = await serve({
      async *[Symbol.asyncIterator]() {
        yield header;
        await Promise.resolve();
        throw new Error("stdin died mid-frame");
      },
    });
    expect(frames).toEqual([]);
    expect(String(thrown)).toContain("stdin died mid-frame");
  });
});

describe("serveHost · capture field validation", () => {
  const captureOf = (over: Record<string, unknown>): Uint8Array =>
    frameOf({ type: "capture", html: "<p>x</p>", ...over });

  it("should refuse a capture whose html is missing or non-string", async () => {
    const { frames } = await serve(stdinOf(captureOf({ html: 7 }), frameOf({ type: "capture" })));
    expect(fieldOf(frames[0], "code")).toBe("invalid_payload");
    expect(fieldOf(frames[1], "code")).toBe("invalid_payload");
  });

  it("should refuse non-string workspace/dir/title/sourceUrl and non-array assets", async () => {
    const { frames } = await serve(
      stdinOf(
        captureOf({ workspace: 3 }),
        captureOf({ dir: 3 }),
        captureOf({ title: 3 }),
        captureOf({ sourceUrl: 3 }),
        captureOf({ assets: "nope" }),
      ),
    );
    for (const frame of frames) expect(fieldOf(frame, "code")).toBe("invalid_payload");
  });

  it("should refuse malformed asset entries and accept a good one after", async () => {
    const { frames } = await serve(
      stdinOf(
        captureOf({ assets: [7] }),
        captureOf({ assets: [{ path: 7, bytes: "eA==" }] }),
        captureOf({ assets: [{ path: "a", mime: 7, bytes: "eA==" }] }),
        captureOf({ assets: [{ path: "a", bytes: 7 }] }),
        captureOf({ assets: [{ path: "a", bytes: "!!!" }] }),
        captureOf({ assets: [{ path: "a", bytes: "eA==" }] }),
      ),
    );
    expect(frames.map((f) => fieldOf(f, "code"))).toEqual([
      "invalid_payload",
      "invalid_payload",
      "invalid_payload",
      "invalid_payload",
      "invalid_payload",
      undefined,
    ]);
  });

  it("should refuse an unregistered workspace id or path", async () => {
    const { frames } = await serve(
      stdinOf(captureOf({ workspace: "nope" }), captureOf({ workspace: "/elsewhere" })),
    );
    for (const frame of frames) expect(fieldOf(frame, "code")).toBe("not_configured");
  });

  it("should resolve a workspace by id and by registered path; '' picks the default", async () => {
    const { frames } = await serve(
      stdinOf(
        captureOf({ workspace: "lib", title: "A", dir: "a" }),
        captureOf({ workspace: WS, title: "B", dir: "b" }),
        captureOf({ workspace: "", title: "C", dir: "c" }),
      ),
    );
    expect(frames.map((f) => fieldOf(f, "ok"))).toEqual([true, true, true]);
  });

  it("should pass a writeCapture refusal through with its code and a redacted message", async () => {
    const { frames } = await serve(stdinOf(captureOf({ dir: "../secret" })));
    expect(fieldOf(frames[0], "code")).toBe("invalid_input");
    expect(String(fieldOf(frames[0], "message"))).not.toContain(WS);
  });

  it("should echo the typed dir spelling on a lexical refusal — never a resolved path", async () => {
    const { frames } = await serve(stdinOf(captureOf({ dir: "/outside/abs" })));
    expect(fieldOf(frames[0], "code")).toBe("invalid_input");
    const message = String(fieldOf(frames[0], "message"));
    expect(message).toContain('"/outside/abs"');
    expect(message).not.toContain(WS);
  });

  it("should echo the typed asset path on a lexical refusal", async () => {
    const { frames } = await serve(
      stdinOf(captureOf({ assets: [{ path: "/abs/x.png", bytes: "eA==" }] })),
    );
    expect(fieldOf(frames[0], "code")).toBe("invalid_input");
    const message = String(fieldOf(frames[0], "message"));
    expect(message).toContain('"/abs/x.png"');
    expect(message).not.toContain(WS);
  });

  it("should echo the typed asset path on a duplicate refusal", async () => {
    const { frames } = await serve(
      stdinOf(
        captureOf({
          assets: [
            { path: "dup.png", bytes: "eA==" },
            { path: "dup.png", bytes: "eA==" },
          ],
        }),
      ),
    );
    expect(fieldOf(frames[0], "code")).toBe("invalid_input");
    expect(String(fieldOf(frames[0], "message"))).toContain('"dup.png"');
  });

  it("should never leak the escape target realpath when dir is a symlink", async () => {
    const { frames } = await serve(stdinOf(captureOf({ dir: "linked" })), {
      mutate: (fake) => {
        fake.state.links.set(`${WS}/linked`, "/outside");
        fake.state.dirs.add("/outside");
      },
    });
    expect(fieldOf(frames[0], "code")).toBe("path_outside_workspace");
    const message = String(fieldOf(frames[0], "message"));
    expect(message).toContain('"linked"');
    expect(message).not.toContain("/outside");
    expect(message).not.toContain(WS);
  });

  it("should never leak the store path when dir links into .hreader", async () => {
    const { frames } = await serve(stdinOf(captureOf({ dir: "hlinked" })), {
      mutate: (fake) => {
        fake.state.links.set(`${WS}/hlinked`, `${WS}/.hreader`);
        fake.state.dirs.add(`${WS}/.hreader`);
      },
    });
    expect(fieldOf(frames[0], "code")).toBe("path_outside_workspace");
    const message = String(fieldOf(frames[0], "message"));
    expect(message).toContain('"hlinked"');
    expect(message).not.toContain(WS);
  });

  it("should fold a non-HrError internal fault into io_failure", async () => {
    const fake = fakeFs({});
    fake.state.dirs.add(WS);
    const clock = fixedClock(0);
    const out: Uint8Array[] = [];
    await serveHost({
      stdin: stdinOf(frameOf({ type: "capture", html: "<p>x</p>" })),
      stdout: (chunk) => out.push(chunk),
      origin: EXTENSION_ORIGIN,
      config: configOf(),
      deps: depsOf(
        fake.port,
        {
          now: () => {
            throw new Error("clock dead");
          },
        },
        recordingSleep(clock).sleep,
      ),
      roots: [WS],
      diagnose: () => undefined,
    });
    const frames = parseFrames(concatBytes(out));
    expect(frames).toEqual([
      { ok: false, code: "io_failure", message: "内部错误（详情见宿主 stderr）" },
    ]);
  });
});

describe("serveHost · capture workspace root checks", () => {
  const captureOf = (): Uint8Array =>
    frameOf({ type: "capture", workspace: "lib", dir: "", title: "t", html: "<p>x</p>" });

  it("should refuse a capture whose registered root became a symlink", async () => {
    const { frames } = await serve(stdinOf(captureOf()), {
      mutate: (fake) => {
        fake.state.dirs.delete(WS);
        fake.state.dirs.add("/outside");
        fake.state.links.set(WS, "/outside");
      },
    });
    expect(fieldOf(frames[0], "code")).toBe("not_configured");
  });

  it("should refuse a capture whose registered root became a file or vanished", async () => {
    const { frames } = await serve(stdinOf(captureOf()), {
      mutate: (fake) => {
        fake.state.dirs.delete(WS);
        fake.state.files.set(WS, new Uint8Array([120]));
      },
    });
    expect(fieldOf(frames[0], "code")).toBe("not_configured");

    const gone = await serve(stdinOf(captureOf()), {
      mutate: (fake) => {
        fake.state.dirs.delete(WS);
      },
    });
    expect(fieldOf(gone.frames[0], "code")).toBe("not_configured");
  });

  it("should refuse a capture when the root's stat or realpath cannot be read", async () => {
    const { frames } = await serve(stdinOf(captureOf()), {
      mutate: (fake) => {
        fake.fail("lstat", systemError("EIO"), (path) => path === WS);
      },
    });
    expect(fieldOf(frames[0], "code")).toBe("not_configured");

    const realFail = await serve(stdinOf(captureOf()), {
      mutate: (fake) => {
        fake.fail("realpath", systemError("EIO"), (path) => path === WS);
      },
    });
    expect(fieldOf(realFail.frames[0], "code")).toBe("not_configured");
  });

  it("should refuse a capture when the registered realpath drifted", async () => {
    const { frames } = await serve(stdinOf(captureOf()), {
      config: configOf({
        workspaces: [{ id: "lib", path: WS, realPath: "/elsewhere", label: "lib" }],
      }),
    });
    expect(fieldOf(frames[0], "code")).toBe("not_configured");
  });

  it("should still capture when the root stayed a real directory", async () => {
    const { frames } = await serve(stdinOf(captureOf()));
    expect(fieldOf(frames[0], "ok")).toBe(true);
  });
});

describe("serveHost · silent EOF edges", () => {
  it("should answer a header followed by a clean EOF with one error frame and exit", async () => {
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, 50, true);
    const { frames, thrown } = await serve(stdinOf(header));
    expect(fieldOf(frames[0], "code")).toBe("invalid_payload");
    expect(frames.length).toBe(1);
    expect(thrown).toBeUndefined();
  });
});

describe("writeFrame", () => {
  it("should substitute a compact refusal when the reply exceeds the outbound cap", () => {
    const out: Uint8Array[] = [];
    writeFrame((chunk) => out.push(chunk), { blob: "x".repeat(OUTBOUND_MAX_BYTES) });
    const frames = parseFrames(concatBytes(out));
    expect(frames.length).toBe(1);
    expect(fieldOf(frames[0], "ok")).toBe(false);
    expect(fieldOf(frames[0], "code")).toBe("too_large");
    expect(concatBytes(out).byteLength).toBeLessThanOrEqual(4 + OUTBOUND_MAX_BYTES);
  });

  it("should emit normal replies verbatim", () => {
    const out: Uint8Array[] = [];
    writeFrame((chunk) => out.push(chunk), errorReply("x", "m"));
    expect(parseFrames(concatBytes(out))).toEqual([{ ok: false, code: "x", message: "m" }]);
  });
});

describe("listTargets via protocol", () => {
  it("should list dirs depth-capped and skip files, links and store dirs", async () => {
    const fake = fakeFs({});
    fake.state.dirs.add(WS);
    for (const dir of [
      `${WS}/a`,
      `${WS}/a/b`,
      `${WS}/a/b/c`,
      `${WS}/a/b/c/d`,
      `${WS}/.hreader`,
      `${WS}/.git`,
      `${WS}/node_modules`,
      `${WS}/z`,
    ]) {
      fake.state.dirs.add(dir);
    }
    fake.state.files.set(`${WS}/plain.txt`, bytes("x"));
    fake.state.links.set(`${WS}/linked`, "/elsewhere");
    const out: Uint8Array[] = [];
    const clock = fixedClock(0);
    await serveHost({
      stdin: stdinOf(frameOf({ type: "listTargets" })),
      stdout: (chunk) => out.push(chunk),
      origin: EXTENSION_ORIGIN,
      config: configOf(),
      deps: depsOf(fake.port, clock.clock, recordingSleep(clock).sleep),
      roots: [WS],
      diagnose: () => undefined,
    });
    const reply = parseFrames(concatBytes(out))[0];
    const dirs = fieldOf(reply, "workspaces");
    const names = JSON.stringify(dirs);
    expect(names).toContain('"a"');
    expect(names).toContain('"c"');
    expect(names).not.toContain('"d"');
    expect(names).not.toContain(".hreader");
    expect(names).not.toContain(".git");
    expect(names).not.toContain("node_modules");
    expect(names).not.toContain("linked");
    expect(names).not.toContain("plain.txt");
  });

  it("should flag selectable on the tree and round-trip a CJK capture dir", async () => {
    const fake = fakeFs({});
    fake.state.dirs.add(WS);
    fake.state.dirs.add(`${WS}/论文`);
    fake.state.dirs.add(`${WS}/a.b`);
    const out: Uint8Array[] = [];
    const clock = fixedClock(0);
    await serveHost({
      stdin: stdinOf(
        frameOf({ type: "listTargets" }),
        frameOf({
          type: "capture",
          dir: "论文",
          title: "深度学习 入门：第 1 章",
          html: "<p>学</p>",
        }),
        frameOf({ type: "capture", dir: "a.b", title: "X", html: "<p>x</p>" }),
      ),
      stdout: (chunk) => out.push(chunk),
      origin: EXTENSION_ORIGIN,
      config: configOf(),
      deps: depsOf(fake.port, clock.clock, recordingSleep(clock).sleep),
      roots: [WS],
      diagnose: () => undefined,
    });
    const frames = parseFrames(concatBytes(out));
    const workspaces = listOf(fieldOf(frames[0], "workspaces"));
    const names = JSON.stringify(fieldOf(workspaces[0], "dirs"));
    expect(names).toContain('"selectable":true');
    expect(names).toContain('"selectable":false');
    expect(frames[1]).toEqual({
      ok: true,
      path: "论文/深度学习-入门-第-1-章/index.html",
    });
    expect(fieldOf(frames[2], "code")).toBe("invalid_input");
    expect(fake.state.files.has(`${WS}/论文/深度学习-入门-第-1-章/index.html`)).toBe(true);
  });
});
