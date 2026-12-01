// This layer covers the G46 audit: every container the reader hides must release DOM
// focus held inside it — the same #54/#57 rule the search and meta panels already follow.
// Chrome keeps a now-hidden focused element as activeElement until the next rendering
// step, so a keydown landing in that window still targets the hidden control and the
// editable-target guard in `keys.ts` swallows it. happy-dom reproduces that semantics:
// `hidden`/`display:none` does not release focus and `blur()` returns it to `<body>`.
// Every test hides a container through the real user path (Esc / a control click / a
// mode toggle / teardown) and asserts focus lands back on `<body>`.

import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";

import type { IncomingMessage } from "../src/widgets/annotate.ts";
import { mountAnnotate } from "../src/widgets/annotate.ts";
import type { SidecarEntry } from "../src/annotate-proto.ts";
import { createDomHost, type DocumentLike, type Host } from "../src/dom.ts";
import { releaseFocusInside } from "../src/focus.ts";
import { intentOf } from "../src/keys.ts";
import { renderNotes, wireNotes } from "../src/notes-wire.ts";
import { mountForeign, type DocPermissions } from "../src/widgets/foreign.ts";
import { mountPresent } from "../src/widgets/present.ts";
import { mountStatusbar } from "../src/widgets/statusbar.ts";
import { createStore, type Store } from "../src/store.ts";
import { syncView } from "../src/wiring.ts";
import { fakeElement } from "./support/fake-dom.ts";
import { createFakeHost, stateOf } from "./support/fake-host.ts";

const ROOT = "#hr-root";
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Minimal element handle over happy-dom nodes (same convention as ann-panel.test.ts's QElement). */
interface El {
  readonly id: string;
  readonly hidden: boolean;
  readonly textContent: string | null;
  readonly classList: { contains: (name: string) => boolean };
  value?: string;
  getAttribute: (name: string) => string | null;
  dispatchEvent: (event: unknown) => boolean;
  click: () => void;
  focus: () => void;
  blur: () => void;
  querySelector: (selector: string) => El | null;
}

const docOf = (innerHTML: string): { win: Window; doc: DocumentLike } => {
  const win = new Window();
  win.document.body.innerHTML = innerHTML;
  return { win, doc: win.document as unknown as DocumentLike };
};

const q = (win: Window, selector: string): El | null =>
  win.document.querySelector(selector) as unknown as El | null;

const must = <T>(value: T | null | undefined, what: string): T => {
  if (value === null || value === undefined) throw new Error(`missing ${what}`);
  return value;
};

const activeId = (win: Window): string =>
  (win.document.activeElement as unknown as { id?: string } | null)?.id ?? "";

const keydown = (win: Window, target: El, key: string): void => {
  target.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true }));
};

/* ---------------------------------------------------------------- annotate popover */

interface AnnotateRig {
  readonly win: Window;
  readonly handle: ReturnType<typeof mountAnnotate>;
  readonly emit: (message: IncomingMessage) => void;
  readonly frameWindow: unknown;
  readonly entries: SidecarEntry[];
}

