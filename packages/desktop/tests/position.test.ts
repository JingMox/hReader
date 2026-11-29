// Reading position: debounced scroll saves through an injected schedule,
// immediate saves on document switch / visibilitychange→hidden / pagehide,
// render-time restore with proportional scaling and clamping, the framed-shell
// (foreign/normalizable) gate, per-workspace-per-doc storage keys, and the
// 500-entry structural eviction cap.
import { describe, expect, it, vi } from "vitest";
import type { Element } from "happy-dom";

import { createSandbox, mustGet } from "./harness.ts";
import type { HrdWindow, Sandbox } from "./harness.ts";

const WS = "/tmp/ws";
const POS_PREFIX = "hrd_pos_";

const posKey = (ws: string, docId: string): string => `${POS_PREFIX}${ws}_${docId}`;

/** All `hrd_pos_*` keys in the window's localStorage, enumerated structurally. */
const posKeys = (win: HrdWindow): string[] => {
  const keys: string[] = [];
  for (let i = 0; i < win.localStorage.length; i += 1) {
    const key = win.localStorage.key(i);
    if (key?.startsWith(POS_PREFIX) === true) keys.push(key);
  }
  return keys;
};

const posEntry = (win: HrdWindow, ws: string, docId: string): Record<string, unknown> | null => {
  const raw = win.localStorage.getItem(posKey(ws, docId));
  return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
};

/** Asserts the stored entry shape: {y, h} exact, `at` a number. */
const expectEntry = (win: HrdWindow, ws: string, docId: string, y: number, h: number): void => {
  const entry = posEntry(win, ws, docId);
  expect(entry?.["y"]).toBe(y);
  expect(entry?.["h"]).toBe(h);
  expect(typeof entry?.["at"]).toBe("number");
};

const canvasOf = (s: Sandbox): Element => mustGet(s.document, "#hr-canvas");

const setMetrics = (canvas: Element, scrollHeight: number, clientHeight: number): void => {
  Object.defineProperty(canvas, "scrollHeight", { value: scrollHeight, configurable: true });
  Object.defineProperty(canvas, "clientHeight", { value: clientHeight, configurable: true });
};

/** A reader page whose document host is empty — nothing has rendered yet. */
const EMPTY_DOC_HTML = `
  <div id="hr-root">
    <div id="hr-library"><input id="hr-search" type="search" /><ol id="hr-toc"></ol></div>
    <div id="hr-canvas">
      <div id="hr-doc"></div>
      <div id="hr-notes"></div>
    </div>
    <div id="hr-statusbar"><span id="hr-conn"></span><span id="hr-perms" hidden>
      <button id="hr-perm-scripts" type="button"></button>
      <button id="hr-perm-network" type="button"></button>
    </span></div>
    <style id="hr-theme"></style>
    <select id="hr-theme-select"></select>
  </div>
`;

/** The framed shell both normalizable and foreign docs mount: opaque iframe, canvas never scrolls. */
const FRAMED_HTML = `
  <div id="hr-root" data-hr-doc="framed">
    <div id="hr-library"><input id="hr-search" type="search" /><ol id="hr-toc"></ol></div>
    <div id="hr-canvas">
      <div id="hr-foreign" class="foreign-banner"><span id="hr-foreign-text"></span></div>
      <iframe id="hr-foreign-frame" sandbox="allow-scripts" src="/f/foreign.html"></iframe>
      <div id="hr-doc"></div>
    </div>
    <div id="hr-statusbar"><span id="hr-conn"></span><span id="hr-perms"></span></div>
    <style id="hr-theme"></style>
    <select id="hr-theme-select"></select>
  </div>
`;

interface PendingSave {
  run: () => void;
  ms: number;
  cancelled: boolean;
}

