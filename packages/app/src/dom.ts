// This layer owns: the `Host` interface + the only real DOM adapter `createDomHost(document)`.
// **No DOM lib reference** (this repo's tsconfig `lib` is ES2023 only): only structural types for
// "the members actually used" are declared here; `main.ts` passes the real `document`, so widgets
// depend only on `Host`/`NodeSpec`, never on the implementation.

import { escapeAttr } from "./escape-attr.ts";

export interface NodeSpec {
  readonly tag: string;
  readonly attrs?: Readonly<Record<string, string>>;
  readonly text?: string;
  readonly children?: readonly NodeSpec[];
}

/** Mirrors `@hreader/core`'s `TextAnchor`: app cannot depend on core (it would pull in node builtins), so only the structure is mirrored. */
export interface AnchorSpec {
  readonly exact: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly start: number;
}

/** Mirrors `@hreader/core`'s `ChunkKind | TextChunk` (same as above — pure structural mirror). */
export type DiffKind = "same" | "ins" | "del";

export interface DiffChunk {
  readonly kind: DiffKind;
  readonly text: string;
}

/** The two members we use from an event: `closest` and `value`. The real target is adapted via `Reflect`, without type assertions. */
export interface TargetLike {
  readonly closest?: (selector: string) => { getAttribute: (name: string) => string | null } | null;
  readonly value?: string;
  /** `event.key` for keydown/keyup (an event property, not a target one — the adapter pre-resolves it here). */
  readonly key?: string;
  /** `event.preventDefault` (a prototype method forwarded through the adapter): lets a widget swallow a default action, e.g. reroute a link click through the desktop bridge. */
  readonly preventDefault?: () => void;
  /** `[data-toc-id]` pre-resolved by `Host.on`: a widget reads only this field, never selector/attribute names. */
  readonly tocId?: string | undefined;
  /** `[data-hr-id]:not(article)` pre-resolved by `Host.on`: a body-block click reads only this field. */
  readonly blockId?: string | undefined;
}

/** The one member widgets read from a document-level event (a `securitypolicyviolation`'s `effectiveDirective`); a real event satisfies this structurally. */
export interface DocEventLike {
  readonly effectiveDirective?: string;
}

export interface Host {
  readonly text: (selector: string, value: string) => void;
  readonly attr: (selector: string, name: string, value: string | undefined) => void;
  readonly html: (selector: string, markup: string) => void;
  readonly cls: (selector: string, name: string, on: boolean) => void;
  readonly children: (selector: string, specs: readonly NodeSpec[]) => void;
  /** Split the whole HTML by `data-hr-id` into "block id → block innerHTML" (input for incremental body updates). */
  readonly blocks: (markup: string) => ReadonlyMap<string, string>;
  /** Replace only one block's innerHTML (no full reload, so scroll position is kept). */
  readonly blockHtml: (id: string, markup: string) => void;
  /** A block no longer exists in the new document: truly remove it from the DOM (**required** — a missing implementation leaks stale blocks). */
  readonly removeBlock: (id: string) => void;
  /** Sync blocks that were added, retagged, or reordered in the whole HTML, keeping untouched blocks and the selection. */
  readonly syncBlocks?: (markup: string) => void;
  readonly on: (
    selector: string,
    type: string,
    handler: (target: TargetLike) => void,
  ) => () => void;
  /**
   * Bind a listener on the document itself — events dispatched at `#document`, never at an
   * element (e.g. `securitypolicyviolation`, which a `frame-src` veto reports there, not on the iframe).
   * Optional — hosts without a document surface may omit it.
   */
  readonly onDocument?:
    | ((type: string, handler: (event: DocEventLike) => void) => () => void)
    | undefined;
  readonly scrollTo: (selector: string) => void;
  /** Focus a control (the search input when the panel opens); optional — fake hosts may omit it. */
  readonly focus?: (selector: string) => void;
  /** `document.activeElement`: a transient UI (the search panel) snapshots it on open and hands focus back on close. Optional — fake hosts may omit it. */
  readonly activeElement?: () => ElementLike | null;
  /** Whether the element at `selector` currently holds DOM focus (a hidden control must never keep it). Optional — fake hosts may omit it. */
  readonly focused?: (selector: string) => boolean;
  /** Release the DOM focus the element at `selector` holds (a no-op when it isn't focused). Optional — fake hosts may omit it. */
  readonly blur?: (selector: string) => void;
  /** All matching elements in document order (enumeration of step elements for present mode); **required** — a missing implementation means steps never appear. */
  readonly all: (selector: string) => readonly ElementLike[];
  /** Whether an anchor exists: a missing template anchor must **fail visibly**, never be silently skipped. Optional — fake hosts may omit it. */
  readonly has?: (selector: string) => boolean;
  readonly destroy: () => void;
}