/** Standalone annotate mount: the popover ids plus a panel when `withPanel` is set. */
const annotateRig = (opts: { readonly withPanel?: boolean } = {}): AnnotateRig => {
  const { win, doc } = docOf(`
    <div id="hr-root">
      <button id="hr-annotate-btn" type="button"></button>
      <div id="hr-annotate-pop" hidden>
        <textarea id="hr-annotate-draft" hidden></textarea>
        <p id="hr-annotate-hint" hidden></p>
        <div id="hr-annotate-actions">
          <button id="hr-annotate-cancel" type="button"></button>
          <button id="hr-annotate-save" type="button" hidden></button>
        </div>
      </div>
      <aside id="hr-ann-panel" hidden>
        <h3 id="hr-ann-title"></h3>
        <p id="hr-ann-error"></p>
        <section class="ann-group"><h4 id="hr-ann-pending-title"></h4><ul id="hr-ann-pending"></ul></section>
        <section class="ann-group"><h4 id="hr-ann-resolved-title"></h4><ul id="hr-ann-resolved"></ul></section>
        <section id="hr-ann-group-lost" class="ann-group" hidden><h4 id="hr-ann-lost-title"></h4><ul id="hr-ann-lost"></ul></section>
        <p id="hr-ann-empty"></p>
      </aside>
    </div>`);
  const frameWindow = { frame: true };
  let emit: (message: IncomingMessage) => void = () => undefined;
  const entries: SidecarEntry[] = [];
  const handle = mountAnnotate({
    host: createDomHost(doc),
    parent: ROOT,
    io: {
      mint: () => Promise.resolve("/f/cap/doc.html?note=1"),
      list: () => Promise.resolve(entries),
      add: () => Promise.resolve(),
    },
    env: {
      onMessage: (handler) => {
        emit = handler;
        return () => undefined;
      },
      frameWindow: () => frameWindow,
      postToFrame: () => undefined,
      frameRect: () => ({ x: 0, y: 0, width: 800, height: 600 }),
      viewport: () => ({ width: 1024, height: 768 }),
    },
    frame: { setSandbox: () => undefined, navigate: () => undefined },
    sandboxOff: () => "",
    docSrc: () => "/s/doc.html",
    onError: () => undefined,
    schedule: (ms, run) => {
      const handle = setTimeout(run, ms);
      return () => {
        clearTimeout(handle);
      };
    },
    ...(opts.withPanel === true
      ? {
          panel: {
            io: {
              resolve: () => Promise.resolve(),
              reopen: () => Promise.resolve(),
              reply: () => Promise.resolve(),
              remove: () => Promise.resolve(),
            },
          },
        }
      : {}),
  });
  return {
    win,
    handle,
    emit: (message) => {
      emit(message);
    },
    frameWindow,
    entries,
  };
};

const entryOf = (over: Partial<SidecarEntry> = {}): SidecarEntry => ({
  id: "a1",
  status: "pending",
  note: "nota",
  exact: "texto",
  author: "user",
  createdAt: "2024-05-01T10:00:00Z",
  replies: [],
  relocation: { ok: true, start: 5, end: 10 },
  ...over,
});

/** Enter annotate mode through the toggle's real click (mint resolves on the microtask). */
const enterAnnotate = async (rig: AnnotateRig): Promise<void> => {
  must(q(rig.win, "#hr-annotate-btn"), "annotate button").click();
  await tick();
};

const selectionMsg = (rig: AnnotateRig): IncomingMessage => ({
  source: rig.frameWindow,
  origin: "null",
  data: {
    type: "hr-annotator/selection",
    version: 1,
    anchor: { exact: "texto", prefix: "", suffix: "", start: 0 },
    rect: { x: 4, y: 4, w: 40, h: 12 },
  },
});

describe("annotate popover · focus lifecycle", () => {
  it("should release the draft's focus to the body when Esc closes the popover", async () => {
    const rig = annotateRig();
    await enterAnnotate(rig);
    rig.emit(selectionMsg(rig));
    const pop = must(q(rig.win, "#hr-annotate-pop"), "annotate popover");
    const draft = must(q(rig.win, "#hr-annotate-draft"), "annotate draft");
    expect(pop.hidden).toBe(false);
    draft.focus();
    expect(activeId(rig.win)).toBe("hr-annotate-draft");

    keydown(rig.win, draft, "Escape");

    expect(pop.hidden).toBe(true);
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should release the draft's focus when the popover switches to the read-only hint", async () => {
    const rig = annotateRig();
    await enterAnnotate(rig);
    rig.emit(selectionMsg(rig));
    const draft = must(q(rig.win, "#hr-annotate-draft"), "annotate draft");
    draft.focus();
    expect(activeId(rig.win)).toBe("hr-annotate-draft");

    // selection-too-long repaints the popover in hint mode: draft and save hide
    // while the popover itself stays open — the draft's focus must still leave.
    rig.emit({
      source: rig.frameWindow,
      origin: "null",
      data: { type: "hr-annotator/selection-too-long" },
    });

    expect(draft.hidden).toBe(true);
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });
});

/* ---------------------------------------------------------------- ann panel */

