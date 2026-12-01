// This layer covers the annotate-mode redirect loop: a page that keeps
// navigating itself is pulled back by the nav guard, and every pull-back
// re-mints a single-use annotate token. 3 pull-backs inside a 10 s sliding
// window must leave annotate mode and pin the notice on the banner error
// slot — and while that notice is the current text, the looping page's
// nav-blocked writes must not overwrite it (it is cleared by re-entry or a
// reader-driven frame navigation only). There is deliberately no escape
// timer (D89): a committed navigation that never runs the annotator — or
// one that never commits at all — simply stays, which is the accepted
// before-`load`-dispatch escape limitation, and mints stay bounded either
// way.
//
// The rig's manual clock honours cancellation, so a misfired cancel on the
// pull-back expiry surfaces loudly as a skewed window.

import { describe, expect, it, vi } from "vitest";

import type { Schedule } from "../src/flash.ts";
import type { AnnotateEnv, AnnotateIo, IncomingMessage } from "../src/widgets/annotate.ts";
import { mountForeign, type DocPermissions, type ForeignDeps } from "../src/widgets/foreign.ts";
import { createFakeHost, type FakeHost } from "./support/fake-host.ts";

const ROOT = "#hr-root";
const FRAME = `${ROOT} #hr-foreign-frame`;
const ERROR = `${ROOT} #hr-foreign-error`;
const BTN = `${ROOT} #hr-annotate-btn`;

/** The decided notice text — pinned verbatim so product copy drift cannot slip in. */
const NOTICE = "这个页面在不断跳转，已退出批注模式";
/** The nav-blocked text the looping page would overwrite the notice with — pinned verbatim too. */
const BLOCKED = "页面尝试跳转到外部网址，已阻止";
const FRAME_WIN = { frame: true };

const permsOf = (over: Partial<DocPermissions> = {}): DocPermissions => ({
  scripts: false,
  network: false,
  scriptsSource: "doc",
  networkSource: "doc",
  modes: { scripts: "per-doc", network: "per-doc" },
  ...over,
});

interface ManualClock {
  readonly schedule: Schedule;
  /** Move the clock forward, firing every timer due at or before the new time, in due order. */
  readonly advance: (ms: number) => void;
}

const clockOf = (): ManualClock => {
  const timers: { at: number; run: () => void; dead: boolean }[] = [];
  let now = 0;
  return {
    schedule: (ms, run) => {
      const timer = { at: now + ms, run, dead: false };
      timers.push(timer);
      return () => {
        timer.dead = true;
      };
    },
    advance: (ms) => {
      now += ms;
      for (;;) {
        const due = timers
          .filter((timer) => !timer.dead && timer.at <= now)
          .sort((a, b) => a.at - b.at)[0];
        if (due === undefined) return;
        due.dead = true;
        due.run();
      }
    },
  };
};

interface Rig {
  readonly fake: FakeHost;
  readonly clock: ManualClock;
  readonly mints: () => number;
  /** Deliver the annotator's hello from the frame's window (passes the source+origin+parse guard). */
  readonly hello: () => void;
  /** The reader-driven frame reload (doc.changed): the decided clear for the notice hold. */
  readonly refresh: (revision?: string) => void;
  readonly destroy: () => void;
}

const rigOf = (
  over: { readonly mint?: () => Promise<string>; readonly schedule?: Schedule | false } = {},
): Rig => {
  const fake = createFakeHost();
  const clock = clockOf();
  let mints = 0;
  let handler: ((message: IncomingMessage) => void) | undefined;
  const io: AnnotateIo = {
    mint: () => {
      mints += 1;
      return over.mint?.() ?? Promise.resolve(`/f/cap/doc.html?annotate=t${String(mints)}`);
    },
    list: () => Promise.resolve([]),
    add: () => Promise.resolve(),
  };
  const env: AnnotateEnv = {
    onMessage: (fn) => {
      handler = fn;
      return () => {
        handler = undefined;
      };
    },
    frameWindow: () => FRAME_WIN,
    postToFrame: () => undefined,
    frameRect: () => undefined,
    viewport: () => ({ width: 1024, height: 768 }),
  };
  const base = depsOf(fake, { annotate: { io, env } });
  const handle = mountForeign(
    over.schedule === false ? base : { ...base, schedule: over.schedule ?? clock.schedule },
  );
  return {
    fake,
    clock,
    mints: () => mints,
    hello: () => {
      handler?.({
        source: FRAME_WIN,
        origin: "null",
        data: { type: "hr-annotator/hello", version: 1 },
      });
    },
    refresh: handle.refresh,
    destroy: handle.destroy,
  };
};