/** Minimal structure of `document`: query, create elements, and the members that reach `<style>`/`<select>`. */
export interface DocumentLike {
  readonly body: { readonly getAttribute: (name: string) => string | null };
  /** `document.activeElement`: read fresh on every call; absent means the environment does not expose focus (restore/blur degrade to no-ops). */
  readonly activeElement?: ElementLike | null;
  readonly querySelector: (selector: string) => ElementLike | null;
  /** The sole source of `Host.all`; absent means the environment cannot enumerate (`all` returns empty). */
  readonly querySelectorAll?: (selector: string) => readonly ElementLike[];
  readonly createElement: (tag: string) => ElementLike;
  /** The three Fullscreen API pieces (enter / exit / current state): any one absent degrades the whole thing, and present mode falls back to "fill the viewport". */
  readonly documentElement?: { readonly requestFullscreen?: () => Promise<void> };
  readonly exitFullscreen?: () => Promise<void>;
  readonly fullscreenElement?: unknown;
  readonly addEventListener?: (type: string, handler: (event: DocEventLike) => void) => void;
  readonly removeEventListener?: (type: string, handler: (event: DocEventLike) => void) => void;
  /** Minimal `Range` declaration (for measuring in-block character offsets); absent means offsets are not measured. */
  readonly createRange?: () => {
    readonly selectNodeContents: (node: unknown) => void;
    readonly setEnd: (node: unknown, offset: number) => void;
    readonly toString: () => string;
  };
}

export interface ElementLike {
  readonly querySelectorAll: (selector: string) => readonly ElementLike[];
  readonly setAttribute: (name: string, value: string) => void;
  readonly removeAttribute: (name: string) => void;
  readonly getAttribute: (name: string) => string | null;
  innerHTML: string;
  textContent: string | null;
  value?: string;
  readonly tagName: string;
  readonly parentElement?: ElementLike | null;
  readonly nextElementSibling?: ElementLike | null;
  readonly classList: { readonly toggle: (name: string, on?: boolean) => void };
  readonly replaceChildren: (...nodes: ElementLike[]) => void;
  readonly appendChild: (node: ElementLike) => void;
  readonly insertBefore: (node: ElementLike, ref: ElementLike | null) => void;
  readonly replaceWith: (node: ElementLike) => void;
  readonly addEventListener: (
    type: string,
    handler: (event: { target: TargetLike }) => void,
  ) => void;
  readonly removeEventListener: (
    type: string,
    handler: (event: { target: TargetLike }) => void,
  ) => void;
  readonly remove?: () => void;
  readonly scrollIntoView?: (options: { block: "start" }) => void;
  readonly focus?: () => void;
  /** Release the DOM focus this element holds (a no-op when it isn't focused). */
  readonly blur?: () => void;
  /** `node.isConnected`: absent means the environment cannot report attachment (treated as connected). */
  readonly isConnected?: boolean;
}

const found = (root: DocumentLike, selector: string): ElementLike | undefined =>
  root.querySelector(selector) ?? undefined;

const paint = (root: DocumentLike, spec: NodeSpec): ElementLike => {
  const element = root.createElement(spec.tag);
  for (const [name, value] of Object.entries(spec.attrs ?? {})) element.setAttribute(name, value);
  if (spec.text !== undefined) element.textContent = spec.text;
  for (const child of spec.children ?? []) element.appendChild(paint(root, child));
  return element;
};