describe("ann panel · focus lifecycle", () => {
  it("should release a focused card action to the body when annotate mode exits", async () => {
    const rig = annotateRig({ withPanel: true });
    rig.entries.push(entryOf());
    await enterAnnotate(rig);
    // hello → refreshHighlights → render: the panel cards are real buttons now.
    rig.emit({
      source: rig.frameWindow,
      origin: "null",
      data: { type: "hr-annotator/hello", version: 1 },
    });
    await tick();
    const action = must(
      q(rig.win, '#hr-ann-panel [data-hr-action="resolve"]'),
      "card resolve action",
    );
    action.focus();
    expect(activeId(rig.win)).not.toBe("hr-annotate-btn");

    must(q(rig.win, "#hr-annotate-btn"), "annotate button").click();

    const panel = must(q(rig.win, "#hr-ann-panel"), "ann panel");
    expect(panel.hidden).toBe(true);
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should release a focused card action to the body when the widget is destroyed", async () => {
    const rig = annotateRig({ withPanel: true });
    rig.entries.push(entryOf());
    await enterAnnotate(rig);
    rig.emit({
      source: rig.frameWindow,
      origin: "null",
      data: { type: "hr-annotator/hello", version: 1 },
    });
    await tick();
    const action = must(
      q(rig.win, '#hr-ann-panel [data-hr-action="resolve"]'),
      "card resolve action",
    );
    action.focus();

    // Document switch / normalize: boot tears the annotate widget down via destroy.
    rig.handle.destroy();

    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });
});

/* ---------------------------------------------------------------- note editor */

interface NotesRig {
  readonly win: Window;
  readonly store: Store;
}

/** The notes wiring exactly as boot assembles it: wireDom binds the controls, syncView syncs classes/hidden per state. */
const notesRig = (): NotesRig => {
  const { win, doc } = docOf(`
    <div id="hr-root">
      <aside id="hr-notes">
        <h3 id="hr-notes-title"></h3>
        <div id="hr-notes-actions"><button id="hr-note-btn" type="button" hidden></button></div>
        <div id="hr-note-editor">
          <label id="hr-note-draft-label"></label>
          <textarea id="hr-note-draft"></textarea>
          <div><button id="hr-note-submit" type="button"></button><button id="hr-note-cancel" type="button"></button></div>
        </div>
        <p id="hr-note-error"></p>
        <h4 id="hr-notes-pending-title"></h4><ul id="hr-notes-pending"></ul>
        <h4 id="hr-notes-resolved-title"></h4><ul id="hr-notes-resolved"></ul>
        <div id="hr-notes-body"></div>
        <section id="hr-diff"><h4 id="hr-diff-title"></h4><p id="hr-diff-status"></p><div id="hr-diff-chunks"></div></section>
      </aside>
    </div>`);
  const host = createDomHost(doc);
  const store = createStore(stateOf());
  const wired = wireNotes({
    host,
    notes: {
      io: {
        text: () => Promise.resolve(""),
        json: <T>(path: string, guard: (value: unknown) => value is T): Promise<T> =>
          Promise.reject(new Error(`unstubbed json ${path} ${String(guard)}`)),
      },
      fetchAnnotations: () => Promise.resolve({ annotations: [] }),
      textOf: () => "块文本",
    },
    reload: () => Promise.resolve(),
    store,
    pump: (task) => {
      void task();
    },
    dispatch: (intent) => {
      store.dispatch(intent);
    },
  });
  wired.wireDom();
  const host2 = host;
  store.subscribe(
    syncView({
      host: host2,
      widgets: [],
      renderNotes: (state) => {
        renderNotes(host2, state);
      },
    }),
  );
  return { win, store };
};

const selectThenEdit = (rig: NotesRig): void => {
  rig.store.dispatch({
    kind: "selectionMade",
    nodeId: "b1",
    anchor: { exact: "选中文本", prefix: "", suffix: "", start: 0 },
  });
  rig.store.dispatch({ kind: "annotateButton" });
};

