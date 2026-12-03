// This layer covers `widgets/annotate`: the banner toggle state machine
// (mint → sandbox before src), message intake guards (source/origin/parse),
// popover modes (edit/hint), save → POST sidecar, the D55 panel wiring
// (open → select, enter/exit → open/close, render on refresh),
// SSE/doc.changed refresh, and the destroy path. Everything is driven through
// the fake Host, so the call sequence itself is the assertion.

import { describe, expect, it } from "vitest";

import { NOTE_LIMIT, type SidecarEntry } from "../src/annotate-proto.ts";
import {
  mountAnnotate,
  type AnnPanelIo,
  type AnnotateDeps,
  type AnnotateEnv,
  type AnnotateIo,
  type IncomingMessage,
} from "../src/widgets/annotate.ts";
import { COPY } from "../src/widgets/copy.ts";
import { createFakeHost } from "./support/fake-host.ts";

const PARENT = "#hr-foreign";
const BTN = `${PARENT} #hr-annotate-btn`;
const POP = `${PARENT} #hr-annotate-pop`;
const DRAFT = `${PARENT} #hr-annotate-draft`;
const SAVE = `${PARENT} #hr-annotate-save`;
const CANCEL = `${PARENT} #hr-annotate-cancel`;
const HINT = `${PARENT} #hr-annotate-hint`;
const ANN_PANEL = `${PARENT} #hr-ann-panel`;
const ANN_PENDING = `${PARENT} #hr-ann-pending`;

const FRAME_WIN = { frame: true };

const SELECTION = {
  type: "hr-annotator/selection",
  version: 1,
  anchor: { exact: "mundo", prefix: "hola ", suffix: " tail", start: 5 },
  selector: "body > p > b",
  rect: { x: 20, y: 50, w: 40, h: 10 },
};

