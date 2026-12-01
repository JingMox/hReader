// This layer owns: present mode (one section per screen + in-page steps). All state lands in data attributes —
// `data-hr-present` (root), `data-hr-slide-state` (per page), `data-hr-step-state` (in-page elements);
// entrance animation and skinning belong to theme CSS — no transitions are painted here; fullscreen / hash / scroll reset are the only side effects, all via the injected shell.

import type { ElementLike, Host } from "../dom.ts";
import { escapeAttr } from "../escape-attr.ts";
import { releaseFocusInside } from "../focus.ts";
import type { ReaderIntent, ReaderState } from "../state.ts";
import { COPY } from "./copy.ts";
import type { Widget } from "./library.ts";

/** Browser environment present mode needs: fullscreen, address-bar hash. Either may be absent — the absent one degrades to a no-op. */
export interface PresentShell {
  readonly fullscreen?:
    | {
        readonly enter: () => void;
        readonly exit: () => void;
      }
    | undefined;
  readonly isFullscreen?: (() => boolean) | undefined;
  /** Exits present mode when native fullscreen was dismissed by Esc and `keydown` never reached us (otherwise we'd be stuck in present state). */
  readonly onFullscreenChange?: ((handler: () => void) => () => void) | undefined;
  /** `read()` returns the content after `#`; `write("")` clears the hash. */
  readonly hash?:
    | {
        readonly read: () => string;
        readonly write: (hash: string) => void;
      }
    | undefined;
}

interface PresentDeps {
  readonly host: Host;
  readonly parent: string;
  readonly shell: PresentShell;
  readonly onIntent: (intent: ReaderIntent) => void;
}

/** The second exit besides `update`: intercepts `presentAdvanced` **before** dispatch — if the page still has steps, play a step instead of turning the page. */
export interface PresentWidget extends Widget {
  readonly before: (intent: ReaderIntent) => boolean;
}

/** Hash page-number parameter: `#p=3` means page 3 (1-based, for humans). */
const PAGE_HASH = "p=";

/** @internal property tests call this directly: any string → `undefined | non-negative integer`, never NaN/negative. */
export const pageOfHash = (hash: string): number | undefined => {
  for (const part of hash.split("&")) {
    if (!part.startsWith(PAGE_HASH)) continue;
    const page = Number.parseInt(part.slice(PAGE_HASH.length), 10);
    return Number.isNaN(page) || page < 1 ? undefined : page - 1;
  }
  return undefined;
};

/** Rewrites only the `p=` segment; other hash params are kept verbatim (no fighting with existing/future hash uses).
 *  @internal property tests call this directly: round-trip consistency with `pageOfHash`. */
export const hashOfPage = (hash: string, page: number | undefined): string => {
  const parts = hash.split("&").filter((part) => part !== "" && !part.startsWith(PAGE_HASH));
  if (page !== undefined) parts.unshift(`${PAGE_HASH}${String(page + 1)}`);
  return parts.join("&");
};

const slideStateOf = (index: number, page: number): string =>
  index < page ? "past" : index === page ? "current" : "future";

/** The last already-revealed element is `current` (only it gets animated by the theme), earlier ones are `past`, unrevealed ones are `future`. */
const stepStateOf = (index: number, revealed: number): string =>
  index >= revealed ? "future" : index === revealed - 1 ? "current" : "past";

const slideSelector = (parent: string, id: string): string =>
  `${parent} [data-hr-id="${escapeAttr(id)}"]`;

/** The rails `data-hr-present` hides (the styles.css list), plus the document itself — non-current slides hide inside it, so a link focus in a past/future page must leave too. */
const presentHidden = (parent: string): readonly string[] => [
  `${parent} #hr-library`,
  `${parent} #hr-notes`,
  `${parent} #hr-ann-panel`,
  `${parent} #hr-statusbar`,
  `${parent} #hr-controls`,
  `${parent} #hr-doc`,
];

const applySteps = (steps: readonly ElementLike[], revealed: number): void => {
  steps.forEach((step, index) => {
    step.setAttribute("data-hr-step-state", stepStateOf(index, revealed));
  });
};

/** Root attribute value = the kind of the mounted `<article>`: reads the DOM, not the raw HTML — the theme CSS selector text
 *  itself contains `data-hr-kind="slides"`, so a string match over the whole source would misjudge everything as slides. */
const kindOf = (host: Host, parent: string): "slides" | "document" =>
  host.all(`${parent} article[data-hr-kind="slides"]`).length > 0 ? "slides" : "document";

