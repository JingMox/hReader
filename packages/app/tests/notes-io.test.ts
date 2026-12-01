// Annotation write requests and the optimistic card: pure wiring (injected IO), no DOM.
// The degraded diff is computed server-side, the browser only renders chunks — see `notes-widgets.test.ts`.

import { describe, expect, it } from "vitest";

import type { AppIo } from "../src/io.ts";
import { optimisticCardOf } from "../src/notes.ts";
import { revertOf, submitAnnotationOf } from "../src/wiring.ts";
import { guardedOf } from "./support/guarded.ts";

interface Call {
  readonly path: string;
  readonly body: Readonly<Record<string, unknown>>;
  readonly guard: (value: unknown) => boolean;
}

const ioOf = (post?: AppIo["post"]): AppIo => ({
  text: () => Promise.resolve(""),
  // These two cases only take write requests: a read call here means the wiring is wrong.
  json: (path) => Promise.reject(new Error(`${path} must not be read`)),
  ...(post === undefined ? {} : { post }),
});

const capturingPost = (): { post: AppIo["post"]; calls: Call[] } => {
  const calls: Call[] = [];
  const post: AppIo["post"] = <T>(
    path: string,
    body: Readonly<Record<string, unknown>>,
    guard: (value: unknown) => value is T,
  ) => {
    calls.push({ path, body, guard });
    return Promise.resolve(guardedOf({ revision: "r1" }, guard));
  };
  return { post, calls };
};

describe("write-request wiring · undo", () => {
  it("should POST one undo with an encoded docId and the revision guard", async () => {
    const { post, calls } = capturingPost();
    const io = ioOf(post);

    await expect(revertOf(io, "a b.html")).resolves.toEqual({ revision: "r1" });

    expect(calls.map((call) => call.path)).toEqual(["/api/doc/a%20b.html/undo"]);
    expect(calls[0]?.body).toEqual({});
    expect(typeof calls[0]?.guard).toBe("function");
  });

  it("should only accept an object with a string revision through the guard", async () => {
    const { post, calls } = capturingPost();
    const io = ioOf(post);
    await revertOf(io, "d");
    const guard = calls[0]?.guard;
    if (guard === undefined) throw new Error("guard not captured");

    expect(guard({ revision: "r1" })).toBe(true);
    expect(guard({ revision: 1 })).toBe(false);
    expect(guard({})).toBe(false);
    expect(guard(null)).toBe(false);
    expect(guard("r1")).toBe(false);
  });

  it("should throw a clear error when IO has no post", async () => {
    await expect(revertOf(ioOf(), "d")).rejects.toThrow("未实现写请求");
  });
});

describe("write-request wiring · annotations", () => {
  it("should POST the note body to the annotations route", async () => {
    const { post, calls } = capturingPost();
    const io = ioOf(post);

    await submitAnnotationOf(io, "a b.html", { note: "x" });

    expect(calls.map((call) => call.path)).toEqual(["/api/doc/a%20b.html/annotations"]);
    expect(calls[0]?.body).toEqual({ note: "x" });
    expect(typeof calls[0]?.guard).toBe("function");
  });

  it("should throw a clear error when IO has no post", async () => {
    await expect(submitAnnotationOf(ioOf(), "d", {})).rejects.toThrow("未实现写请求");
  });
});

describe("optimisticCardOf", () => {
  it("should namespace the optimistic id by seq", () => {
    const card = optimisticCardOf(
      { nodeId: "hr-a", anchor: { exact: "x", prefix: "", suffix: "", start: 0 } },
      "n",
      7,
    );

    expect(card).toEqual({
      id: "tmp-7",
      nodeId: "hr-a",
      note: "n",
      status: "pending",
      optimistic: true,
    });
  });
});