/** Injectable schedule: captures every (run, ms) pair; the returned cancel marks the entry. */
const fakeSchedule = (win: HrdWindow): PendingSave[] => {
  const calls: PendingSave[] = [];
  Object.assign(win, {
    __hrdPosSchedule: (run: () => void, ms: number) => {
      const entry: PendingSave = { run, ms, cancelled: false };
      calls.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  });
  return calls;
};

const seedEntry = (win: HrdWindow, ws: string, docId: string, value: string): void => {
  win.localStorage.setItem(posKey(ws, docId), value);
};

/** Render a managed block into #hr-doc and take the commit-time class snapshot. */
const fillManagedDoc = (s: Sandbox): void => {
  mustGet(s.document, "#hr-doc").innerHTML =
    '<article data-hr-id="doc"><p data-hr-id="b1">text</p></article>';
  s.hrd.snapshotDocClass();
};

describe("scroll saves", () => {
  it("should debounce N scroll events into one write scheduled at 300ms", () => {
    const s = createSandbox({ ctx: { docId: "doc.html" } });
    const calls = fakeSchedule(s.window);
    const canvas = canvasOf(s);
    setMetrics(canvas, 4000, 800);

    canvas.scrollTop = 120;
    for (let i = 0; i < 5; i += 1) {
      canvas.dispatchEvent(new s.window.Event("scroll"));
    }

    expect(calls.length).toBe(5);
    expect(calls.every((c) => c.ms === 300)).toBe(true);
    // Every newer scroll cancels the pending save — only the last one survives.
    expect(calls.slice(0, 4).every((c) => c.cancelled)).toBe(true);
    expect(calls[4]?.cancelled).toBe(false);
    // Nothing is written until the scheduled run fires.
    expect(posKeys(s.window)).toEqual([]);

    calls[4]?.run();
    expect(posKeys(s.window)).toEqual([posKey(WS, "doc.html")]);
    expectEntry(s.window, WS, "doc.html", 120, 4000);
    s.dispose();
  });

  it("should stamp entries with the injected clock", () => {
    const s = createSandbox({ ctx: { docId: "doc.html" } });
    Object.assign(s.window, { __hrdPosNow: () => 424242 });
    s.hrd.saveReadingPosition();
    expect(posEntry(s.window, WS, "doc.html")?.["at"]).toBe(424242);
    s.dispose();
  });

  it("should save immediately when bridge navigation switches the document", () => {
    const s = createSandbox({ ctx: { docId: "doc.html" } });
    fakeSchedule(s.window);
    const canvas = canvasOf(s);
    setMetrics(canvas, 4000, 800);
    canvas.scrollTop = 640;

    s.hrd.bridgeNavigate("/open?doc=b.html");
    expectEntry(s.window, WS, "doc.html", 640, 4000);
    expect(s.window.location.href).toBe("http://hr-desktop.local/open?doc=b.html&t=test-token");
    s.dispose();
  });

  it("should save immediately when visibility changes to hidden", () => {
    const s = createSandbox({ ctx: { docId: "doc.html" } });
    const canvas = canvasOf(s);
    setMetrics(canvas, 3000, 800);
    canvas.scrollTop = 222;

    Object.defineProperty(s.document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    s.document.dispatchEvent(new s.window.Event("visibilitychange"));
    expectEntry(s.window, WS, "doc.html", 222, 3000);
    s.dispose();
  });

  it("should not save on visibilitychange that stays visible", () => {
    const s = createSandbox({ ctx: { docId: "doc.html" } });
    s.document.dispatchEvent(new s.window.Event("visibilitychange"));
    expect(posKeys(s.window)).toEqual([]);
    s.dispose();
  });

  it("should save immediately on pagehide", () => {
    const s = createSandbox({ ctx: { docId: "doc.html" } });
    const canvas = canvasOf(s);
    setMetrics(canvas, 3000, 800);
    canvas.scrollTop = 88;

    s.window.dispatchEvent(new s.window.Event("pagehide"));
    expectEntry(s.window, WS, "doc.html", 88, 3000);
    s.dispose();
  });

  it("should not save without a document", () => {
    const s = createSandbox({ ctx: { docId: "" }, html: EMPTY_DOC_HTML });
    s.hrd.saveReadingPosition();
    expect(posKeys(s.window)).toEqual([]);
    s.dispose();
  });
});

describe("restore on render", () => {
  const seed = (win: HrdWindow, y: unknown, h: unknown): void => {
    seedEntry(win, WS, "doc.html", JSON.stringify({ y, h, at: 7 }));
  };

  const fillDoc = (s: Sandbox): void => {
    const docEl = mustGet(s.document, "#hr-doc");
    docEl.innerHTML = '<article data-hr-id="doc"><p data-hr-id="b1">text</p></article>';
  };

  it("should restore the exact y when the scrollHeight is unchanged", () => {
    const s = createSandbox({
      ctx: { docId: "doc.html" },
      html: EMPTY_DOC_HTML,
      beforeLoad: (win) => {
        seed(win, 120, 4000);
      },
    });
    const canvas = canvasOf(s);
    setMetrics(canvas, 4000, 800);
    fillDoc(s);
    s.hrd.restoreReadingPosition();
    expect(canvas.scrollTop).toBe(120);
    s.dispose();
  });

  it("should scale y proportionally when the document doubled in height", () => {
    const s = createSandbox({
      ctx: { docId: "doc.html" },
      html: EMPTY_DOC_HTML,
      beforeLoad: (win) => {
        seed(win, 120, 4000);
      },
    });
    const canvas = canvasOf(s);
    setMetrics(canvas, 8000, 800);
    fillDoc(s);
    s.hrd.restoreReadingPosition();
    expect(canvas.scrollTop).toBe(240);
    s.dispose();
  });

  it("should clamp to the bottom when the document shrank", () => {
    const s = createSandbox({
      ctx: { docId: "doc.html" },
      html: EMPTY_DOC_HTML,
      beforeLoad: (win) => {
        seed(win, 3900, 4000);
      },
    });
    const canvas = canvasOf(s);
    setMetrics(canvas, 1000, 800);
    fillDoc(s);
    s.hrd.restoreReadingPosition();
    expect(canvas.scrollTop).toBe(200);
    s.dispose();
  });

  it("should ignore corrupt and out-of-range saved values without throwing", () => {
    const bad: [string, string][] = [
      ["broken json", "{not json"],
      ["non-numeric y", JSON.stringify({ y: "x", h: 4000, at: 1 })],
      ["zero height", JSON.stringify({ y: 120, h: 0, at: 1 })],
      ["negative y", JSON.stringify({ y: -10, h: 4000, at: 1 })],
      ["negative height", JSON.stringify({ y: 120, h: -4000, at: 1 })],
      ["not an object", JSON.stringify(42)],
    ];
    for (const [label, value] of bad) {
      const s = createSandbox({
        ctx: { docId: "doc.html" },
        html: EMPTY_DOC_HTML,
        beforeLoad: (win) => {
          seedEntry(win, WS, "doc.html", value);
        },
      });
      const canvas = canvasOf(s);
      setMetrics(canvas, 4000, 800);
      fillDoc(s);
      expect(() => {
        s.hrd.restoreReadingPosition();
      }, label).not.toThrow();
      expect(canvas.scrollTop, label).toBe(0);
      s.dispose();
    }
  });

  it("should restore through the post-render mutation observer", async () => {
    const s = createSandbox({
      ctx: { docId: "doc.html" },
      html: EMPTY_DOC_HTML,
      beforeLoad: (win) => {
        seed(win, 333, 4000);
      },
    });
    const canvas = canvasOf(s);
    setMetrics(canvas, 4000, 800);
    fillDoc(s);
    await vi.waitFor(() => {
      expect(canvas.scrollTop).toBe(333);
    });
    s.dispose();
  });

  it("should attempt a restore only once per document", () => {
    const s = createSandbox({
      ctx: { docId: "doc.html" },
      html: EMPTY_DOC_HTML,
      beforeLoad: (win) => {
        seed(win, 120, 4000);
      },
    });
    const canvas = canvasOf(s);
    setMetrics(canvas, 4000, 800);
    fillDoc(s);
    s.hrd.restoreReadingPosition();
    expect(canvas.scrollTop).toBe(120);
    // A re-seeded value must not move the position for the same rendered document.
    seedEntry(s.window, WS, "doc.html", JSON.stringify({ y: 999, h: 4000, at: 8 }));
    canvas.scrollTop = 0;
    s.hrd.restoreReadingPosition();
    expect(canvas.scrollTop).toBe(0);
    s.dispose();
  });
});

describe("framed documents", () => {
  it("should never save or restore for a foreign document and leave the iframe untouched", () => {
    const s = createSandbox({
      ctx: { docId: "foreign.html" },
      html: FRAMED_HTML,
      beforeLoad: (win) => {
        // A stale key from before the fail-closed gate is deleted the moment the
        // framed mount commits — boot already ran that cleanup here.
        seedEntry(win, WS, "foreign.html", JSON.stringify({ y: 777, h: 5000, at: 1 }));
      },
    });
    fakeSchedule(s.window);
    const canvas = canvasOf(s);
    setMetrics(canvas, 5000, 800);
    canvas.scrollTop = 900;
    canvas.dispatchEvent(new s.window.Event("scroll"));

    const frame = mustGet(s.document, "#hr-foreign-frame");
    const sandboxBefore = frame.getAttribute("sandbox");
    const srcBefore = frame.getAttribute("src");

    s.hrd.bridgeNavigate("/open?doc=other.html");
    Object.defineProperty(s.document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    s.document.dispatchEvent(new s.window.Event("visibilitychange"));
    s.window.dispatchEvent(new s.window.Event("pagehide"));
    s.hrd.saveReadingPosition();
    s.hrd.restoreReadingPosition();

    // The stale key was cleaned at mount and nothing new was ever written.
    expect(posKeys(s.window)).toEqual([]);
    expect(canvas.scrollTop).toBe(900);
    expect(frame.getAttribute("sandbox")).toBe(sandboxBefore);
    expect(frame.getAttribute("src")).toBe(srcBefore);
    expect(frame.getAttribute("srcdoc")).toBeNull();
    s.dispose();
  });

  it("should write nothing when visibility hides the page before the framed mount commits", () => {
    // The race the verifier measured (~83ms after commit): mountForeign has not
    // set data-hr-doc yet, so the DOM looks like an unmanaged shell — the old
    // gate read that as "managed" and leaked hrd_pos_<ws>_foreign.pdf.
    const s = createSandbox({ ctx: { docId: "foreign.pdf" }, html: EMPTY_DOC_HTML });
    const canvas = canvasOf(s);
    setMetrics(canvas, 600, 600);
    Object.defineProperty(s.document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    s.document.dispatchEvent(new s.window.Event("visibilitychange"));
    s.window.dispatchEvent(new s.window.Event("pagehide"));
    s.hrd.saveReadingPosition();
    expect(posKeys(s.window)).toEqual([]);
    s.dispose();
  });

  it("should write nothing on pagehide after framed teardown cleared the marker", () => {
    // The second race: the app's destroy removes data-hr-doc (foreign.ts) before
    // our pagehide listener runs — the marker-less document must still read framed.
    const s = createSandbox({ ctx: { docId: "foreign.pdf" }, html: FRAMED_HTML });
    const canvas = canvasOf(s);
    setMetrics(canvas, 600, 600);
    mustGet(s.document, "#hr-root").removeAttribute("data-hr-doc");
    s.window.dispatchEvent(new s.window.Event("pagehide"));
    s.hrd.saveReadingPosition();
    expect(posKeys(s.window)).toEqual([]);
    s.dispose();
  });

  it("should delete a leaked key the moment the framed mount commits", async () => {
    const s = createSandbox({
      ctx: { docId: "foreign.pdf" },
      html: EMPTY_DOC_HTML,
      beforeLoad: (win) => {
        seedEntry(win, WS, "foreign.pdf", JSON.stringify({ y: 10, h: 600, at: 1 }));
      },
    });
    mustGet(s.document, "#hr-root").setAttribute("data-hr-doc", "framed");
    await vi.waitFor(() => {
      expect(posKeys(s.window)).toEqual([]);
    });
    s.dispose();
  });

  it("should not mark a document managed from an error page's text content", () => {
    // reportFailure writes plain text into #hr-doc — text children are not a
    // managed render and must not flip the classification.
    const s = createSandbox({ ctx: { docId: "foreign.pdf" }, html: EMPTY_DOC_HTML });
    mustGet(s.document, "#hr-doc").textContent = "打开失败：404";
    s.hrd.snapshotDocClass();
    s.hrd.saveReadingPosition();
    expect(posKeys(s.window)).toEqual([]);
    s.dispose();
  });
});

describe("storage keys", () => {
  it("should keep documents and workspaces on separate keys", () => {
    const s = createSandbox({ ctx: { docId: "doc.html" }, html: EMPTY_DOC_HTML });
    const canvas = canvasOf(s);
    setMetrics(canvas, 4000, 800);
    fillManagedDoc(s);

    canvas.scrollTop = 111;
    s.hrd.saveReadingPosition();
    // A real doc switch is a page load: the second doc gets its own snapshot.
    s.hrd.state.ctx.docId = "other.html";
    s.hrd.state["posManagedDoc"] = "other.html";
    canvas.scrollTop = 222;
    s.hrd.saveReadingPosition();
    expect(posKeys(s.window).sort()).toEqual([posKey(WS, "doc.html"), posKey(WS, "other.html")]);
    s.dispose();

    const other = createSandbox({ ctx: { workspace: "/tmp/other", docId: "doc.html" } });
    other.hrd.saveReadingPosition();
    expect(posKeys(other.window)).toEqual([posKey("/tmp/other", "doc.html")]);
    other.dispose();
  });

  it("should restore only the entry belonging to the active workspace", () => {
    const s = createSandbox({
      ctx: { docId: "doc.html" },
      html: EMPTY_DOC_HTML,
      beforeLoad: (win) => {
        seedEntry(win, WS, "doc.html", JSON.stringify({ y: 111, h: 4000, at: 1 }));
        seedEntry(win, "/tmp/other", "doc.html", JSON.stringify({ y: 222, h: 4000, at: 2 }));
      },
    });
    const canvas = canvasOf(s);
    setMetrics(canvas, 4000, 800);
    mustGet(s.document, "#hr-doc").innerHTML = "<p>x</p>";
    s.hrd.restoreReadingPosition();
    expect(canvas.scrollTop).toBe(111);
    s.dispose();
  });

  it.each(["__proto__.html", "📚.html", "a#b?c.html", "hasOwnProperty.html"])(
    "should save and restore for the docId %s as a plain key suffix",
    (docId) => {
      const s = createSandbox({ ctx: { docId }, html: EMPTY_DOC_HTML });
      const canvas = canvasOf(s);
      setMetrics(canvas, 4000, 800);
      fillManagedDoc(s);
      canvas.scrollTop = 321;
      s.hrd.saveReadingPosition();
      expect(s.window.localStorage.getItem(posKey(WS, docId))).not.toBeNull();

      canvas.scrollTop = 0;
      s.hrd.restoreReadingPosition();
      expect(canvas.scrollTop).toBe(321);
      s.dispose();
    },
  );
});

describe("500-entry cap", () => {
  const seedMany = (win: HrdWindow): void => {
    for (let i = 0; i < 500; i += 1) {
      win.localStorage.setItem(
        posKey(WS, `doc${String(i).padStart(3, "0")}.html`),
        JSON.stringify({ y: i, h: 100, at: i + 1 }),
      );
    }
    win.localStorage.setItem("hrd_tree_view_" + WS, "grid");
    win.localStorage.setItem(posKey(WS, "corrupt.html"), "not json at all");
  };

  it("should evict exactly the oldest entries by at once the 501st save lands", () => {
    const s = createSandbox({ ctx: { docId: "new.html" }, beforeLoad: seedMany });
    // 500 seeded plus one corrupt entry = 501 before the new save.
    expect(posKeys(s.window).length).toBe(501);
    s.hrd.saveReadingPosition();
    const keys = posKeys(s.window);
    expect(keys.length).toBe(500);
    expect(keys).toContain(posKey(WS, "new.html"));
    // The corrupt entry sorts as at=0 — the oldest — and goes first.
    expect(keys).not.toContain(posKey(WS, "corrupt.html"));
    expect(keys).not.toContain(posKey(WS, "doc000.html"));
    expect(keys).toContain(posKey(WS, "doc001.html"));
    expect(s.window.localStorage.getItem("hrd_tree_view_" + WS)).toBe("grid");
    s.dispose();
  });

  it("should count the cap across workspaces (per webview origin)", () => {
    const s = createSandbox({
      ctx: { docId: "new.html" },
      beforeLoad: (win) => {
        for (let i = 0; i < 300; i += 1) {
          win.localStorage.setItem(
            posKey(WS, `a${String(i).padStart(3, "0")}.html`),
            JSON.stringify({ y: 0, h: 1, at: 1000 + i }),
          );
        }
        for (let i = 0; i < 200; i += 1) {
          win.localStorage.setItem(
            posKey("/tmp/ws2", `b${String(i).padStart(3, "0")}.html`),
            JSON.stringify({ y: 0, h: 1, at: i + 1 }),
          );
        }
      },
    });
    s.hrd.saveReadingPosition();
    const keys = posKeys(s.window);
    expect(keys.length).toBe(500);
    // The globally-oldest entry (the ws2 set starts at at=1) is evicted first.
    expect(keys).not.toContain(posKey("/tmp/ws2", "b000.html"));
    expect(keys).toContain(posKey(WS, "new.html"));
    s.dispose();
  });
});