const depsOf = (fake: FakeHost, over: Partial<ForeignDeps> = {}): ForeignDeps => ({
  host: fake.host,
  parent: ROOT,
  docId: "doc.html",
  info: { cls: "foreign", scripts: true, permissions: permsOf(), frameUrl: "/f/cap/doc.html" },
  setPermissions: (patch) => Promise.resolve({ ...permsOf(), ...patch }),
  normalize: () => Promise.resolve(),
  theme: undefined,
  ...over,
});

const attrsOf = (fake: FakeHost, name: string): readonly string[] =>
  fake.calls
    .filter((call) => call.op === "attr" && call.args[0] === FRAME && call.args[1] === name)
    .map((call) => call.args[2] ?? "");

const errorTexts = (fake: FakeHost): readonly string[] =>
  fake.calls
    .filter((call) => call.op === "text" && call.args[0] === ERROR)
    .map((call) => call.args[1] ?? "");

const annotating = (fake: FakeHost): boolean =>
  (attrsOf(fake, "src").at(-1) ?? "").includes("annotate=");

const notices = (fake: FakeHost): number =>
  errorTexts(fake).filter((text) => text === NOTICE).length;

/** Enter annotate mode: burn the mount navigation's credit, click, then commit + greet the annotate navigation. */
const enter = async (rig: Rig): Promise<void> => {
  rig.fake.fire(FRAME, "load", {}); // the mount navigation commits (credit spent)
  rig.fake.fire(BTN, "click", {});
  await Promise.resolve(); // the mint resolves → sandbox + navigate
  rig.fake.fire(FRAME, "load", {}); // the annotate navigation commits
  rig.hello(); // the annotator reports in (drives the list refresh, not the guard)
};

/** One document-driven navigation pulled back + the re-minted reload cycle. */
const pullOnce = async (rig: Rig): Promise<void> => {
  rig.fake.fire(FRAME, "load", {}); // document-driven → pull back → re-mint
  await Promise.resolve(); // mint resolves → navigate
  rig.fake.fire(FRAME, "load", {}); // the pulled-back navigation commits
  rig.hello();
};

