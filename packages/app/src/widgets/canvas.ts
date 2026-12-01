// This layer owns: the middle column (body + controls bar). The body is injected **exactly once
// at mount**; afterwards block-level diff runs on `revision` and `blocks`: changed blocks get
// written, gone blocks get removed — `update` never resets the whole document.

import type { Host } from "../dom.ts";
import type { ReaderIntent, ReaderState } from "../state.ts";
import { escapeAttr } from "../escape-attr.ts";
import { COPY } from "./copy.ts";
import type { Widget } from "./library.ts";

interface CanvasInput {
  /** HTML of `GET /s/<docId>` (fetched by boot — canvas never fetches). */
  readonly html: string;
  readonly themes: readonly string[];
}

interface CanvasDeps {
  readonly host: Host;
  readonly parent: string;
  readonly state: ReaderState;
  readonly input: CanvasInput;
  readonly onIntent: (intent: ReaderIntent) => void;
}

const paintControls = (deps: CanvasDeps): void => {
  const { host, parent, input } = deps;
  host.text(`${parent} #hr-theme-label`, COPY.controlsTheme);
  host.text(`${parent} #hr-focus-label`, COPY.controlsFocus);
  host.children(
    `${parent} #hr-theme-select`,
    input.themes.map((theme) => ({ tag: "option", attrs: { value: theme }, text: theme })),
  );
};

/** Block-level diff: writes only existing blocks, removes vanished ones, and syncs added/retagged blocks; `revision` is the idempotence key. */
const diffBlocks = (host: Host, next: ReaderState, known: Set<string>): void => {
  const map = host.blocks(next.documentHtml);
  for (const id of known) if (!next.blocks.includes(id)) host.removeBlock(id);
  for (const id of next.blocks) {
    const markup = map.get(id);
    if (markup !== undefined) host.blockHtml(id, markup);
  }
  host.syncBlocks?.(next.documentHtml);
};

export const mountCanvas = (deps: CanvasDeps): Widget => {
  const { host, parent, input, onIntent, state } = deps;
  // The first `innerHTML`: body injection, once; afterwards only block-level updates happen.
  host.html(`${parent} #hr-doc`, input.html);
  paintControls(deps);
  host.on(`${parent} #hr-theme-select`, "change", (target) => {
    if (target.value !== undefined && target.value !== "") {
      onIntent({ kind: "themeSelected", theme: target.value });
    }
  });
  // The template ships the select `disabled` (the same pre-boot deferral as the
  // statusbar buttons): it may go live only now that the change handler exists.
  host.attr(`${parent} #hr-theme-select`, "disabled", undefined);
  host.on(`${parent} #hr-doc`, "click", (target) => {
    if (target.blockId !== undefined && target.blockId !== "") {
      onIntent({ kind: "scrollTo", id: target.blockId });
    }
  });

  let revision = state.revision;
  let known = new Set(state.blocks);
  let requested = state.themeRequested;

  const update = (next: ReaderState): void => {
    if (next.revision !== revision && next.documentHtml !== "") {
      diffBlocks(host, next, known);
      revision = next.revision;
      known = new Set(next.blocks);
    }
    if (next.themeRequested !== requested) {
      // The dropdown shows "the one the user picked"; on failure state reverts themeRequested to the actually applied value.
      host.attr(`${parent} #hr-theme-select`, "value", next.themeRequested);
      requested = next.themeRequested;
    }
    host.cls(`${parent} #hr-doc`, "canvas--focus", next.focus);
    for (const id of next.blocks) {
      host.cls(
        `${parent} [data-hr-id="${escapeAttr(id)}"]`,
        "doc__block--on",
        next.activeId === id,
      );
    }
  };

  return { update };
};