/** Theme CSS comments can contain a literal `<article …>` (e.g. the slides pagination comment):
 *  first mask these non-body regions with equal-length whitespace (preserving indexes), then
 *  locate the article start — otherwise the extracted "body" begins in the middle of a CSS
 *  comment, and the comment tail plus the rule text after it get parsed as stray elements that
 *  render at the top of the body. */
const stripHeadOf = (markup: string): string => {
  const masked = markup.replace(
    /<style\b[\s\S]*?<\/style>|<script\b[\s\S]*?<\/script>|<!--[\s\S]*?-->/giu,
    (region) => " ".repeat(region.length),
  );
  const start = masked.indexOf("<article");
  if (start === -1) return markup;
  const end = markup.lastIndexOf("</article>");
  return start <= end ? markup.slice(start, end + "</article>".length) : markup;
};

const syncHeadTheme = (root: DocumentLike, markup: string): void => {
  const css = /<style\b[^>]*\bid=["']hr-theme["'][^>]*>([\s\S]*?)<\/style>/iu.exec(markup)?.[1];
  const themeEl = css === undefined ? undefined : found(root, "#hr-theme");
  if (themeEl !== undefined && css !== undefined && themeEl.textContent !== css) {
    themeEl.textContent = css;
  }
};

const indexBlocks = (nodes: readonly ElementLike[]): Map<string, ElementLike> => {
  const index = new Map<string, ElementLike>();
  for (const node of nodes) {
    const id = node.getAttribute("data-hr-id");
    if (id !== null) index.set(id, node);
  }
  return index;
};

const parsedBlocksOf = (
  root: DocumentLike,
  markup: string,
  topOnly = false,
): Map<string, ElementLike> => {
  const box = root.createElement("div");
  // Detached `<div>` parsing: it never enters the live document (one of the controlled `innerHTML` use points).
  box.innerHTML = stripHeadOf(markup);
  const direct = topOnly ? box.querySelectorAll("article[data-hr-id] > [data-hr-id]") : [];
  // Skip the root `<article>` itself and index every addressable block in the document (for whole-block sync, prefer `<article>`'s direct children to keep the wrapper container).
  const nodes = direct.length > 0 ? direct : box.querySelectorAll("[data-hr-id]:not(article)");
  return indexBlocks(nodes);
};

const sameShape = (live: ElementLike, fresh: ElementLike): boolean =>
  live.tagName === fresh.tagName &&
  live.getAttribute("data-hr-component") === fresh.getAttribute("data-hr-component");

const placeBlock = (
  container: ElementLike,
  live: ElementLike | undefined,
  fresh: ElementLike,
  anchor: ElementLike | null,
): ElementLike => {
  if (live === undefined) {
    container.insertBefore(fresh, anchor);
    return fresh;
  }
  if (!sameShape(live, fresh)) {
    live.replaceWith(fresh);
    return fresh;
  }
  if (live.parentElement === container && live.nextElementSibling !== anchor) {
    container.insertBefore(live, anchor);
  }
  return live;
};

const syncAllBlocks = (root: DocumentLike, markup: string): void => {
  syncHeadTheme(root, markup);
  const container = found(root, "#hr-doc article[data-hr-id]") ?? found(root, "#hr-doc");
  if (container === undefined) return;
  const freshEntries = [...parsedBlocksOf(root, markup, true).entries()].reverse();
  let anchor: ElementLike | null = null;
  for (const [id, fresh] of freshEntries) {
    anchor = placeBlock(container, found(root, `[data-hr-id="${escapeAttr(id)}"]`), fresh, anchor);
  }
};

/** The half that is independent of structure/events (pure read-write). */
const paintOps = (
  root: DocumentLike,
): Pick<Host, "children" | "blocks" | "blockHtml" | "removeBlock" | "syncBlocks"> => ({
  children: (selector, specs) => {
    const element = found(root, selector);
    if (element !== undefined) element.replaceChildren(...specs.map((spec) => paint(root, spec)));
  },
  blocks: (markup) => {
    const index = new Map<string, string>();
    for (const [id, node] of parsedBlocksOf(root, markup)) index.set(id, node.innerHTML);
    return index;
  },
  blockHtml: (id, markup) => {
    const element = found(root, `[data-hr-id="${escapeAttr(id)}"]`);
    // Second use point: block-level replacement (content comes from the server and is already whitelisted; no full reload, so scroll position is kept).
    if (element !== undefined && element.innerHTML !== markup) element.innerHTML = markup;
  },
  removeBlock: (id) => {
    found(root, `[data-hr-id="${escapeAttr(id)}"]`)?.remove?.();
  },
  syncBlocks: (markup) => {
    syncAllBlocks(root, markup);
  },
});

/** The ops that only touch text/attributes/classes/focus. */
const textOps = (
  root: DocumentLike,
): Pick<
  Host,
  | "text"
  | "attr"
  | "html"
  | "cls"
  | "scrollTo"
  | "focus"
  | "activeElement"
  | "focused"
  | "blur"
  | "all"
  | "has"
> => ({
  text: (selector, value) => {
    const element = found(root, selector);
    if (element === undefined) return;
    if (element.textContent !== value) element.textContent = value;
    if (typeof element.value === "string" && element.value !== value) element.value = value;
  },
  attr: (selector, name, value) => {
    const element = found(root, selector);
    if (element === undefined) return;
    if (value === undefined) element.removeAttribute(name);
    else element.setAttribute(name, value);
  },
  html: (selector, markup) => {
    syncHeadTheme(root, markup);
    const clean = stripHeadOf(markup);
    const element = found(root, selector);
    if (element !== undefined && element.innerHTML !== clean) element.innerHTML = clean;
  },
  cls: (selector, name, on) => {
    found(root, selector)?.classList.toggle(name, on);
  },
  scrollTo: (selector) => {
    found(root, selector)?.scrollIntoView?.({ block: "start" });
  },
  focus: (selector) => {
    found(root, selector)?.focus?.();
  },
  activeElement: () => root.activeElement ?? null,
  focused: (selector) => {
    const element = found(root, selector);
    return element !== undefined && element === root.activeElement;
  },
  blur: (selector) => {
    found(root, selector)?.blur?.();
  },
  // A real `querySelectorAll` returns a NodeList — iterable but no array methods;
  // the declared `readonly ElementLike[]` contract must hold for `.includes` & co.
  all: (selector) => [...(root.querySelectorAll?.(selector) ?? [])],
  has: (selector) => found(root, selector) !== undefined,
});

export const createDomHost = (root: DocumentLike): Host => {
  const unbinders: (() => void)[] = [];

  const on: Host["on"] = (selector, type, handler) => {
    const element = found(root, selector);
    if (element === undefined) return () => undefined;
    // `value` and `closest` live on the real DOM's prototype chain — a plain object spread loses them: they must be forwarded explicitly with `this` preserved.
    const listener = (event: {
      target: TargetLike;
      key?: unknown;
      preventDefault?: () => void;
    }): void => {
      const target = event.target;
      const findClosest = target.closest;
      const closest =
        findClosest === undefined ? undefined : (sel: string) => findClosest.call(target, sel);
      handler({
        ...(target.value === undefined ? {} : { value: target.value }),
        ...(typeof event.key === "string" ? { key: event.key } : {}),
        ...(closest === undefined ? {} : { closest }),
        preventDefault: () => {
          event.preventDefault?.();
        },
        tocId: closest?.("[data-toc-id]")?.getAttribute("data-toc-id") ?? undefined,
        blockId: closest?.("[data-hr-id]:not(article)")?.getAttribute("data-hr-id") ?? undefined,
      });
    };
    element.addEventListener(type, listener);
    const off = (): void => {
      element.removeEventListener(type, listener);
    };
    unbinders.push(off);
    return off;
  };

  const onDocument: NonNullable<Host["onDocument"]> = (type, handler) => {
    root.addEventListener?.(type, handler);
    const off = (): void => {
      root.removeEventListener?.(type, handler);
    };
    unbinders.push(off);
    return off;
  };

  return {
    ...textOps(root),
    ...paintOps(root),
    on,
    onDocument,
    destroy: () => {
      for (const off of unbinders.splice(0)) off();
    },
  };
};