const PAINT_OK: SidecarEntry = {
  id: "a1",
  status: "pending",
  note: "nota uno",
  exact: "mundo",
  author: "user",
  createdAt: "2024-05-01T10:00:00Z",
  replies: [],
  relocation: { ok: true, start: 5, end: 10 },
};
const PAINT_GONE: SidecarEntry = {
  id: "a2",
  status: "resolved",
  note: "nota dos",
  exact: "otro",
  author: "user",
  createdAt: "2024-05-01T10:00:00Z",
  replies: [],
  relocation: { ok: false, start: 0, end: 0, reason: "anchor_lost" },
};

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const deferred = <T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (cause: unknown) => void;
} => {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

interface Rig {
  readonly deps: AnnotateDeps;
  readonly fake: ReturnType<typeof createFakeHost>;
  readonly posted: Record<string, unknown>[];
  readonly frameCalls: string[];
  readonly errors: unknown[];
  readonly mintCalls: () => number;
  readonly listCalls: () => number;
  readonly added: Record<string, unknown>[];
  readonly send: (data: unknown, over?: Partial<IncomingMessage>) => void;
  /** Deliver the annotator's hello from the frame's window (passes the source+origin+parse guard). */
  readonly hello: () => void;
  readonly offs: string[];
  /** Every `schedule` call records {ms, run}; tests fire entries by hand — a cancelled entry's run() is a no-op. */
  readonly timers: { readonly ms: number; readonly run: () => void; dead: boolean }[];
}

const rigOf = (
  over: {
    readonly mint?: () => Promise<string>;
    readonly list?: () => Promise<readonly SidecarEntry[]>;
    readonly add?: AnnotateIo["add"];
    readonly frameRect?: AnnotateEnv["frameRect"];
    /** true = mount the D55 panel with a no-op write io (card ops covered in ann-panel.test.ts). */
    readonly panel?: boolean;
  } = {},
): Rig => {
  const fake = createFakeHost();
  const posted: Record<string, unknown>[] = [];
  const frameCalls: string[] = [];
  const errors: unknown[] = [];
  const added: Record<string, unknown>[] = [];
  const offs: string[] = [];
  let mintCalls = 0;
  let listCalls = 0;
  let handler: ((message: IncomingMessage) => void) | undefined;
  const timers: { ms: number; run: () => void; dead: boolean }[] = [];
  const env: AnnotateEnv = {
    onMessage: (fn) => {
      handler = fn;
      return () => {
        offs.push("message");
      };
    },
    frameWindow: () => FRAME_WIN,
    postToFrame: (message) => {
      posted.push({ ...message });
    },
    frameRect: over.frameRect ?? (() => ({ x: 100, y: 50, width: 800, height: 600 })),
    viewport: () => ({ width: 1024, height: 768 }),
  };
  const io: AnnotateIo = {
    mint: () => {
      mintCalls += 1;
      return over.mint?.() ?? Promise.resolve("/f/cap/frame?annotate=tok");
    },
    list: () => {
      listCalls += 1;
      return over.list?.() ?? Promise.resolve([PAINT_OK, PAINT_GONE]);
    },
    add: (body) => {
      added.push(body);
      return over.add?.(body) ?? Promise.resolve();
    },
  };
  const deps: AnnotateDeps = {
    host: fake.host,
    parent: PARENT,
    io,
    env,
    frame: {
      setSandbox: (value) => {
        frameCalls.push(`sandbox:${value}`);
      },
      navigate: (src) => {
        frameCalls.push(`nav:${src}`);
      },
    },
    sandboxOff: () => "",
    docSrc: () => "/f/cap/doc.html",
    onError: (cause) => {
      errors.push(cause);
    },
    schedule: (ms, run) => {
      const timer = {
        ms,
        dead: false,
        run: () => {
          if (!timer.dead) run();
        },
      };
      timers.push(timer);
      return () => {
        timer.dead = true;
      };
    },
    ...(over.panel === true
      ? {
          panel: {
            io: {
              resolve: () => Promise.resolve(),
              reopen: () => Promise.resolve(),
              reply: () => Promise.resolve(),
              remove: () => Promise.resolve(),
            } satisfies AnnPanelIo,
          },
        }
      : {}),
  };
  return {
    deps,
    fake,
    posted,
    frameCalls,
    errors,
    added,
    offs,
    mintCalls: () => mintCalls,
    listCalls: () => listCalls,
    timers,
    send: (data, messageOver = {}) => {
      handler?.({ source: FRAME_WIN, origin: "null", data, ...messageOver });
    },
    hello: () => {
      handler?.({
        source: FRAME_WIN,
        origin: "null",
        data: { type: "hr-annotator/hello", version: 1 },
      });
    },
  };
};

const enterActive = async (rig: Rig): Promise<void> => {
  rig.fake.fire(BTN, "click", {});
  await tick();
};

const attrsOf = (rig: Rig, selector: string, name: string): readonly string[] =>
  rig.fake.calls
    .filter((c) => c.op === "attr" && c.args[0] === selector && c.args[1] === name)
    .map((c) => c.args[2] ?? "");

describe("annotate widget · toggle", () => {
  it("should show the button only for foreign docs and reflect the active state", async () => {
    const rig = rigOf();
    const handle = mountAnnotate(rig.deps);
    handle.repaint("foreign");
    expect(attrsOf(rig, BTN, "hidden")).toContain("<removed>");
    expect(attrsOf(rig, BTN, "data-on").at(-1)).toBe("false");
    expect(attrsOf(rig, BTN, "title").at(-1)).toBe(COPY.annotateTitle);
    expect(attrsOf(rig, BTN, "aria-pressed").at(-1)).toBe("false");

    handle.repaint("normalizable");
    expect(attrsOf(rig, BTN, "hidden").at(-1)).toBe("");

    await enterActive(rig);
    expect(attrsOf(rig, BTN, "data-on").at(-1)).toBe("true");
    expect(attrsOf(rig, BTN, "aria-pressed").at(-1)).toBe("true");
    expect(attrsOf(rig, BTN, "title").at(-1)).toBe(COPY.annotateExit);
    expect(
      rig.fake.calls.some(
        (c) => c.op === "text" && c.args[0] === BTN && c.args[1] === COPY.annotate,
      ),
    ).toBe(true);
    expect(handle.isActive()).toBe(true);
  });

  it("should set the sandbox before navigating and exit back to the doc URL", async () => {
    const rig = rigOf();
    const handle = mountAnnotate(rig.deps);
    handle.repaint("foreign");
    await enterActive(rig);
    expect(rig.frameCalls).toEqual(["sandbox:allow-scripts", "nav:/f/cap/frame?annotate=tok"]);

    rig.fake.fire(BTN, "click", {});
    expect(rig.frameCalls.slice(2)).toEqual(["sandbox:", "nav:/f/cap/doc.html"]);
    expect(handle.isActive()).toBe(false);
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
    // The toggle repaints back to its idle face on exit.
    expect(attrsOf(rig, BTN, "data-on").at(-1)).toBe("false");
    expect(attrsOf(rig, BTN, "title").at(-1)).toBe(COPY.annotateTitle);
  });

  it("should ignore the toggle while a mint is pending and report mint failures", async () => {
    const gate = deferred<string>();
    let n = 0;
    const rig = rigOf({
      mint: () => (++n === 1 ? gate.promise : Promise.resolve("/f/cap/frame?annotate=t2")),
    });
    mountAnnotate(rig.deps);
    rig.fake.fire(BTN, "click", {});
    rig.fake.fire(BTN, "click", {}); // still pending → no second mint
    expect(rig.mintCalls()).toBe(1);
    gate.reject(new Error("mint denied"));
    await tick();
    expect(rig.errors).toHaveLength(1);
    expect(rig.frameCalls).toHaveLength(0);

    rig.fake.fire(BTN, "click", {});
    gate.resolve("/f/cap/frame?annotate=t2");
    await tick();
    expect(rig.frameCalls).toEqual(["sandbox:allow-scripts", "nav:/f/cap/frame?annotate=t2"]);
  });
});

describe("annotate widget · message intake", () => {
  it("should drop messages from other windows, origins or malformed payloads", async () => {
    const rig = rigOf();
    mountAnnotate(rig.deps);
    await enterActive(rig);

    rig.send({ type: "hr-annotator/hello", version: 1 }, { source: { other: true } });
    rig.send({ type: "hr-annotator/hello", version: 1 }, { origin: "https://evil.example" });
    rig.send({ type: "hr-annotator/nope", version: 1 });
    rig.send("garbage");
    expect(rig.listCalls()).toBe(0);

    rig.hello();
    await tick();
    expect(rig.listCalls()).toBe(1);
  });

  it("should drop everything while inactive", async () => {
    const rig = rigOf();
    mountAnnotate(rig.deps);
    rig.hello();
    await tick();
    expect(rig.listCalls()).toBe(0);
  });

  it("should post highlights for relocated entries only after hello", async () => {
    const rig = rigOf();
    mountAnnotate(rig.deps);
    await enterActive(rig);
    rig.hello();
    await tick();
    expect(rig.posted).toEqual([
      {
        type: "hr-annotator/highlights",
        version: 1,
        items: [{ id: "a1", start: 5, end: 10, status: "pending" }],
      },
    ]);
  });

  it("should surface list failures through onError", async () => {
    const rig = rigOf({ list: () => Promise.reject(new Error("sidecar down")) });
    mountAnnotate(rig.deps);
    await enterActive(rig);
    rig.hello();
    await tick();
    expect(rig.errors).toHaveLength(1);
  });
});

describe("annotate widget · popover", () => {
  const enterWithList = async (rig: Rig): Promise<void> => {
    mountAnnotate(rig.deps);
    await enterActive(rig);
    rig.hello();
    await tick();
  };

  it("should open the editor at the selection rect and hide on cleared", async () => {
    const rig = rigOf();
    await enterWithList(rig);
    rig.send(SELECTION);
    const styles = attrsOf(rig, POP, "style");
    expect(styles.at(-1)).toBe("left:120px;top:116px");
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
    expect(attrsOf(rig, DRAFT, "hidden").at(-1)).toBe("<removed>");
    expect(attrsOf(rig, HINT, "hidden").at(-1)).toBe("");

    rig.send({ type: "hr-annotator/selection-cleared" });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
  });

  it("should keep the popover on cleared while the draft has focus", async () => {
    const rig = rigOf();
    await enterWithList(rig);
    rig.send(SELECTION);
    rig.fake.fire(DRAFT, "focus", {});
    rig.send({ type: "hr-annotator/selection-cleared" });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
    rig.fake.fire(DRAFT, "blur", {});
    rig.send({ type: "hr-annotator/selection-cleared" });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
  });

  it("should ignore a selection message emitted before the popover was dismissed", async () => {
    // postMessage delivery is asynchronous: the drag emits a stream of distinct
    // partials plus the final selection, and any of them can land after the
    // cancel and re-show the popover the user just closed. The annotator stamps
    // each emit with the gesture counter; the whole dismissed gesture's
    // stragglers — not just the last delivered one — are stale.
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ ...SELECTION, g: 1 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
    rig.fake.fire(CANCEL, "click", {});
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
    rig.send({
      ...SELECTION,
      anchor: { ...SELECTION.anchor, exact: "mundo ampliado" },
      g: 1,
    });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
  });

  it("should reopen the popover on a selection emitted after the dismiss", async () => {
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ ...SELECTION, g: 1 });
    rig.fake.fire(CANCEL, "click", {});
    rig.send({ ...SELECTION, g: 2 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
  });

  it("should still honor a selection without a gesture stamp", async () => {
    // Forged messages carry no stamp (accepted risk D13): they must keep
    // working — staleness tracking can only apply to stamped emitters.
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ ...SELECTION, g: 1 });
    rig.fake.fire(CANCEL, "click", {});
    rig.send(SELECTION);
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
  });

  it("should not let a stale cleared erase the pending selection", async () => {
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ ...SELECTION, g: 1 });
    rig.fake.fire(CANCEL, "click", {});
    rig.send({ ...SELECTION, g: 2 });
    // The stale cleared must not clear the fresh pending selection.
    rig.send({ type: "hr-annotator/selection-cleared", g: 1 });
    rig.fake.fire(DRAFT, "input", { value: "still pending" });
    rig.fake.fire(SAVE, "click", {});
    await tick();
    expect(rig.added).toHaveLength(1);
  });

  it("should reset the staleness watermark when a new session says hello", async () => {
    // Each annotate mount restarts the gesture counter from 0; the hello that
    // announces the new mount must re-arm tracking or every emit would look
    // stale forever.
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ ...SELECTION, g: 1 });
    rig.fake.fire(CANCEL, "click", {});
    rig.send({ type: "hr-annotator/hello", version: 1 });
    rig.send({ ...SELECTION, g: 1 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
  });

  it("should not let a dismiss before any stamped emit eat the first gesture", async () => {
    // The tracking sentinels sit below every real gesture stamp, so a dismiss
    // that lands before the first stamped post arms the watermark at "nothing
    // seen" and the user's next selection still opens the popover.
    const rig = rigOf();
    mountAnnotate(rig.deps);
    await enterActive(rig);
    rig.send({ type: "hr-annotator/selection-cleared" });
    rig.send({ ...SELECTION, g: 1 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
    rig.send({ type: "hr-annotator/hello", version: 1 });
    rig.send({ type: "hr-annotator/selection-cleared" });
    rig.send({ ...SELECTION, g: 1 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
  });

  it("should drop a too-long hint stamped by the dismissed gesture", async () => {
    // The staleness gate covers every selection-family post: a too-long hint
    // emitted inside the dismissed gesture is just as stale as an anchor.
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ ...SELECTION, g: 1 });
    rig.fake.fire(CANCEL, "click", {});
    rig.send({ type: "hr-annotator/selection-too-long", g: 1 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
    rig.send({ type: "hr-annotator/selection-too-long", g: 2 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
  });

  it("should reopen on a re-select inside the gesture a cleared collapsed", async () => {
    // A mid-gesture collapse emits the protocol cleared — it hides the popover
    // but is not a user dismissal, so it must not arm the watermark: the same
    // gesture's re-drag posts carry that very stamp and must still show.
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ ...SELECTION, g: 1 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
    rig.send({ type: "hr-annotator/selection-cleared", g: 1 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
    rig.send({
      ...SELECTION,
      anchor: { ...SELECTION.anchor, exact: "mundo ampliado" },
      g: 1,
    });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
  });

  it("should not let a forged stamped cleared lock out genuine posts", async () => {
    // A hostile page can stamp any g, but cleared is not a user dismissal — it
    // must never arm the watermark, or one forged post would suppress the whole
    // gesture counter for the rest of the session.
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ type: "hr-annotator/selection-cleared", g: 5 });
    rig.send({ ...SELECTION, g: 1 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
  });

  it("should not let a forged ahead-of-counter stamp suppress genuine posts", async () => {
    // The watermark drops only the dismissed gesture's own stamp: a forged
    // post with a g far ahead of the real counter sets the seen watermark but
    // cannot make later genuine emits look stale — they carry a different g.
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ ...SELECTION, g: 99 });
    rig.fake.fire(CANCEL, "click", {});
    rig.send({ ...SELECTION, g: 2 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
  });

  it("should still drop the dismissed gesture's stragglers by exact stamp", async () => {
    // postMessage from one source is FIFO: once a post of a newer gesture is
    // seen, every straggler of the dismissed one has already been delivered —
    // so dropping only the exact dismissed stamp loses no protection, while
    // posts of the older gesture that precede it are still caught.
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ ...SELECTION, g: 1 });
    rig.fake.fire(CANCEL, "click", {});
    rig.send({
      ...SELECTION,
      anchor: { ...SELECTION.anchor, exact: "mundo ampliado" },
      g: 1,
    });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
    rig.send({ type: "hr-annotator/selection-cleared", g: 1 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
  });

  it("should keep a replay of gesture 0 hidden after a dismissal", async () => {
    // Gesture 0 is a real stamp: pre-first-press emits carry it. A sentinel one
    // higher would arm the watermark past the replay's own stamp and let it
    // reopen the popover the user just closed — before hello and after it.
    const rig = rigOf();
    mountAnnotate(rig.deps);
    await enterActive(rig);
    rig.send({ ...SELECTION, g: 0 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
    rig.fake.fire(CANCEL, "click", {});
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
    rig.send({ ...SELECTION, g: 0 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
    // After hello the sentinels must sit below 0 again, not above it.
    rig.send({ type: "hr-annotator/hello", version: 1 });
    rig.send({ ...SELECTION, g: 0 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
    rig.fake.fire(CANCEL, "click", {});
    rig.send({ ...SELECTION, g: 0 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
  });

  it("should reopen on a replay of a stamp seen out of order", async () => {
    // The watermark drops only the dismissed gesture's own stamp: a g:1 post
    // arriving after g:2 leaves seen at 2, so the dismissal arms 2 and a replay
    // of g:1 carries a different stamp — it is not a straggler and must show.
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ ...SELECTION, g: 2 });
    rig.send({
      ...SELECTION,
      anchor: { ...SELECTION.anchor, exact: "mundo ampliado" },
      g: 1,
    });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
    rig.fake.fire(CANCEL, "click", {});
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
    rig.send({
      ...SELECTION,
      anchor: { ...SELECTION.anchor, exact: "mundo ampliado" },
      g: 1,
    });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
  });

  it("should open the popover for a selection stamped with gesture 0", async () => {
    // Gesture 0 is a real stamp — the proto must parse it or the first stamped
    // emit is dropped entirely.
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ ...SELECTION, g: 0 });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
  });

  it("should show the too-long hint for a stamped post", async () => {
    // The stamped too-long path parses `g` alongside the type key — a strict
    // key list that forgets `g` drops the hint silently.
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ type: "hr-annotator/selection-too-long", g: 2 });
    expect(attrsOf(rig, HINT, "hidden").at(-1)).toBe("<removed>");
  });

  it("should show the too-long hint and the empty-note hint", async () => {
    const rig = rigOf();
    await enterWithList(rig);
    rig.send({ type: "hr-annotator/selection-too-long" });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
    expect(attrsOf(rig, HINT, "hidden").at(-1)).toBe("<removed>");
    expect(attrsOf(rig, DRAFT, "hidden").at(-1)).toBe("");
    expect(attrsOf(rig, SAVE, "hidden").at(-1)).toBe("");
    expect(attrsOf(rig, POP, "style").at(-1)).toMatch(/^left:[\d.-]+px;top:[\d.-]+px$/);
    const hintTexts = rig.fake.calls.filter((c) => c.op === "text" && c.args[0] === HINT);
    expect(hintTexts.at(-1)?.args[1]).toBe(COPY.annotateTooLong);

    rig.send(SELECTION); // back to edit
    expect(attrsOf(rig, DRAFT, "hidden").at(-1)).toBe("<removed>");
    expect(attrsOf(rig, SAVE, "hidden").at(-1)).toBe("<removed>");
    expect(attrsOf(rig, HINT, "hidden").at(-1)).toBe("");
    const hintTextsEdit = rig.fake.calls.filter((c) => c.op === "text" && c.args[0] === HINT);
    expect(hintTextsEdit.at(-1)?.args[1]).toBe("");
    const draftTexts = rig.fake.calls.filter((c) => c.op === "text" && c.args[0] === DRAFT);
    expect(draftTexts.at(-1)?.args[1]).toBe("");

    rig.fake.fire(SAVE, "click", {}); // empty draft → hint
    expect(rig.added).toHaveLength(0);
    const hintTextsAfter = rig.fake.calls.filter((c) => c.op === "text" && c.args[0] === HINT);
    expect(hintTextsAfter.at(-1)?.args[1]).toBe(COPY.annotateEmpty);
    expect(attrsOf(rig, HINT, "hidden").at(-1)).toBe("<removed>");
    expect(attrsOf(rig, DRAFT, "hidden").at(-1)).toBe("");
  });

  it("should place the hint at the zero rect when the frame has none", async () => {
    const rig = rigOf({ frameRect: () => undefined });
    await enterWithList(rig);
    rig.send({ type: "hr-annotator/selection-too-long" });
    expect(attrsOf(rig, HINT, "hidden").at(-1)).toBe("<removed>");
    expect(attrsOf(rig, POP, "style").at(-1)).toMatch(/^left:[\d.-]+px;top:[\d.-]+px$/);

    rig.send(SELECTION);
    expect(attrsOf(rig, POP, "style").at(-1)).toMatch(/^left:[\d.-]+px;top:[\d.-]+px$/);
  });

  it("should save the selection with its selector and refresh highlights", async () => {
    const rig = rigOf();
    await enterWithList(rig);
    rig.send(SELECTION);
    rig.fake.fire(DRAFT, "input", { value: "una nota" });
    rig.fake.fire(SAVE, "click", {});
    await tick();
    expect(rig.added).toEqual([
      { anchor: SELECTION.anchor, selector: SELECTION.selector, note: "una nota" },
    ]);
    expect(rig.listCalls()).toBe(2); // hello + post-save refresh
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
  });

  it("should save without a selector when the frame omitted it", async () => {
    const rig = rigOf();
    await enterWithList(rig);
    const noSelector: Record<string, unknown> = { ...SELECTION };
    delete noSelector["selector"];
    rig.send(noSelector);
    rig.fake.fire(DRAFT, "input", { value: "n" });
    rig.fake.fire(SAVE, "click", {});
    await tick();
    expect(rig.added).toEqual([{ anchor: SELECTION.anchor, note: "n" }]);
    expect("selector" in (rig.added[0] ?? {})).toBe(false);
  });

  it("should cancel and escape out of the editor", async () => {
    const rig = rigOf();
    await enterWithList(rig);
    rig.send(SELECTION);
    rig.fake.fire(CANCEL, "click", {});
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
    expect(rig.added).toHaveLength(0);

    rig.send(SELECTION);
    rig.fake.fire(POP, "keydown", { key: "x" });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
    rig.fake.fire(POP, "keydown", { key: "Escape" });
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
  });

  it("should slice the draft at NOTE_LIMIT", async () => {
    const rig = rigOf();
    await enterWithList(rig);
    rig.send(SELECTION);
    rig.fake.fire(DRAFT, "input", { value: "x".repeat(NOTE_LIMIT + 50) });
    rig.fake.fire(SAVE, "click", {});
    await tick();
    expect((rig.added[0]?.["note"] as string).length).toBe(NOTE_LIMIT);
  });

  it("should treat a whitespace-only note as empty and a missing value as empty", async () => {
    const rig = rigOf();
    await enterWithList(rig);
    rig.send(SELECTION);
    rig.fake.fire(DRAFT, "input", { value: "   " });
    rig.fake.fire(SAVE, "click", {});
    expect(rig.added).toHaveLength(0);

    rig.send(SELECTION);
    rig.fake.fire(DRAFT, "input", {}); // target.value undefined → ""
    rig.fake.fire(SAVE, "click", {});
    expect(rig.added).toHaveLength(0);
  });

  it("should select the panel card on open and ignore unknown ids", async () => {
    const rig = rigOf({ panel: true });
    await enterWithList(rig);
    rig.send({ type: "hr-annotator/open", id: "a1" });
    expect(attrsOf(rig, `${ANN_PANEL} [data-hr-annotation="a1"]`, "data-hr-selected").at(-1)).toBe(
      "true",
    );
    const scrolls = rig.fake.calls.filter((c) => c.op === "scrollTo");
    expect(scrolls.at(-1)?.args[0]).toBe(`${ANN_PANEL} [data-hr-annotation="a1"]`);
    // `open` no longer opens the popover — selection lives in the panel.
    expect(attrsOf(rig, POP, "hidden")).not.toContain("<removed>");

    const before = rig.fake.calls.length;
    rig.send({ type: "hr-annotator/open", id: "zz" });
    expect(rig.fake.calls.length).toBe(before);
  });

  it("should ignore open for entries dropped by a refresh", async () => {
    let items: readonly SidecarEntry[] = [PAINT_OK];
    const rig = rigOf({ list: () => Promise.resolve(items), panel: true });
    const handle = mountAnnotate(rig.deps);
    await enterActive(rig);
    rig.hello();
    await tick();
    rig.send({ type: "hr-annotator/open", id: "a1" });
    expect(attrsOf(rig, `${ANN_PANEL} [data-hr-annotation="a1"]`, "data-hr-selected").at(-1)).toBe(
      "true",
    );

    items = [];
    handle.annotationsChanged();
    await tick();
    const before = rig.fake.calls.length;
    rig.send({ type: "hr-annotator/open", id: "a1" });
    expect(rig.fake.calls.length).toBe(before);
  });

  it("should do nothing on open when no panel is mounted", async () => {
    const rig = rigOf();
    await enterWithList(rig);
    const before = rig.fake.calls.length;
    rig.send({ type: "hr-annotator/open", id: "a1" });
    expect(rig.fake.calls.length).toBe(before);
  });

  it("should report save failures and stay in edit mode", async () => {
    const rig = rigOf({ add: () => Promise.reject(new Error("post failed")) });
    await enterWithList(rig);
    rig.send(SELECTION);
    rig.fake.fire(DRAFT, "input", { value: "n" });
    rig.fake.fire(SAVE, "click", {});
    await tick();
    expect(rig.errors).toHaveLength(1);
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("<removed>");
    // A failed save releases the pending flag: the next click POSTs again.
    rig.fake.fire(SAVE, "click", {});
    await tick();
    expect(rig.added).toHaveLength(2);
    expect(rig.errors).toHaveLength(2);
  });

  it("should not double-save while a save is in flight", async () => {
    const gate = deferred<undefined>();
    const rig = rigOf({ add: () => gate.promise });
    await enterWithList(rig);
    rig.send(SELECTION);
    rig.fake.fire(DRAFT, "input", { value: "n" });
    rig.fake.fire(SAVE, "click", {});
    rig.fake.fire(SAVE, "click", {});
    expect(rig.added).toHaveLength(1);
    gate.resolve(undefined);
    await tick();
  });

  it("should ignore save clicks without a pending selection", async () => {
    const rig = rigOf();
    await enterWithList(rig);
    rig.fake.fire(SAVE, "click", {}); // no selection yet
    // A typed draft without a selection still cannot save — and must not throw.
    rig.fake.fire(DRAFT, "input", { value: "x" });
    rig.fake.fire(SAVE, "click", {});
    await tick();
    expect(rig.added).toHaveLength(0);
  });
});

describe("annotate widget · panel lifecycle", () => {
  it("should open the panel on enter, render lists on hello and close on exit", async () => {
    const rig = rigOf({ panel: true });
    mountAnnotate(rig.deps);
    await enterActive(rig);
    expect(attrsOf(rig, PARENT, "data-hr-annotate").at(-1)).toBe("");
    expect(attrsOf(rig, ANN_PANEL, "hidden").at(-1)).toBe("<removed>");

    rig.hello();
    await tick();
    const childCalls = rig.fake.calls.filter((c) => c.op === "children");
    expect(childCalls.some((c) => c.args[0] === ANN_PENDING)).toBe(true);
    expect(childCalls.some((c) => c.args[0] === `${PARENT} #hr-ann-resolved`)).toBe(true);
    expect(childCalls.some((c) => c.args[0] === `${PARENT} #hr-ann-lost`)).toBe(true);

    rig.fake.fire(BTN, "click", {});
    expect(attrsOf(rig, PARENT, "data-hr-annotate").at(-1)).toBe("<removed>");
    expect(attrsOf(rig, ANN_PANEL, "hidden").at(-1)).toBe("");
  });

  it("should not touch the panel when no panel dep is given", async () => {
    const rig = rigOf();
    mountAnnotate(rig.deps);
    await enterActive(rig);
    expect(rig.fake.calls.some((c) => String(c.args[0]).includes("hr-ann-panel"))).toBe(false);
  });
});

describe("annotate widget · nav guard entry points", () => {
  it("should ignore pullBack while inactive", () => {
    const rig = rigOf();
    const handle = mountAnnotate(rig.deps);
    handle.pullBack();
    expect(rig.mintCalls()).toBe(0);
    expect(rig.timers).toHaveLength(0);
  });

  it("should ignore pullBack after destroy", async () => {
    const rig = rigOf();
    const handle = mountAnnotate(rig.deps);
    await enterActive(rig);
    handle.destroy();
    handle.pullBack();
    expect(rig.mintCalls()).toBe(1);
  });

  it("should arm no timers on the pull-back path until a pull-back lands", async () => {
    const rig = rigOf();
    const handle = mountAnnotate(rig.deps);
    await enterActive(rig); // D89: there is no escape timer — only pull-backs schedule
    expect(rig.timers).toHaveLength(0);
    handle.refresh();
    await tick(); // a re-minted navigation arms nothing either
    expect(rig.timers).toHaveLength(0);
    expect(handle.isActive()).toBe(true);
  });

  it("should not let stale pull-back expiries eat the pull count after re-entering", async () => {
    const rig = rigOf();
    const handle = mountAnnotate(rig.deps);
    await enterActive(rig);
    rig.hello();
    handle.pullBack(); // pulls = 1, expiry timer armed (timers[0])
    await tick();
    handle.pullBack(); // pulls = 2, second expiry timer armed (timers[1])
    await tick();
    rig.fake.fire(BTN, "click", {}); // exit: count resets and both expiries are canceled
    const stale = rig.timers.filter((t) => t.ms === 10_000 && !t.dead).length;
    expect(stale).toBe(0);
    await enterActive(rig); // re-enter → a fresh session count
    rig.hello();
    handle.pullBack(); // pulls = 1
    await tick();
    handle.pullBack(); // pulls = 2
    await tick();
    rig.timers[0]?.run(); // the session-1 expiry landing now must not eat the new count
    handle.pullBack(); // pulls = 3 → exit with the loop notice
    await tick();
    expect(handle.isActive()).toBe(false);
    expect(rig.errors).toEqual([COPY.annotateLoopExit]);
  });
});

describe("annotate widget · refresh and destroy", () => {
  it("should re-mint on doc.changed and navigate only when still active", async () => {
    const rig = rigOf();
    const handle = mountAnnotate(rig.deps);
    await enterActive(rig);
    handle.refresh();
    await tick();
    expect(rig.mintCalls()).toBe(2);
    expect(rig.frameCalls.at(-1)).toBe("nav:/f/cap/frame?annotate=tok");
    // refresh does not re-set the sandbox (still allow-scripts).
    expect(rig.frameCalls.filter((c) => c.startsWith("sandbox"))).toHaveLength(1);

    handle.refresh(); // exits before mint resolves? no — mint is instant; exit first
    rig.fake.fire(BTN, "click", {}); // exit now
    handle.refresh();
    await tick();
    expect(rig.mintCalls()).toBe(3); // only the second call above
  });

  it("should exit annotate mode and report when a re-mint fails", async () => {
    const gate = deferred<string>();
    let calls = 0;
    const rig = rigOf({
      mint: () => {
        calls += 1;
        return calls === 1 ? Promise.resolve("/f/cap/frame?annotate=t1") : gate.promise;
      },
    });
    const handle = mountAnnotate(rig.deps);
    handle.repaint("foreign");
    await enterActive(rig);
    handle.refresh();
    gate.reject(new Error("expired"));
    await tick();
    expect(handle.isActive()).toBe(false);
    expect(rig.errors).toHaveLength(1);
    expect(rig.frameCalls.at(-1)).toBe("nav:/f/cap/doc.html");
  });

  it("should not navigate after destroy wins the race with mint", async () => {
    const gate = deferred<string>();
    const rig = rigOf({ mint: () => gate.promise });
    const handle = mountAnnotate(rig.deps);
    handle.repaint("foreign");
    handle.refresh(); // inactive → no mint
    rig.fake.fire(BTN, "click", {}); // enter: pending mint
    handle.destroy();
    gate.resolve("/f/cap/frame?annotate=late");
    await tick();
    expect(rig.frameCalls).toHaveLength(0);
    expect(rig.offs).toContain("message");
    expect(attrsOf(rig, BTN, "hidden").at(-1)).toBe("");
    expect(attrsOf(rig, POP, "hidden").at(-1)).toBe("");
    // A message after destroy must be a no-op.
    rig.hello();
    await tick();
    expect(rig.listCalls()).toBe(0);
  });

  it("should unbind every control on destroy", async () => {
    const rig = rigOf();
    const handle = mountAnnotate(rig.deps);
    await enterActive(rig);
    rig.hello();
    await tick();
    rig.send(SELECTION);
    handle.destroy();
    const callsBefore = rig.fake.calls.length;
    rig.fake.fire(BTN, "click", {});
    rig.fake.fire(SAVE, "click", {});
    rig.fake.fire(CANCEL, "click", {});
    rig.fake.fire(POP, "keydown", { key: "Escape" });
    await tick();
    expect(rig.mintCalls()).toBe(1);
    expect(rig.added).toHaveLength(0);
    expect(rig.fake.calls.length).toBe(callsBefore);
  });

  it("should drop a mint that resolves after exit", async () => {
    const gate = deferred<string>();
    let n = 0;
    const rig = rigOf({
      mint: () => (++n === 1 ? Promise.resolve("/f/cap/frame?annotate=t1") : gate.promise),
    });
    const handle = mountAnnotate(rig.deps);
    handle.repaint("foreign");
    await enterActive(rig);
    handle.refresh();
    rig.fake.fire(BTN, "click", {}); // exit while the re-mint is pending
    gate.resolve("/f/cap/frame?annotate=stale");
    await tick();
    expect(rig.frameCalls.at(-1)).toBe("nav:/f/cap/doc.html");
  });

  it("should refresh highlights on annotationsChanged only while active", async () => {
    const rig = rigOf();
    const handle = mountAnnotate(rig.deps);
    handle.annotationsChanged(); // inactive → no list
    await tick();
    expect(rig.listCalls()).toBe(0);

    await enterActive(rig);
    handle.annotationsChanged();
    await tick();
    expect(rig.listCalls()).toBe(1);
    expect(rig.posted.at(-1)?.["type"]).toBe("hr-annotator/highlights");

    handle.destroy();
    handle.annotationsChanged();
    handle.refresh();
    await tick();
    expect(rig.listCalls()).toBe(1);
    expect(rig.mintCalls()).toBe(1);
  });

  it("should swallow a mint rejection landing after destroy", async () => {
    const gate = deferred<string>();
    const rig = rigOf({ mint: () => gate.promise });
    const handle = mountAnnotate(rig.deps);
    handle.repaint("foreign");
    rig.fake.fire(BTN, "click", {});
    handle.destroy();
    gate.reject(new Error("late"));
    await tick();
    expect(rig.errors).toHaveLength(0);
  });

  it("should swallow a save settling after destroy, resolved or rejected", async () => {
    const gate = deferred<undefined>();
    const rig = rigOf({ add: () => gate.promise });
    const handle = mountAnnotate(rig.deps);
    await enterActive(rig);
    rig.hello();
    rig.send(SELECTION);
    rig.fake.fire(DRAFT, "input", { value: "n" });
    rig.fake.fire(SAVE, "click", {});
    handle.destroy();
    gate.resolve(undefined);
    await tick();
    expect(rig.errors).toHaveLength(0);
    // The resolved-arm dead check skips hidePop + the highlights re-list.
    expect(rig.listCalls()).toBe(1);

    const fail = deferred<undefined>();
    const rig2 = rigOf({ add: () => fail.promise });
    const handle2 = mountAnnotate(rig2.deps);
    await enterActive(rig2);
    rig2.hello();
    rig2.send(SELECTION);
    rig2.fake.fire(DRAFT, "input", { value: "n" });
    rig2.fake.fire(SAVE, "click", {});
    handle2.destroy();
    fail.reject(new Error("late"));
    await tick();
    expect(rig2.errors).toHaveLength(0);
  });

  it("should swallow a re-mint rejection landing after destroy", async () => {
    const gate = deferred<string>();
    let n = 0;
    const rig = rigOf({
      mint: () => (++n === 1 ? Promise.resolve("/f/cap/frame?annotate=t1") : gate.promise),
    });
    const handle = mountAnnotate(rig.deps);
    handle.repaint("foreign");
    await enterActive(rig);
    handle.refresh();
    handle.destroy();
    gate.reject(new Error("late"));
    await tick();
    expect(rig.errors).toHaveLength(0);
  });

  it("should swallow late completions after destroy", async () => {
    const gate = deferred<readonly (typeof PAINT_OK)[]>();
    const rig = rigOf({ list: () => gate.promise });
    const handle = mountAnnotate(rig.deps);
    await enterActive(rig);
    rig.hello();
    handle.destroy();
    gate.resolve([PAINT_OK]);
    await tick();
    expect(rig.posted).toHaveLength(0);

    const failGate = deferred<readonly (typeof PAINT_OK)[]>();
    const rig2 = rigOf({ list: () => failGate.promise });
    const handle2 = mountAnnotate(rig2.deps);
    await enterActive(rig2);
    rig2.hello();
    handle2.destroy();
    failGate.reject(new Error("late"));
    await tick();
    expect(rig2.errors).toHaveLength(0);
  });
});

describe("annotate widget · focusAnnotation (D61 search hits)", () => {
  it("should enter annotate mode and select the card once the list renders", async () => {
    const rig = rigOf({ panel: true });
    const handle = mountAnnotate(rig.deps);
    handle.repaint("foreign");

    handle.focusAnnotation("a1");
    expect(rig.mintCalls()).toBe(1);
    await tick(); // mint resolves → active + panel open

    rig.hello();
    await tick(); // list renders → pendingSelect consumed → select

    expect(attrsOf(rig, `${ANN_PANEL} [data-hr-annotation="a1"]`, "data-hr-selected").at(-1)).toBe(
      "true",
    );
    expect(rig.fake.calls.filter((c) => c.op === "scrollTo").at(-1)?.args[0]).toBe(
      `${ANN_PANEL} [data-hr-annotation="a1"]`,
    );
  });

  it("should re-list and select immediately when already active", async () => {
    const rig = rigOf({ panel: true });
    const handle = mountAnnotate(rig.deps);
    await enterActive(rig);
    rig.hello();
    await tick();
    const lists = rig.listCalls();

    handle.focusAnnotation("a1");
    await tick();

    expect(rig.listCalls()).toBe(lists + 1);
    expect(attrsOf(rig, `${ANN_PANEL} [data-hr-annotation="a1"]`, "data-hr-selected").at(-1)).toBe(
      "true",
    );
  });

  it("should merge with a mint already in flight without re-minting", async () => {
    const gate = deferred<string>();
    const rig = rigOf({ mint: () => gate.promise, panel: true });
    const handle = mountAnnotate(rig.deps);
    handle.repaint("foreign");
    rig.fake.fire(BTN, "click", {}); // enter: mint in flight

    handle.focusAnnotation("a1");
    // The in-flight mint merges with pendingSelect: no re-mint, no list render.
    expect(rig.mintCalls()).toBe(1);
    expect(rig.listCalls()).toBe(0);

    gate.resolve("/f/cap/frame?annotate=t1");
    await tick();
    rig.hello();
    await tick();
    expect(attrsOf(rig, `${ANN_PANEL} [data-hr-annotation="a1"]`, "data-hr-selected").at(-1)).toBe(
      "true",
    );
  });

  it("should no-op after destroy", async () => {
    const rig = rigOf({ panel: true });
    const handle = mountAnnotate(rig.deps);
    handle.repaint("foreign");
    handle.destroy();

    const before = rig.fake.calls.length;
    handle.focusAnnotation("a1");
    await tick();

    expect(rig.mintCalls()).toBe(0);
    expect(rig.listCalls()).toBe(0);
    expect(rig.fake.calls.length).toBe(before);
  });
});