describe("note editor · focus lifecycle", () => {
  it("should release the draft's focus to the body when the cancel button closes the editor", () => {
    const rig = notesRig();
    selectThenEdit(rig);
    const editor = must(q(rig.win, "#hr-note-editor"), "note editor");
    const draft = must(q(rig.win, "#hr-note-draft"), "note draft");
    expect(editor.classList.contains("sidenote-editor--open")).toBe(true);
    draft.focus();
    expect(activeId(rig.win)).toBe("hr-note-draft");

    must(q(rig.win, "#hr-note-cancel"), "note cancel").click();

    expect(editor.classList.contains("sidenote-editor--open")).toBe(false);
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should release the submit button's focus to the body when the submit closes the editor", () => {
    const rig = notesRig();
    selectThenEdit(rig);
    const draft = must(q(rig.win, "#hr-note-draft"), "note draft");
    draft.value = "批注";
    draft.dispatchEvent(new rig.win.Event("input", { bubbles: true }));
    const submit = must(q(rig.win, "#hr-note-submit"), "note submit");
    submit.focus();
    expect(activeId(rig.win)).toBe("hr-note-submit");

    submit.click();

    const editor = must(q(rig.win, "#hr-note-editor"), "note editor");
    expect(editor.classList.contains("sidenote-editor--open")).toBe(false);
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should keep the draft's focus across an unrelated sync while the editor is open", () => {
    const rig = notesRig();
    selectThenEdit(rig);
    const editor = must(q(rig.win, "#hr-note-editor"), "note editor");
    const draft = must(q(rig.win, "#hr-note-draft"), "note draft");
    expect(editor.classList.contains("sidenote-editor--open")).toBe(true);
    draft.focus();

    rig.store.dispatch({ kind: "conn", conn: "reconnecting" });

    expect(rig.win.document.activeElement).toBe(draft);
  });
});

describe("note button · focus lifecycle", () => {
  it("should release the button's focus to the body when the selection is cancelled", () => {
    const rig = notesRig();
    rig.store.dispatch({
      kind: "selectionMade",
      nodeId: "b1",
      anchor: { exact: "选中文本", prefix: "", suffix: "", start: 0 },
    });
    const button = must(q(rig.win, "#hr-note-btn"), "note button");
    expect(button.hidden).toBe(false);
    button.focus();
    expect(rig.win.document.activeElement).toBe(button);

    rig.store.dispatch({ kind: "annotateCancel" });

    expect(button.hidden).toBe(true);
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should keep the button's focus across a sync while the selection target stays", () => {
    const rig = notesRig();
    rig.store.dispatch({
      kind: "selectionMade",
      nodeId: "b1",
      anchor: { exact: "选中文本", prefix: "", suffix: "", start: 0 },
    });
    const button = must(q(rig.win, "#hr-note-btn"), "note button");
    button.focus();

    rig.store.dispatch({ kind: "conn", conn: "reconnecting" });

    expect(rig.win.document.activeElement).toBe(button);
  });
});

/* ---------------------------------------------------------------- immersive mode */

interface ImmersiveRig {
  readonly win: Window;
  readonly store: Store;
}

/** The real statusbar + syncView pair: the button's click emits the same intent the `i` key produces. */
const immersiveRig = (): ImmersiveRig => {
  const { win, doc } = docOf(`
    <div id="hr-root">
      <button id="hr-immersive-exit" type="button" disabled></button>
      <aside id="hr-library"><input id="hr-search" type="search" disabled /><ul id="hr-toc"></ul></aside>
      <main id="hr-canvas">
        <div id="hr-controls">
          <label id="hr-theme-label"></label><select id="hr-theme-select" disabled></select>
          <span id="hr-focus-label"></span><button id="hr-present-btn" type="button" hidden></button>
        </div>
        <article id="hr-doc"></article>
      </main>
      <div id="hr-present"><span id="hr-present-pager"></span><button id="hr-present-exit" type="button"></button></div>
      <aside id="hr-notes"><button id="hr-note-btn" hidden></button><div id="hr-note-editor"><textarea id="hr-note-draft"></textarea></div><section id="hr-diff"></section></aside>
      <aside id="hr-ann-panel" hidden><button type="button"></button></aside>
      <footer id="hr-statusbar">
        <span id="hr-conn"></span><span id="hr-version"></span>
        <span id="hr-perms" hidden><button id="hr-perm-scripts" type="button"></button><button id="hr-perm-network" type="button"></button></span>
        <button id="hr-meta-btn" type="button" disabled></button>
        <button id="hr-immersive-btn" type="button" disabled></button>
        <span id="hr-shortcuts"></span><span id="hr-hint"></span>
      </footer>
      <div id="hr-foreign" hidden><button id="hr-foreign-action" type="button"></button></div>
    </div>`);
  const host = createDomHost(doc);
  const store = createStore(stateOf());
  const statusbar = mountStatusbar(host, ROOT, (intent) => {
    store.dispatch(intent);
  });
  store.subscribe(syncView({ host, widgets: [statusbar] }));
  return { win, store };
};

