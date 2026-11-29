// 这层管：锁的 CAS 防线与 runtime 的守门分支——锁的两处 CAS、无活动文档的库变更、默认文档回落、首次发布。

import type { FileSystem } from "../../src/io/ports";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { nodePatchDeps } from "../../src/io/node-fs";
import { acquireLock } from "../../src/io/lock";
import { resolveTarget } from "../../src/io/paths";
import type { SseEvent } from "../../src/server/contracts";
import { createEventRing } from "../../src/server/event-ring";
import { createHub } from "../../src/server/hub";
import { revisionOf } from "../../src/server/revision";
import type { Runtime } from "../../src/server/runtime";
import { createRuntime } from "../../src/server/runtime";
import { nodeStyleDeps } from "../../src/style";
import { depsOf, fakeFs, fixedClock, recordingSleep } from "../io/harness";
import { requestLike, watcherLike } from "./casts";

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

/** 包一层 fs：`rename` 之后把 `stealPath` 的内容换成别人的 nonce（模拟判定与移走之间被换锁）。 */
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
} => {
  const ring = createEventRing(16);
  return { ring, hub: createHub({ ring, heartbeatMs: 60_000 }) };
};

const waitFor = async (ready: () => boolean, budgetMs = 3000): Promise<void> => {
  const deadline = Date.now() + budgetMs;
  while (!ready() && Date.now() < deadline) {
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
};

describe("lock · 抢锁副本的 CAS 不符", () => {
  it("should drop the moved copy and re-create instead of writing the stale payload back", async () => {
    const fake = fakeFs({ "/ws/a.html": "x", [LOCK]: payloadText("staleaaa", 999_999) });
    const local = fixedClock(NOW);
    const fs = fsWithSwap(fake.port, LOCK, OTHERS);

    const handle = await acquireLock(
      { path: LOCK, timeoutMs: 50 },
      depsOf(fs, local.clock, recordingSleep(local).sleep),
    );

    // 抢锁失败后回主循环：锁位置已被腾空，于是正常创建，写的是自己的 nonce。
    expect(fake.textAt(LOCK)).not.toContain("staleaaa");
    expect(fake.textAt(LOCK)).not.toContain(OTHERS);
    expect([...fake.state.files.keys()].some((path) => path.includes(".steal-"))).toBe(false);
    await handle.release();
  });
});

describe("lock · 取得后被接管", () => {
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

    // 拿到锁之后才发现 nonce 不是自己的：必须抛 locked，而不是把 release 交出去。
    await expect(attempt).rejects.toMatchObject({ code: "locked" });
    expect(reads).toBe(1);
    expect(fake.textAt(LOCK)).not.toContain(OTHERS);
  });
});

describe("runtime · workspace 经符号链接", () => {
  it("should report doc.changed — not library.changed — for the active doc", async () => {
    // 目录监听的事件路径必须按解析后的 workspace 拼：把 workspace 换成一个软链，
    // 事件落到的活跃文档不得被错报成 library.changed（MCP/CLI 的写会因此丢刷新）。
    const realWs = tmp("hr-link-real-");
    writeFileSync(join(realWs, "doc.html"), DOC, "utf8");
    const linkRoot = realpathSync(mkdtempSync(join(tmpdir(), "hr-link-root-")));
    dirs.push(linkRoot);
    const linkWs = join(linkRoot, "ws-link");
    symlinkSync(realWs, linkWs);
    const { ring, hub } = ringOf();
    const fires: ((event: string, name: string | undefined) => void)[] = [];
    const runtime = createRuntime(
      { workspace: linkWs, docId: "doc.html", bodyMs: 200 },
      {
        patch: nodePatchDeps,
        style: nodeStyleDeps(linkWs),
        watch: (_dir, onEvent) => {
          fires.push(onEvent);
          return watcherLike();
        },
      },
      hub,
    );
    try {
      // 整目录监听与启动即挂的文件级监听共两路：都就绪（与挂载次序无关）再发事件。
      // 没修错路由时目录监听的事件路径拼的是软链路径，active.realPath 对不上 →
      // library.changed 与 doc.changed 并存；修好后两路都归 doc.changed（sha 去重剩一条）。
      await waitFor(() => fires.length >= 2);
      await runtime.remember("doc.html");
      writeFileSync(join(realWs, "doc.html"), DOC.replace("一", "二"), "utf8");
      for (const fire of fires) fire("change", "doc.html");
      await waitFor(() => ring.since(0).events.length > 0);
      const events = ring.since(0).events;
      const types = events.map((event) => event.type);
      expect(types).toContain("doc.changed");
      expect(types).not.toContain("library.changed");
      // docId 走 target.relative：软链 workspace 也不得漏成 ../private/... 前缀。
      expect(JSON.stringify(events[0]?.payload)).toContain('"docId":"doc.html"');
    } finally {
      runtime.close();
      hub.close();
    }
  });
});