describe("foreign · annotate redirect loop", () => {
  it("should stay in annotate mode on a single pull-back", async () => {
    const rig = rigOf();
    await enter(rig);
    await pullOnce(rig);
    expect(annotating(rig.fake)).toBe(true);
    expect(attrsOf(rig.fake, "sandbox").at(-1)).toBe("allow-scripts");
    expect(rig.mints()).toBe(2);
  });

  it("should stay in annotate mode on two pull-backs inside the window", async () => {
    const rig = rigOf();
    await enter(rig);
    await pullOnce(rig);
    rig.clock.advance(9_999);
    await pullOnce(rig);
    expect(annotating(rig.fake)).toBe(true);
    expect(rig.mints()).toBe(3);
  });

  it("should leave annotate mode on the third pull-back inside the window", async () => {
    const rig = rigOf();
    await enter(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    // The third pull-back exits instead of re-minting: permission sandbox + the plain doc URL restore.
    expect(annotating(rig.fake)).toBe(false);
    expect(attrsOf(rig.fake, "sandbox").at(-1)).toBe("");
    expect(attrsOf(rig.fake, "src").at(-1)).toBe("/f/cap/doc.html");
    expect(errorTexts(rig.fake).at(-1)).toBe(NOTICE);
    expect(rig.mints()).toBe(3);
  });

  it("should not exit when the third pull-back lands exactly 10 000 ms after the first", async () => {
    const rig = rigOf();
    await enter(rig);
    await pullOnce(rig); // pull 1 at t=0
    rig.clock.advance(5_000);
    await pullOnce(rig); // pull 2 at t=5 000
    rig.clock.advance(5_000); // t=10 000: pull 1's window expired a tick ago
    await pullOnce(rig); // pull 3 at t=10 000 → 2 live pull-backs
    expect(annotating(rig.fake)).toBe(true);
  });

  it("should exit when the third pull-back lands 9 999 ms after the first", async () => {
    const rig = rigOf();
    await enter(rig);
    await pullOnce(rig); // pull 1 at t=0
    rig.clock.advance(5_000);
    await pullOnce(rig); // pull 2 at t=5 000
    rig.clock.advance(4_999); // t=9 999: pull 1 still inside the window
    await pullOnce(rig); // pull 3 at t=9 999 → 3 live pull-backs → exit
    expect(annotating(rig.fake)).toBe(false);
    expect(errorTexts(rig.fake).at(-1)).toBe(NOTICE);
  });

  it("should never exit when pull-backs are spaced more than 10 s apart", async () => {
    const rig = rigOf();
    await enter(rig);
    for (let i = 0; i < 4; i += 1) {
      await pullOnce(rig);
      rig.clock.advance(10_001);
    }
    expect(annotating(rig.fake)).toBe(true);
  });

  it("should reset the pull-back counter when annotate mode is re-entered", async () => {
    const rig = rigOf();
    await enter(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    rig.fake.fire(BTN, "click", {}); // voluntary exit
    await enter(rig); // re-entry restarts the counter
    await pullOnce(rig);
    await pullOnce(rig);
    // Two this session — a leaking counter would see four and exit.
    expect(annotating(rig.fake)).toBe(true);
  });

  it("should show the notice exactly once per exit", async () => {
    const rig = rigOf();
    await enter(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    expect(notices(rig.fake)).toBe(1);
    await enter(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    // Once again — the notice appears per exit, never stacked inside one.
    expect(notices(rig.fake)).toBe(2);
  });

  it("should hold the loop-exit notice while the page keeps looping", async () => {
    const rig = rigOf();
    await enter(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    expect(errorTexts(rig.fake).at(-1)).toBe(NOTICE);
    // The page keeps meta-refreshing in normal view: every uncredited load wants
    // to write the nav-blocked text, but none may replace the notice while it is
    // the current text — the pull-back navigation still happens either way.
    for (let i = 0; i < 5; i += 1) rig.fake.fire(FRAME, "load", {});
    expect(errorTexts(rig.fake).at(-1)).toBe(NOTICE);
    expect(attrsOf(rig.fake, "src").at(-1)).toBe("/f/cap/doc.html");
  });

  it("should release the notice hold when another writer takes the slot", async () => {
    const rig = rigOf();
    await enter(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    expect(errorTexts(rig.fake).at(-1)).toBe(NOTICE);
    // A permission toggle is a user act: it takes the slot (clears, then the
    // effective change reloads the frame) — the hold ends with the text.
    rig.fake.fire(`${ROOT} #hr-perm-scripts`, "click", {});
    await Promise.resolve();
    expect(errorTexts(rig.fake).at(-1)).toBe("");
    rig.fake.fire(FRAME, "load", {}); // the permission reload commits (credited)
    rig.fake.fire(FRAME, "load", {}); // uncredited → the nav-blocked text lands again
    expect(errorTexts(rig.fake).at(-1)).toBe(BLOCKED);
  });

  it("should clear the loop-exit notice when the reader reloads the frame", async () => {
    const rig = rigOf();
    await enter(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    expect(errorTexts(rig.fake).at(-1)).toBe(NOTICE);
    // A reader-driven navigation (doc.changed / reload) clears the notice and
    // the hold with it — the looping page may write nav-blocked again.
    rig.refresh("n9");
    expect(errorTexts(rig.fake).at(-1)).toBe("");
    rig.fake.fire(FRAME, "load", {}); // the reload commits (credited)
    rig.fake.fire(FRAME, "load", {}); // uncredited → blocked write lands again
    expect(errorTexts(rig.fake).at(-1)).toBe(BLOCKED);
  });

  it("should clear the loop-exit notice when annotate mode is re-entered", async () => {
    const rig = rigOf();
    await enter(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    expect(errorTexts(rig.fake).at(-1)).toBe(NOTICE);
    rig.fake.fire(BTN, "click", {}); // re-enter clears the slot synchronously
    expect(errorTexts(rig.fake).at(-1)).toBe("");
    await Promise.resolve(); // the re-entry mint resolves → navigate
    rig.fake.fire(FRAME, "load", {}); // the annotate navigation commits
    rig.hello();
    expect(annotating(rig.fake)).toBe(true);
  });

  it("should clear a stale banner error on annotate entry", async () => {
    const rig = rigOf();
    rig.fake.fire(FRAME, "load", {}); // mount commit (credited)
    rig.fake.fire(FRAME, "load", {}); // uncredited → nav-blocked + pull-back
    expect(errorTexts(rig.fake).at(-1)).toBe(BLOCKED);
    rig.fake.fire(FRAME, "load", {}); // the pull-back commit (credited)
    rig.fake.fire(BTN, "click", {}); // a stale error must not show while annotate is on
    expect(errorTexts(rig.fake).at(-1)).toBe("");
    await Promise.resolve(); // mint resolves → navigate
    rig.fake.fire(FRAME, "load", {});
    rig.hello();
    expect(annotating(rig.fake)).toBe(true);
  });

  it("should request no annotate token after the exit", async () => {
    const rig = rigOf();
    await enter(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    await pullOnce(rig);
    expect(rig.mints()).toBe(3);
    // Later self-navigations hit the plain (non-annotate) pull-back: no new tokens.
    rig.fake.fire(FRAME, "load", {});
    rig.fake.fire(FRAME, "load", {});
    rig.fake.fire(FRAME, "load", {});
    expect(rig.mints()).toBe(3);
  });

  it("should leave annotate mode on a burst of unconfirmed pull-backs", async () => {
    const rig = rigOf();
    rig.fake.fire(FRAME, "load", {}); // mount commit
    rig.fake.fire(BTN, "click", {});
    await Promise.resolve();
    for (let i = 0; i < 3; i += 1) {
      rig.fake.fire(FRAME, "load", {}); // commit consumes the navigation's credit
      rig.fake.fire(FRAME, "load", {}); // uncredited → pull-back → re-mint
      await Promise.resolve();
    }
    // No clock advance — the count alone exits; no hello is part of the loop guard.
    expect(annotating(rig.fake)).toBe(false);
    expect(errorTexts(rig.fake).at(-1)).toBe(NOTICE);
    expect(rig.mints()).toBe(3);
  });

  it("should stay in annotate mode when the annotator reports in", async () => {
    const rig = rigOf();
    await enter(rig); // commit + hello already landed
    rig.clock.advance(60_000);
    expect(annotating(rig.fake)).toBe(true);
  });

  // The D89 accepted limitation is wider than parse time: ANY navigation whose
  // commit reaches the reader before the annotate navigation's `load` event
  // dispatches eats the credit — the parse-time `location=` and the immediate
  // on-load redirect (`load` + `setTimeout(0)`) are the two observed shapes.
  // Both supersede the annotate navigation so its `load` never dispatches:
  // the guard sees one credit-eating commit, and whether the annotator's hello
  // lands before the redirect wins is irrelevant to the outcome.
  for (const escape of ["parse-time location=", "on-load setTimeout(0) redirect"] as const) {
    it(`should keep annotate mode when a ${escape} eats the navigation's credit`, async () => {
      const rig = rigOf();
      rig.fake.fire(FRAME, "load", {}); // mount commit
      rig.fake.fire(BTN, "click", {});
      await Promise.resolve();
      // The replacement document commits on the annotate navigation's credit
      // before that navigation's `load` dispatches — indistinguishable from the
      // intended commit — so no pull-back is counted and the mode simply stays
      // on over a document without the annotator. Bounded: no annotation can
      // land, nothing leaks, the user can toggle off, and mints stay at 1.
      rig.fake.fire(FRAME, "load", {}); // the replacement's commit eats the credit — no annotator, no hello
      rig.clock.advance(60_000);
      expect(annotating(rig.fake)).toBe(true);
      expect(errorTexts(rig.fake).filter((t) => t === NOTICE)).toHaveLength(0);
      expect(rig.mints()).toBe(1);
      // Escapes after the committed credit still count: the next uncredited load pulls back.
      rig.fake.fire(FRAME, "load", {});
      await Promise.resolve();
      expect(rig.mints()).toBe(2);
      expect(annotating(rig.fake)).toBe(true);
    });
  }

  it("should keep annotate mode with bounded mints when the navigation never commits", async () => {
    const rig = rigOf();
    rig.fake.fire(FRAME, "load", {}); // mount commit
    rig.fake.fire(BTN, "click", {});
    await Promise.resolve(); // minted + navigated; the document superseded it before commit
    // The other half of the D89 limitation: a parse-time self-reload produces
    // zero load events — no commit, no pull-back, no hello — so nothing ever
    // counts and the mode stays. Pin the bound: still exactly one minted token.
    rig.clock.advance(60_000);
    expect(annotating(rig.fake)).toBe(true);
    expect(attrsOf(rig.fake, "sandbox").at(-1)).toBe("allow-scripts");
    expect(errorTexts(rig.fake).filter((t) => t === NOTICE)).toHaveLength(0);
    expect(rig.mints()).toBe(1);
  });

  it("should not let a pull-back expiry fire after destroy", async () => {
    const rig = rigOf();
    rig.fake.fire(FRAME, "load", {});
    rig.fake.fire(BTN, "click", {});
    await Promise.resolve();
    rig.fake.fire(FRAME, "load", {}); // commit
    rig.fake.fire(FRAME, "load", {}); // pull-back armed its expiry
    await Promise.resolve();
    rig.destroy(); // destroy cancels the pending pull expiry — nothing may fire
    rig.clock.advance(60_000);
    expect(notices(rig.fake)).toBe(0);
    expect(rig.mints()).toBe(2);
  });

  it("should leave annotate mode on the third pull-back with the default timer", async () => {
    vi.useFakeTimers();
    try {
      const rig = rigOf({ schedule: false }); // no injected clock → the real setTimeout default
      await enter(rig);
      await pullOnce(rig);
      await pullOnce(rig);
      await pullOnce(rig);
      expect(annotating(rig.fake)).toBe(false);
      expect(errorTexts(rig.fake).at(-1)).toBe(NOTICE);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should never fire a cancelled default-scheduled pull expiry", async () => {
    vi.useFakeTimers();
    try {
      const rig = rigOf({ schedule: false }); // the real setTimeout/clearTimeout pair
      await enter(rig);
      await pullOnce(rig); // pull 1 → its expiry is armed on the default schedule
      rig.fake.fire(BTN, "click", {}); // voluntary exit → that expiry must be cancelled
      await enter(rig); // re-enter: the count starts at zero
      vi.advanceTimersByTime(10_001); // an orphaned expiry would decrement the new count
      await pullOnce(rig);
      await pullOnce(rig);
      await pullOnce(rig); // 3 live pull-backs → exit (a leaked −1 would leave 2)
      expect(annotating(rig.fake)).toBe(false);
      expect(errorTexts(rig.fake).at(-1)).toBe(NOTICE);
    } finally {
      vi.useRealTimers();
    }
  });
});