describe("immersive mode · focus lifecycle", () => {
  it("should release the immersive button's focus to the body when its click hides the statusbar", () => {
    const rig = immersiveRig();
    const button = must(q(rig.win, "#hr-immersive-btn"), "immersive button");
    button.focus();
    expect(activeId(rig.win)).toBe("hr-immersive-btn");

    button.click();

    expect(must(q(rig.win, "#hr-root"), "root").getAttribute("data-hr-immersive")).toBe("");
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should release focus held inside the notes rail when the i key hides the chrome", () => {
    const rig = immersiveRig();
    const draft = must(q(rig.win, "#hr-note-draft"), "note draft");
    draft.focus();
    expect(activeId(rig.win)).toBe("hr-note-draft");

    // The window-level `i` produces the same immersiveToggled the button emits.
    const intent = intentOf({ key: "i", target: null }, rig.store.get());
    expect(intent).toEqual({ kind: "immersiveToggled" });
    rig.store.dispatch(must(intent, "immersive intent"));

    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should release the exit button's focus to the body when its click exits immersive", () => {
    const rig = immersiveRig();
    rig.store.dispatch({ kind: "immersiveToggled" });
    // The exit is a direct child of the root, display:none only outside
    // immersive — it can hold focus exactly when the mode is on.
    const exit = must(q(rig.win, "#hr-immersive-exit"), "immersive exit");
    exit.focus();
    expect(activeId(rig.win)).toBe("hr-immersive-exit");

    exit.click();

    expect(rig.store.get().immersive).toBe(false);
    expect(must(q(rig.win, "#hr-root"), "root").getAttribute("data-hr-immersive")).toBeNull();
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should release the exit button's focus when the i key exits immersive", () => {
    const rig = immersiveRig();
    rig.store.dispatch({ kind: "immersiveToggled" });
    // Tab reaches the exit inside immersive; `i` then exits through the same
    // immersiveToggled the click emits — focus must still leave the now-hidden
    // button (it is not inside any IMMERSIVE_HIDDEN container).
    const exit = must(q(rig.win, "#hr-immersive-exit"), "immersive exit");
    exit.focus();
    expect(activeId(rig.win)).toBe("hr-immersive-exit");

    const intent = intentOf(
      { key: "i", target: { tagName: "BUTTON", isContentEditable: false } },
      rig.store.get(),
    );
    expect(intent).toEqual({ kind: "immersiveToggled" });
    rig.store.dispatch(must(intent, "immersive intent"));

    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should not re-enter immersive when a Space/Enter activation lands after exit", () => {
    const rig = immersiveRig();
    rig.store.dispatch({ kind: "immersiveToggled" });
    const exit = must(q(rig.win, "#hr-immersive-exit"), "immersive exit");
    exit.focus();
    exit.click();

    // Chrome activates the focused element on Space/Enter: clicking whatever
    // holds focus now is the faithful stand-in for that activation — a leaked
    // focus on the hidden exit button would silently re-enter immersive.
    (rig.win.document.activeElement as unknown as El).click();

    expect(rig.store.get().immersive).toBe(false);
  });
});

/* ---------------------------------------------------------------- present mode */

interface PresentRig {
  readonly win: Window;
  readonly store: Store;
}

/** A two-page slides document wired through the real present widget + store. */
const presentRig = (): PresentRig => {
  const { win, doc } = docOf(`
    <div id="hr-root">
      <aside id="hr-library"></aside>
      <aside id="hr-notes"></aside>
      <aside id="hr-ann-panel" hidden></aside>
      <div id="hr-controls"><button id="hr-present-btn" type="button" hidden></button></div>
      <main id="hr-canvas">
        <article id="hr-doc" data-hr-kind="slides">
          <section data-hr-id="p1"><p>第一页</p></section>
          <section data-hr-id="p2"><p>第二页</p></section>
        </article>
      </main>
      <div id="hr-present"><span id="hr-present-pager"></span><button id="hr-present-exit" type="button"></button></div>
      <footer id="hr-statusbar"><button id="hr-immersive-btn" type="button"></button></footer>
      <button id="hr-note-btn" hidden></button><div id="hr-note-editor"><textarea id="hr-note-draft"></textarea></div><section id="hr-diff"></section>
    </div>`);
  const host = createDomHost(doc);
  const store = createStore(stateOf());
  const present = mountPresent({
    host,
    parent: ROOT,
    shell: {},
    onIntent: (intent) => {
      store.dispatch(intent);
    },
  });
  store.subscribe((next) => {
    present.update(next);
  });
  store.subscribe(syncView({ host, widgets: [] }));
  store.dispatch({ kind: "blocksLoaded", blocks: [], outline: [], pages: ["p1", "p2"] });
  return { win, store };
};