export const mountPresent = (deps: PresentDeps): PresentWidget => {
  const { host, parent, shell, onIntent } = deps;
  host.text(`${parent} #hr-present-btn`, COPY.present);
  host.text(`${parent} #hr-present-exit`, COPY.presentExit);
  host.on(`${parent} #hr-present-btn`, "click", () => {
    onIntent({ kind: "presentEntered" });
  });
  host.on(`${parent} #hr-present-exit`, "click", () => {
    onIntent({ kind: "presentExited" });
  });

  const readHash = (): string => shell.hash?.read() ?? "";
  const writeHash = (page: number | undefined): void => {
    shell.hash?.write(hashOfPage(readHash(), page));
  };

  // Everything below is a "last render" mirror: `before` reads them before dispatch, which is exactly the current state.
  let active = false;
  let lastPage = 0;
  let lastPages: readonly string[] = [];
  let currentSteps: readonly ElementLike[] = [];
  let lastHtml = "";
  let inFullscreen = false;
  /** Hash page-restore is tried only once: leftover/hand-edited hash must not bounce the user back into present mode. */
  let resumed = false;
  let buttonShown: boolean | undefined;
  /** Steps already revealed per page (page → count); returning to an old page restores its progress. */
  const stepsByPage = new Map<number, number>();
  /** Every step element touched in present mode (not just the current page): on exit, attributes are cleared by this list, leaving no cross-page residue. */
  const touchedSteps = new Set<ElementLike>();

  shell.onFullscreenChange?.(() => {
    if (!inFullscreen || shell.isFullscreen?.() === true) return;
    inFullscreen = false;
    if (active) onIntent({ kind: "presentExited" });
  });

  const paintDom = (next: ReaderState): void => {
    const page = next.present.page;
    host.attr(parent, "data-hr-present", kindOf(host, parent));
    next.pages.forEach((id, index) => {
      host.attr(slideSelector(parent, id), "data-hr-slide-state", slideStateOf(index, page));
    });
    host.text(`${parent} #hr-present-pager`, `${String(page + 1)} / ${String(next.pages.length)}`);
    const id = next.pages[page];
    currentSteps = id === undefined ? [] : host.all(`${slideSelector(parent, id)} [data-hr-step]`);
    applySteps(currentSteps, stepsByPage.get(page) ?? 0);
    currentSteps.forEach((step) => touchedSteps.add(step));
    lastPages = next.pages;
    lastPage = page;
    writeHash(page);
  };

  const exitDom = (): void => {
    lastPages.forEach((id) => {
      host.attr(slideSelector(parent, id), "data-hr-slide-state", undefined);
    });
    touchedSteps.forEach((step) => {
      step.removeAttribute("data-hr-step-state");
    });
    touchedSteps.clear();
    currentSteps = [];
    stepsByPage.clear();
    host.attr(parent, "data-hr-present", undefined);
    // The shell is display:none again now — the exit button must not keep DOM
    // focus into the next keydown (#54 rule, same as every hidden container).
    releaseFocusInside(host, `${parent} #hr-present`);
    host.text(`${parent} #hr-present-pager`, "");
    writeHash(undefined);
    if (inFullscreen) {
      inFullscreen = false;
      shell.fullscreen?.exit();
    }
    // On returning to reading we land on the page just presented — attrs are gone, scrolling the normal document.
    const id = lastPages[lastPage];
    if (id !== undefined) host.scrollTo(slideSelector(parent, id));
  };

  const update = (next: ReaderState): void => {
    // No button until the page table arrives: a click now would emit presentEntered and be rejected by reduce (pages empty),
    // a dead key — the same gate as hash-restore waiting for `next.pages.length > 0`.
    const canPresent = kindOf(host, parent) === "slides" && next.pages.length > 0;
    if (canPresent !== buttonShown) {
      buttonShown = canPresent;
      host.attr(`${parent} #hr-present-btn`, "hidden", canPresent ? undefined : "");
      if (!canPresent) releaseFocusInside(host, `${parent} #hr-present-btn`);
    }
    if (next.documentHtml !== lastHtml) {
      lastHtml = next.documentHtml;
      stepsByPage.clear();
    }
    if (!next.present.active) {
      if (active) {
        exitDom();
      } else if (!resumed) {
        const page = pageOfHash(readHash());
        if (page === undefined) {
          // No valid page number in the hash: the restore chance is spent, never tried again.
          resumed = true;
        } else if (next.pages.length > 0) {
          // Emit the intent only once the page table is in place: bookkeeping frames (pages not back yet) commonly arrive first,
          // and `presentEntered` emitted then is just rejected by reduce while the restore chance burns for nothing.
          resumed = true;
          onIntent({ kind: "presentEntered", page });
          return;
        }
      }
      active = false;
      return;
    }
    if (!active) {
      // Entry frame: if the hash's page differs from the page about to be painted, jump first — the re-entry frame does the painting, avoiding a flash of the wrong page.
      const page = pageOfHash(readHash());
      if (page !== undefined && page !== next.present.page) {
        onIntent({ kind: "presentMoved", page });
        return;
      }
      // Present mode hides the other rails (and every non-current slide): the
      // clicked #hr-present-btn sits inside #hr-controls, so any focus held
      // inside the hiding chrome must release to the body before it paints.
      for (const hidden of presentHidden(parent)) releaseFocusInside(host, hidden);
      shell.fullscreen?.enter();
      inFullscreen = shell.fullscreen !== undefined;
    }
    paintDom(next);
    active = true;
  };

  const before = (intent: ReaderIntent): boolean => {
    if (intent.kind !== "presentAdvanced" || !active) return true;
    const revealed = stepsByPage.get(lastPage) ?? 0;
    if (revealed >= currentSteps.length) return true;
    stepsByPage.set(lastPage, revealed + 1);
    applySteps(currentSteps, revealed + 1);
    return false;
  };

  return { update, before };
};