describe("runtime · 活跃文档加载失败", () => {
  it("should publish doc.error when changed bytes read fine but fail to load", async () => {
    // readFile 成功 ≠ 加载成功：字节换成非法 UTF-8，load 必拒 → doc.error。
    const workspace = tmp("hr-loaderr-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const { ring, hub } = ringOf();
    const fires: ((event: string, name: string | undefined) => void)[] = [];
    const runtime = createRuntime(
      { workspace, docId: "doc.html", bodyMs: 200 },
      {
        patch: nodePatchDeps,
        style: nodeStyleDeps(workspace),
        watch: (_dir, onEvent) => {
          fires.push(onEvent);
          return watcherLike();
        },
      },
      hub,
    );
    try {
      await waitFor(() => fires.length > 0);
      await runtime.remember("doc.html");
      writeFileSync(join(workspace, "doc.html"), Buffer.from([0x61, 0xff, 0xfe, 0x62]));
      for (const fire of fires) fire("change", "doc.html");
      await waitFor(() => ring.since(0).events.length > 0);
      const types = ring.since(0).events.map((event) => event.type);
      expect(types).toContain("doc.error");
      expect(types).not.toContain("doc.changed");
    } finally {
      runtime.close();
      hub.close();
    }
  });
});

describe("runtime · 在途事件与并写竞争", () => {
  it("should dedupe at publish time when state.revision already moved to the same sha", async () => {
    // fs 事件的 sha 闸过了 ≠ 发布时还该发：闸门与发布之间 state.revision 被 noteWrite
    // 推到同一 sha 的话，publishChanged 末道去重必须短路（两条 in-flight 事件同字节同理）。
    const workspace = tmp("hr-inflight-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");
    const { ring, hub } = ringOf();
    const fires: ((event: string, name: string | undefined) => void)[] = [];
    // 闸门：arm 后第 2 次 readFile（load 内部那次）挂住，给 noteWrite 留出插队窗口。
    let held: (() => void) | undefined;
    let armed = false;
    let reads = 0;
    const patch = {
      ...nodePatchDeps,
      fs: {
        ...nodePatchDeps.fs,
        readFile: async (path: string) => {
          const bytes = await nodePatchDeps.fs.readFile(path);
          if (armed) {
            reads += 1;
            if (reads === 2)
              await new Promise<void>((resolve) => {
                held = resolve;
              });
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
        watch: (_dir, onEvent) => {
          fires.push(onEvent);
          return watcherLike();
        },
      },
      hub,
    );
    try {
      await waitFor(() => fires.length > 0);
      const target = await runtime.remember("doc.html");
      const after = DOC.replace("一", "二");
      writeFileSync(join(workspace, "doc.html"), after, "utf8");
      armed = true;
      for (const fire of fires) fire("change", "doc.html");
      await waitFor(() => held !== undefined);
      runtime.noteWrite({
        reply: { status: 200, headers: {}, body: "" },
        target,
        revision: revisionOf(new TextEncoder().encode(after)),
        changed: true,
        changedNodes: [],
      });
      held?.();
      await waitFor(() => ring.since(0).events.length > 0);
      const types = ring.since(0).events.map((event) => event.type);
      // 只有 noteWrite 那一条：fs 在途事件在 publish 处被同-sha 去重，不补发第二条。
      expect(types.filter((type) => type === "doc.changed")).toHaveLength(1);
    } finally {
      runtime.close();
      hub.close();
    }
  });
});

describe("runtime · 没有活动文档时的库变更", () => {
  it("should publish library.changed and never doc.changed before any document is opened", async () => {
    const workspace = tmp("hr-nodoc-ws-");
    writeFileSync(join(workspace, "loose.html"), DOC, "utf8");
    const { ring, hub } = ringOf();
    const fires: ((event: string, name: string | undefined) => void)[] = [];
    const runtime = createRuntime(
      { workspace, docId: "doc.html", bodyMs: 200 },
      {
        patch: nodePatchDeps,
        style: nodeStyleDeps(workspace),
        watch: (_dir, onEvent) => {
          fires.push(onEvent);
          return watcherLike();
        },
      },
      hub,
    );

    try {
      // The directory watcher attaches after realpath resolution: wait for the attach (an emit captured in fires) before firing.
      await waitFor(() => fires.length > 0);
      for (const fire of fires) fire("change", "loose.html"); // 不调用 remember：active 仍是 undefined。
      await waitFor(() => ring.since(0).events.length > 0);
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

describe("runtime · 路由没带 docId 参数时回落默认文档", () => {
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
  const { ring, hub } = ringOf();
  const fires: ((event: string, name: string | undefined) => void)[] = [];
  // 第一次 readFile 失败：noteWrite 的 modelOfPath 建不出模型 → state.load 保持 undefined。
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
      watch: (_dir, onEvent) => {
        fires.push(onEvent);
        return watcherLike();
      },
    },
    hub,
  );
  try {
    return await publishFirstChange(runtime, workspace, ring, (name) => {
      for (const fire of fires) fire("change", name);
    });
  } finally {
    runtime.close();
    hub.close();
  }
};

const publishFirstChange = async (
  runtime: Runtime,
  workspace: string,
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
  await waitFor(() => ring.since(0).events.filter((e) => e.type === "doc.changed").length >= 2);
  return ring.since(0).events;
};

describe("runtime · 第一次发布（previous 还没有模型）", () => {
  it("should use the empty changedNodes when the first publish has no previous model", async () => {
    const workspace = tmp("hr-first-ws-");
    writeFileSync(join(workspace, "doc.html"), DOC, "utf8");

    const changed = (await firstPublishEvents(workspace)).filter(
      (event) => event.type === "doc.changed",
    );

    expect(changed.length).toBeGreaterThanOrEqual(2);
    const payload = JSON.stringify(changed[changed.length - 1]?.payload);
    expect(payload).toContain('"changedNodes":[]');
    // 真 sha 前缀 ≠ noteWrite 的假 "000…"：证明这条是 publishChanged 发的，而不是自写回声。
    expect(payload).not.toContain('"revision":"0000000000000000"');
  });
});