describe("present mode · focus lifecycle", () => {
  it("should release the present button's focus to the body when entering hides the controls", () => {
    const rig = presentRig();
    const button = must(q(rig.win, "#hr-present-btn"), "present button");
    expect(button.hidden).toBe(false);
    button.focus();
    expect(activeId(rig.win)).toBe("hr-present-btn");

    button.click();

    expect(must(q(rig.win, "#hr-root"), "root").getAttribute("data-hr-present")).not.toBeNull();
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should release the exit button's focus to the body when present mode exits", () => {
    const rig = presentRig();
    must(q(rig.win, "#hr-present-btn"), "present button").click();
    expect(rig.store.get().present.active).toBe(true);
    const exit = must(q(rig.win, "#hr-present-exit"), "present exit");
    exit.focus();
    expect(activeId(rig.win)).toBe("hr-present-exit");

    exit.click();

    expect(must(q(rig.win, "#hr-root"), "root").getAttribute("data-hr-present")).toBeNull();
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should keep focus on the present exit when immersive joins during presentation", () => {
    const rig = presentRig();
    must(q(rig.win, "#hr-present-btn"), "present button").click();
    expect(rig.store.get().present.active).toBe(true);
    const exit = must(q(rig.win, "#hr-present-exit"), "present exit");
    exit.focus();
    expect(activeId(rig.win)).toBe("hr-present-exit");

    // The present shell stays painted under data-hr-immersive (the only visible
    // way out while presenting), so the hidden-container sweep must not pull a
    // still-visible control's focus out from under the user.
    rig.store.dispatch({ kind: "immersiveToggled" });

    expect(must(q(rig.win, "#hr-root"), "root").getAttribute("data-hr-immersive")).toBe("");
    expect(rig.win.document.activeElement).toBe(exit);
  });

  it("should leave present but stay immersed when the present exit is clicked inside immersive", () => {
    const rig = presentRig();
    must(q(rig.win, "#hr-present-btn"), "present button").click();
    rig.store.dispatch({ kind: "immersiveToggled" });
    const exit = must(q(rig.win, "#hr-present-exit"), "present exit");
    exit.focus();

    exit.click();

    expect(rig.store.get().present.active).toBe(false);
    expect(rig.store.get().immersive).toBe(true);
    expect(must(q(rig.win, "#hr-root"), "root").getAttribute("data-hr-present")).toBeNull();
    // The shell really is display:none now — its focus goes to the body, same as any other exit.
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });
});

/* ---------------------------------------------------------------- foreign shell */

const permsOf = (over: Partial<DocPermissions> = {}): DocPermissions => ({
  scripts: false,
  network: false,
  scriptsSource: "doc",
  networkSource: "doc",
  modes: { scripts: "per-doc", network: "per-doc" },
  ...over,
});

