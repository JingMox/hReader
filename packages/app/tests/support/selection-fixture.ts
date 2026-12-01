// This layer owns: the fixture for `main.ts`'s text-selection path — preset block/draft/submit button + one "real selection".
// Split out so each `it` in `main.test.ts` stays under `max-lines-per-function: 40`.

import { vi } from "vitest";

import { fakeElement, type FakeElement } from "./fake-dom.ts";
import { flush, install, stubs, until } from "./main-stubs.ts";

export const ROOT = "#hr-root";

/** Binding happens at startup: the block, draft box and submit button must all be in place before `load()`. */
export const seedNotesSurface = (text = "正文一"): FakeElement => {
  const block = fakeElement("p");
  block.attrs.set("data-hr-id", "hr-a");
  block.textContent = text;
  stubs.doc.bySelector.set(`${ROOT} [data-hr-id="hr-a"]`, block);
  stubs.doc.bySelector.set(`${ROOT} #hr-note-draft`, fakeElement("textarea"));
  stubs.doc.bySelector.set(`${ROOT} #hr-note-submit`, fakeElement("button"));
  return block;
};

/** Fake `Range`: `toString()` is "the prefix from block head to offset" (same semantics as the real browser measure). */
const rangeFactoryOf = (): (() => Record<string, unknown>) => {
  const range = {
    text: "",
    selectNodeContents(element: { readonly textContent: string | null }) {
      range.text = element.textContent ?? "";
    },
    setEnd(_node: unknown, offset: number) {
      range.text = range.text.slice(0, offset);
    },
    toString: () => range.text,
  };
  return () => ({ ...range });
};

/** `Shift+D` end-to-end fixture: real keydown → real notes-wire → server `/diff` (`max-lines-per-function: 40`). */
export const toggleDiffWithShiftD = async (input: {
  readonly respond: (url: string) => Response;
  readonly load: () => Promise<void>;
}): Promise<FakeElement> => {
  install("doc.html", "http://x/", input.respond);
  seedNotesSurface();
  const chunks = fakeElement("div");
  stubs.doc.bySelector.set(`${ROOT} #hr-diff-chunks`, chunks);
  await input.load();

  // First paint has no blocks; `doc.changed` rebuilds the block list from the model, `activeId` lands on `hr-a`, and the diff route gets a target.
  const source = stubs.sources[0];
  source?.onopen?.();
  const fetches = stubs.fetched.length;
  source?.fire("doc.changed", JSON.stringify({ changedNodes: ["hr-a"] }), "7");
  await until(() => stubs.fetched.length > fetches, "doc.changed-triggered model refetch");
  await flush();
  const beforeDiff = stubs.fetched.length;
  stubs.keyHandlers[0]?.({ key: "d", shiftKey: true });
  await until(() => stubs.fetched.length > beforeDiff, "Shift+D's diff request");
  await flush();
  return chunks;
};

/** Moves the whole chain "from boot to submit-complete" out of `it` (`max-lines-per-function: 40`). */
export const submitNoteWithSelection = async (input: {
  readonly respond: (url: string) => Response;
  readonly load: () => Promise<void>;
  readonly draft?: string;
}): Promise<void> => {
  install("doc.html", "http://x/", input.respond);
  const block = seedNotesSurface();
  await input.load();

  // `noteTarget` only has a value after the selection lands: write the draft and click submit for a real POST of an anchored annotation.
  selectInBlock(block, 0, 3, "正文一");
  stubs.mouseups[0]?.();
  await flush();
  stubs.doc.fire(`${ROOT} #hr-note-draft`, "input", { value: input.draft ?? "我的批注" });
  stubs.doc.fire(`${ROOT} #hr-note-submit`, "click", {});
  await flush();
};

export const selectInBlock = (
  block: FakeElement,
  start: number,
  end: number,
  text: string,
): void => {
  const closest = () => block;
  stubs.selection = {
    rangeCount: 1,
    getRangeAt: () => ({
      startContainer: text,
      startOffset: start,
      endContainer: text,
      endOffset: end,
    }),
    anchorNode: { parentElement: { closest } },
    anchorOffset: start,
    focusNode: null,
    focusOffset: end,
    focusNodeParent: { closest },
  };
  vi.stubGlobal("document", { ...stubs.doc, createRange: rangeFactoryOf() });
};
