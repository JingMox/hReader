// Store-change events end-to-end: a real `hr serve` daemon with a real SSE client,
// while `.hreader/meta.json` and `.hreader/annotations/` are written by other
// processes — the `hr` CLI binary and the `hreader-mcp` stdio server. Every real
// content change delivers exactly one frame; no-change writes and the daemon's own
// echoes deliver none. "Exactly one" is proven by ordering markers (a write to a
// different doc whose frame must come next), never by sleeps.

import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, test } from "vitest";

import { assert, assertEq } from "../harness/check.ts";
import { dataOf, docPath, hr } from "../harness/cli.ts";
import { sandbox, type TestHome } from "../harness/env.ts";
import { connect, docApi, type Api, type SseEvent, type SseStream } from "../harness/http.ts";
import { startMcp, toolJson, type McpClient } from "../harness/mcp.ts";
import { killAllTracked } from "../harness/proc.ts";
import { startServe, type Daemon } from "../harness/serve.ts";

const DOC = "live-doc.html";
const MARKER = "marker-doc.html";
const BODY = `<!doctype html><html><body><div><p>first paragraph</p><p>second paragraph</p></div></body></html>`;

const meta = (ws: string, file: string, tag: string) =>
  hr(["meta", file, "--workspace", ws, "--tag", tag, "--json"], { cwd: ws });

/** The next frame of `type` must belong to `docId`: an early duplicate for another doc would land here first. */
const nextFor = async (sse: SseStream, type: string, docId: string): Promise<SseEvent> => {
  const event = await sse.next(type);
  assert(event !== undefined, `${type} frame for ${docId} never arrived`);
  assertEq(event.data["docId"], docId, `${type} frame docId`);
  return event;
};

/** Any queued or in-flight duplicate must surface inside this window (debounce + reconcile ≪ 1.5s). */
const expectNoMore = async (sse: SseStream, type: string): Promise<void> => {
  const late = await sse.next(type, 1500);
  assert(late === undefined, `duplicate ${type} frame arrived: ${JSON.stringify(late)}`);
};

describe("store change events", () => {
  let home: TestHome;
  let daemon: Daemon;
  let api: Api;
  let mcp: McpClient;
  let sse: SseStream;

  beforeAll(async () => {
    home = sandbox("store-events");
    await writeFile(docPath(home.ws, DOC), BODY, "utf8");
    await writeFile(docPath(home.ws, MARKER), BODY, "utf8");
    daemon = await startServe({ file: DOC, workspace: home.ws, home: home.home });
    api = await connect(daemon.port, daemon.token);
    sse = await api.openSse();
    assert((await sse.next("ready")) !== undefined, "SSE ready frame never arrived");
    mcp = await startMcp(home.ws);
  });

  afterAll(async () => {
    sse.close();
    await mcp.close();
    await daemon.stop();
    await killAllTracked();
    home.cleanup();
  });

  test("should deliver exactly one doc.meta frame for hr meta in another process", async () => {
    const written = await meta(home.ws, DOC, "外写一");
    assertEq(written.code, 0, "hr meta exit code");
    await nextFor(sse, "doc.meta", DOC);
    // Marker: a different doc's frame orders every earlier publish.
    assertEq((await meta(home.ws, MARKER, "标记")).code, 0, "marker write exit code");
    await nextFor(sse, "doc.meta", MARKER);
    await expectNoMore(sse, "doc.meta");
  });

  test("should deliver no frame for hr meta that changes nothing", async () => {
    const again = await meta(home.ws, DOC, "外写一");
    assertEq(again.code, 0, "hr meta no-op exit code");
    assertEq(dataOf(again, "no-op meta write")["changed"], false, "no-op changed flag");
    assertEq((await meta(home.ws, MARKER, "标记二")).code, 0, "marker write exit code");
    await nextFor(sse, "doc.meta", MARKER);
    await expectNoMore(sse, "doc.meta");
  });

  test("should deliver exactly one doc.meta for an HTTP POST meta write even after the watcher sees the file", async () => {
    const posted = await api.postJson(`${docApi(DOC)}/meta`, { addTags: ["http写"] });
    assertEq(posted["changed"], true, "http meta changed flag");
    await nextFor(sse, "doc.meta", DOC);
    // The watcher echoes the HTTP write on disk: the snapshot must collapse it.
    assertEq((await meta(home.ws, MARKER, "标记三")).code, 0, "marker write exit code");
    await nextFor(sse, "doc.meta", MARKER);
    await expectNoMore(sse, "doc.meta");
  });

  test("should deliver exactly three frames for one meta.json rewrite changing three docs", async () => {
    const metaFile = join(home.ws, ".hreader", "meta.json");
    const { readFile } = await import("node:fs/promises");
    const table = JSON.parse(await readFile(metaFile, "utf8")) as {
      docs: Record<string, unknown>;
    };
    // Three docs gain records; DOC and MARKER keep theirs byte-identical.
    table.docs["meta-a.html"] = { tags: ["一改"] };
    table.docs["meta-b.html"] = { tags: ["二改"] };
    table.docs["meta-c.html"] = { tags: ["三改"] };
    await writeFile(metaFile, JSON.stringify(table), "utf8");
    const arrived = new Set<string>();
    for (let index = 0; index < 3; index += 1) {
      const event = await sse.next("doc.meta");
      assert(event !== undefined, "a rewritten doc's doc.meta frame never arrived");
      arrived.add(String(event.data["docId"]));
    }
    assertEq(
      [...arrived].sort().join(","),
      "meta-a.html,meta-b.html,meta-c.html",
      "rewrite frame docIds",
    );
    // Marker: one more appeared doc — anything stale would surface before it.
    table.docs["meta-d.html"] = { tags: ["标记"] };
    await writeFile(metaFile, JSON.stringify(table), "utf8");
    await nextFor(sse, "doc.meta", "meta-d.html");
    await expectNoMore(sse, "doc.meta");
  });

  test("should deliver exactly one doc.annotations frame for hr_resolve_annotation over MCP", async () => {
    const added = await api.postJson(`${docApi(DOC)}/sidecar`, {
      anchor: { exact: "second", prefix: "", suffix: "", start: 15 },
      selector: "body > div > p:nth-of-type(2)",
      note: "待处理一",
    });
    const docAnId = added["id"];
    assert(typeof docAnId === "string", `add reply id: ${JSON.stringify(added)}`);
    await nextFor(sse, "doc.annotations", DOC);
    const marked = await api.postJson(`${docApi(MARKER)}/sidecar`, {
      anchor: { exact: "first", prefix: "", suffix: "", start: 0 },
      selector: "body > div > p:nth-of-type(1)",
      note: "待处理二",
    });
    const markerAnId = marked["id"];
    assert(typeof markerAnId === "string", `marker add id: ${JSON.stringify(marked)}`);
    await nextFor(sse, "doc.annotations", MARKER);

    // The out-of-process sidecar write: the MCP server holds no SSE client.
    const resolved = toolJson(
      await mcp.call("hr_resolve_annotation", { filePath: DOC, annotationId: docAnId }),
      "hr_resolve_annotation",
    );
    assertEq(resolved["source"], "sidecar", "resolve hit the sidecar store");
    await nextFor(sse, "doc.annotations", DOC);
    toolJson(
      await mcp.call("hr_resolve_annotation", { filePath: MARKER, annotationId: markerAnId }),
      "marker hr_resolve_annotation",
    );
    await nextFor(sse, "doc.annotations", MARKER);
    await expectNoMore(sse, "doc.annotations");
  });
});