const foreignRig = (
  opts: { readonly annotate?: boolean } = {},
): { win: Window; handle: ReturnType<typeof mountForeign> } => {
  const { win, doc } = docOf(`
    <div id="hr-root">
      <div id="hr-foreign" hidden>
        <span id="hr-foreign-text"></span>
        <button id="hr-foreign-action" type="button"></button>
        <button id="hr-annotate-btn" type="button"></button>
        <span id="hr-foreign-error"></span>
      </div>
      <iframe id="hr-foreign-frame" hidden></iframe>
      <div id="hr-annotate-pop" hidden>
        <textarea id="hr-annotate-draft"></textarea><p id="hr-annotate-hint"></p>
        <button id="hr-annotate-cancel" type="button"></button><button id="hr-annotate-save" type="button"></button>
      </div>
      <div id="hr-controls"><label id="hr-theme-label"></label><select id="hr-theme-select" disabled></select></div>
      <footer id="hr-statusbar">
        <span id="hr-perms" hidden><button id="hr-perm-scripts" type="button"></button><button id="hr-perm-network" type="button"></button></span>
      </footer>
    </div>`);
  const host = createDomHost(doc);
  const frameWindow = { frame: true };
  const handle = mountForeign({
    host,
    parent: ROOT,
    docId: "deck.html",
    info: { cls: "foreign", scripts: true, permissions: permsOf(), frameUrl: "/f/capA/deck.html" },
    setPermissions: (patch) => Promise.resolve({ ...permsOf(), ...patch }),
    normalize: () => Promise.resolve(),
    theme: undefined,
    ...(opts.annotate === true
      ? {
          annotate: {
            io: {
              mint: () => Promise.resolve("/f/capA/deck.html?note=1"),
              list: () => Promise.resolve([]),
              add: () => Promise.resolve(),
            },
            env: {
              onMessage: () => () => undefined,
              frameWindow: () => frameWindow,
              postToFrame: () => undefined,
              frameRect: () => undefined,
              viewport: () => ({ width: 1024, height: 768 }),
            },
          },
        }
      : {}),
  });
  return { win, handle };
};

describe("foreign shell · focus lifecycle", () => {
  it("should release a focused banner action to the body on destroy", () => {
    const rig = foreignRig();
    const action = must(q(rig.win, "#hr-foreign-action"), "foreign action");
    action.focus();
    expect(activeId(rig.win)).toBe("hr-foreign-action");

    // Document switch / normalize: boot tears the foreign widget down via destroy.
    rig.handle.destroy();

    expect(must(q(rig.win, "#hr-foreign"), "foreign banner").hidden).toBe(true);
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should release a focused permission toggle to the body on destroy", () => {
    const rig = foreignRig();
    const toggle = must(q(rig.win, "#hr-perm-network"), "network toggle");
    toggle.focus();
    expect(activeId(rig.win)).toBe("hr-perm-network");

    rig.handle.destroy();

    expect(must(q(rig.win, "#hr-perms"), "perms").hidden).toBe(true);
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should release the frame's own focus to the body on destroy", () => {
    const rig = foreignRig();
    const frame = must(q(rig.win, "#hr-foreign-frame"), "foreign frame");
    // Clicking into a foreign document puts DOM focus on the iframe element itself.
    frame.focus();
    expect(activeId(rig.win)).toBe("hr-foreign-frame");

    rig.handle.destroy();

    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });

  it("should release the annotate toggle's focus to the body when a resync re-hides it", () => {
    const rig = foreignRig({ annotate: true });
    const button = must(q(rig.win, "#hr-annotate-btn"), "annotate button");
    expect(button.hidden).toBe(false);
    button.focus();
    expect(activeId(rig.win)).toBe("hr-annotate-btn");

    // A re-classified doc.info flips cls to normalizable: the annotate toggle is
    // foreign-only, so the repaint hides it while it still holds focus.
    rig.handle.syncInfo({ cls: "normalizable", scripts: true, permissions: permsOf() });

    expect(button.hidden).toBe(true);
    expect(rig.win.document.activeElement).toBe(rig.win.document.body);
  });
});

/* ------------------------------------------------- releaseFocusInside · focusables */

describe("releaseFocusInside · focusable coverage", () => {
  /** A real DOM host over happy-dom: the helper's own selector set is what's under test. */
  const releaseRig = (inner: string) => {
    const { win, doc } = docOf(`<div id="hr-root"><div id="box">${inner}</div></div>`);
    return { win, host: createDomHost(doc) };
  };

  it("should release an iframe descendant's focus when its container hides", () => {
    const { win, host } = releaseRig(`<iframe id="frame"></iframe>`);
    must(q(win, "#frame"), "iframe").focus();
    expect(activeId(win)).toBe("frame");

    releaseFocusInside(host, "#box");

    expect(win.document.activeElement).toBe(win.document.body);
  });

  it("should release a contenteditable descendant's focus when its container hides", () => {
    const { win, host } = releaseRig(`<div id="ed" contenteditable>body</div>`);
    must(q(win, "#ed"), "editable").focus();
    expect(activeId(win)).toBe("ed");

    releaseFocusInside(host, "#box");

    expect(win.document.activeElement).toBe(win.document.body);
  });

  it("should release a summary descendant's focus when its container hides", () => {
    const { win, host } = releaseRig(`<details open><summary id="sum">caption</summary></details>`);
    must(q(win, "#sum"), "summary").focus();
    expect(activeId(win)).toBe("sum");

    releaseFocusInside(host, "#box");

    expect(win.document.activeElement).toBe(win.document.body);
  });
});

/* ----------------------------------------------- releaseFocusInside · containment */

describe("releaseFocusInside · containment", () => {
  const releaseRig = (inner: string) => {
    const { win, doc } = docOf(`<div id="hr-root"><div id="box">${inner}</div></div>`);
    return { win, host: createDomHost(doc) };
  };

  // Every kind that can hold DOM focus but was missing from a hand-listed selector:
  // containment must cover whatever lives inside, enumerated or not.
  it.each([
    ["embed", `<embed id="missed">`],
    ["audio[controls]", `<audio id="missed" controls></audio>`],
    ["video[controls]", `<video id="missed" controls></video>`],
    ["object", `<object id="missed"></object>`],
    ["area[href]", `<map name="m"><area id="missed" href="#"></map><img usemap="#m">`],
  ])("should release a %s descendant's focus when its container hides", (_kind, markup) => {
    const { win, host } = releaseRig(markup);
    must(q(win, "#missed"), "missed kind").focus();
    expect(activeId(win)).toBe("missed");

    releaseFocusInside(host, "#box");

    expect(win.document.activeElement).toBe(win.document.body);
  });

  it("should release focus the container itself holds", () => {
    const { win, doc } = docOf(`<div id="hr-root"><iframe id="box"></iframe></div>`);
    const host = createDomHost(doc);
    const box = must(q(win, "#box"), "iframe container");
    box.focus();
    expect(win.document.activeElement).toBe(box);

    releaseFocusInside(host, "#box");

    expect(win.document.activeElement).toBe(win.document.body);
  });

  it("should leave focus outside the container alone", () => {
    const { win, doc } = docOf(
      `<div id="hr-root"><div id="box"><button id="inner">x</button></div><button id="outer">y</button></div>`,
    );
    const host = createDomHost(doc);
    const outer = must(q(win, "#outer"), "outer button");
    outer.focus();

    releaseFocusInside(host, "#box");

    expect(win.document.activeElement).toBe(outer);
  });
});

/* ------------------------------------------------ releaseFocusInside · fake hosts */

describe("releaseFocusInside · host degradation", () => {
  /** Full `Host` minus the focus members — fake-host with only the overrides a case needs. */
  const stubHost = (overrides: Partial<Host>): Host => ({
    ...createFakeHost().host,
    ...overrides,
  });

  it("should no-op when the host cannot report the active element at all", () => {
    const blurred: string[] = [];
    const host = stubHost({
      focused: () => true,
      blur: (selector) => {
        blurred.push(selector);
      },
    });

    releaseFocusInside(host, "#box");

    expect(blurred).toEqual([]);
  });

  it("should not blur anything when nothing holds focus", () => {
    const blurred: string[] = [];
    const host = stubHost({
      activeElement: () => null,
      focused: () => true,
      blur: (selector) => {
        blurred.push(selector);
      },
    });

    releaseFocusInside(host, "#box");

    expect(blurred).toEqual([]);
  });

  it("should still blur the container for hosts whose elements cannot blur themselves", () => {
    const holder = fakeElement("button");
    const blurred: string[] = [];
    const host = stubHost({
      activeElement: () => holder,
      focused: () => false,
      all: () => [holder],
      blur: (selector) => {
        blurred.push(selector);
      },
    });

    releaseFocusInside(host, "#box");

    expect(blurred).toEqual(["#box"]);
  });

  it("should no-op without throwing when the host cannot answer focused at all", () => {
    const holder = fakeElement("button");
    const host = stubHost({
      activeElement: () => holder,
      all: () => [],
    });

    expect(() => {
      releaseFocusInside(host, "#box");
    }).not.toThrow();
  });

  it("should release through the element's own blur when the host has no blur", () => {
    const holder = fakeElement("button");
    let blurred = 0;
    holder.blur = () => {
      blurred += 1;
    };
    const host = stubHost({
      activeElement: () => holder,
      all: () => [holder],
    });

    releaseFocusInside(host, "#box");

    expect(blurred).toBe(1);
  });
});
