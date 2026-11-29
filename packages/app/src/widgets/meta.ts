// This layer owns: the doc-metadata panel (opened by the statusbar meta button).
// Safety invariants: tag text and sourceUrl only ever land via `NodeSpec.text` →
// textContent / attribute setters, never innerHTML; a source URL renders as a link
// only when it re-parses as http/https on the client (defense in depth — the server
// already validates); `docId` lives in the injected fetch/post closures, never in a
// selector. Writes are deltas only ({addTags}/{removeTags}/{sourceUrl}) — a full
// `tags` list is never sent, so a concurrent agent write is never clobbered.

import type { ElementLike, Host, NodeSpec, TargetLike } from "../dom.ts";
import type { DocMetaReply } from "../guard.ts";
import type { ReaderIntent, ReaderState } from "../state.ts";
import { COPY } from "./copy.ts";
import type { Widget } from "./library.ts";

/** Same bounds as core's `DOC_META_LIMITS`: the client refuses a known-bad write
    without a request; the server's validation stays authoritative. */
const TAGS_MAX = 32;
const TAG_CODE_POINTS = 64;
const SOURCE_CODE_POINTS = 2048;

interface MetaDeps {
  readonly host: Host;
  readonly parent: string;
  /** `GET /api/doc/<id>/meta` wrapper; injected by `main.ts`/`boot.ts`, faked in tests. */
  readonly fetch: () => Promise<DocMetaReply>;
  /** `POST /api/doc/<id>/meta` wrapper — delta bodies only. */
  readonly post: (body: Readonly<Record<string, unknown>>) => Promise<DocMetaReply>;
  /** Panel open/close goes through store intents (`metaOpened`/`panelClosed`). */
  readonly onIntent: (intent: ReaderIntent) => void;
  /** Desktop-shell external opener (`/open-external` bridge); absent = plain browser,
      where the `_blank` default carries the click. */
  readonly openExternal?: (url: string) => void;
}

export interface MetaPanel extends Widget {
  /** Refetch + re-render while open (the `doc.meta` SSE hook); a no-op when closed. */
  readonly refresh: () => void;
}

/** `new URL` check mirroring `sourceUrlOf`: only a credential-free http/https URL may ever become a link. */
const httpUrlOf = (raw: string): URL | undefined => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  return (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === ""
    ? url
    : undefined;
};

export const mountMeta = (deps: MetaDeps): MetaPanel => {
  const { host, parent } = deps;
  // MP_* prefixes keep these selector consts from colliding with same-named ones in
  // other widgets (the static wiring check keys its table by const name).
  const MP_PANEL = `${parent} #hr-meta-panel`;
  const MP_TITLE = `${parent} #hr-meta-title`;
  const MP_ERROR = `${parent} #hr-meta-error`;
  const MP_EMPTY = `${parent} #hr-meta-empty`;
  const MP_TAGS_TITLE = `${parent} #hr-meta-tags-title`;
  const MP_TAGS = `${parent} #hr-meta-tags`;
  const MP_TAG_INPUT = `${parent} #hr-meta-tag-input`;
  const MP_TAG_HINT = `${parent} #hr-meta-tag-hint`;
  const MP_SOURCE_TITLE = `${parent} #hr-meta-source-title`;
  const MP_SOURCE_LINK = `${parent} #hr-meta-source-link`;
  const MP_SOURCE_INPUT = `${parent} #hr-meta-source-input`;
  const MP_SOURCE_CLEAR = `${parent} #hr-meta-source-clear`;

  let open = false;
  /** Last meta rendered — `undefined` until the first reply lands. */
  let meta: DocMetaReply | undefined;
  /** Monotonic request id shared by reads and writes: a late reply whose id no longer
      matches is dropped (a stale response never overwrites a fresher one). */
  let seq = 0;
  let pendingAdd = false;
  const pendingRemoves = new Set<string>();
  let pendingSource = false;
  /** The element that held DOM focus when the panel opened — restored on close (dialog semantics). */
  let restoreFocus: ElementLike | undefined;

  const error = (text: string): void => {
    host.text(MP_ERROR, text);
  };
  const tagHint = (text: string): void => {
    host.text(MP_TAG_HINT, text);
  };

  const chipSpec = (tag: string): NodeSpec => ({
    tag: "li",
    attrs: { class: "meta-tag" },
    children: [
      { tag: "span", attrs: { class: "meta-tag-text" }, text: tag },
      {
        tag: "button",
        attrs: {
          type: "button",
          class: "meta-tag-remove",
          "data-hr-meta-tag": tag,
          "aria-label": `${COPY.metaTagRemove} ${tag}`,
          ...(pendingRemoves.has(tag) ? { disabled: "" } : {}),
        },
        text: "×",
      },
    ],
  });

  const renderTags = (): void => {
    host.children(
      MP_TAGS,
      (meta?.tags ?? []).map((tag) => chipSpec(tag)),
    );
  };

  /** The link element only ever shows a URL as text; `href` exists solely when the URL
      re-validates as http(s) — a `javascript:`/`data:`/`file:` value renders as plain
      text and never navigates. */
  const renderSourceLink = (url: string | null): void => {
    if (url === null) {
      host.attr(MP_SOURCE_LINK, "hidden", "");
      host.attr(MP_SOURCE_LINK, "href", undefined);
      host.text(MP_SOURCE_LINK, "");
      return;
    }
    host.text(MP_SOURCE_LINK, url);
    host.attr(MP_SOURCE_LINK, "href", httpUrlOf(url)?.href);
    host.attr(MP_SOURCE_LINK, "hidden", undefined);
  };

  const render = (reply: DocMetaReply): void => {
    meta = reply;
    renderTags();
    renderSourceLink(reply.sourceUrl);
    host.text(MP_SOURCE_INPUT, reply.sourceUrl ?? "");
    const empty = reply.tags.length === 0 && reply.sourceUrl === null;
    // Rewrite the hint text — the loading copy must not survive into the empty state.
    if (empty) host.text(MP_EMPTY, COPY.metaEmpty);
    host.attr(MP_EMPTY, "hidden", empty ? undefined : "");
  };

  /** A late reply may still be the one that settles its pending flag — bookkeeping runs
      before the staleness drop so a dropped reply never leaves a control disabled.
      `ok` tells the caller whether the write landed: only a success may clear input text. */
  const writeMeta = (
    body: Readonly<Record<string, unknown>>,
    settle: (ok: boolean) => void,
  ): void => {
    const mine = (seq += 1);
    void deps.post(body).then(
      (reply) => {
        settle(true);
        if (mine !== seq || !open) return;
        error("");
        render(reply);
      },
      () => {
        settle(false);
        if (mine !== seq || !open) return;
        error(COPY.metaSaveError);
      },
    );
  };

  const addTag = (raw: string): void => {
    if (pendingAdd) return;
    const tag = raw.trim();
    if (tag === "") return;
    if ((meta?.tags.length ?? 0) >= TAGS_MAX) {
      tagHint(COPY.metaTagsFull);
      return;
    }
    if (Array.from(tag).length > TAG_CODE_POINTS) {
      tagHint(COPY.metaTagTooLong);
      return;
    }
    pendingAdd = true;
    host.attr(MP_TAG_INPUT, "disabled", "");
    writeMeta({ addTags: [tag] }, (ok) => {
      pendingAdd = false;
      host.attr(MP_TAG_INPUT, "disabled", undefined);
      // Only a landed write clears the field — a failure keeps the text for a retry.
      if (!ok) return;
      host.text(MP_TAG_INPUT, "");
      tagHint("");
    });
  };

  const removeTag = (tag: string): void => {
    if (pendingRemoves.has(tag)) return;
    pendingRemoves.add(tag);
    renderTags();
    writeMeta({ removeTags: [tag] }, () => {
      pendingRemoves.delete(tag);
      renderTags();
    });
  };

  /** The input keeps the stored URL: Enter/blur writes `{sourceUrl}`; an empty value
      restores the field instead of clearing (clearing is the explicit clear button). */
  const saveSource = (raw: string): void => {
    if (pendingSource) return;
    const url = raw.trim();
    const current = meta?.sourceUrl ?? "";
    if (url === current) return;
    if (url === "") {
      host.text(MP_SOURCE_INPUT, current);
      return;
    }
    if (Array.from(url).length > SOURCE_CODE_POINTS || httpUrlOf(url) === undefined) {
      error(COPY.metaSourceInvalid);
      return;
    }
    pendingSource = true;
    host.attr(MP_SOURCE_INPUT, "disabled", "");
    host.attr(MP_SOURCE_CLEAR, "disabled", "");
    writeMeta({ sourceUrl: url }, () => {
      pendingSource = false;
      host.attr(MP_SOURCE_INPUT, "disabled", undefined);
      host.attr(MP_SOURCE_CLEAR, "disabled", undefined);
    });
  };

  const clearSource = (): void => {
    if (pendingSource) return;
    pendingSource = true;
    host.attr(MP_SOURCE_INPUT, "disabled", "");
    host.attr(MP_SOURCE_CLEAR, "disabled", "");
    writeMeta({ sourceUrl: null }, () => {
      pendingSource = false;
      host.attr(MP_SOURCE_INPUT, "disabled", undefined);
      host.attr(MP_SOURCE_CLEAR, "disabled", undefined);
    });
  };

  const refresh = (): void => {
    if (!open) return;
    const mine = (seq += 1);
    void deps.fetch().then(
      (reply) => {
        if (mine !== seq || !open) return;
        render(reply);
      },
      () => {
        if (mine !== seq || !open) return;
        error(COPY.metaLoadError);
      },
    );
  };

  const onTagKey = (target: TargetLike): void => {
    if (target.key === "Enter") addTag(target.value ?? "");
    else if (target.key === "Escape") deps.onIntent({ kind: "panelClosed" });
  };

  const onSourceKey = (target: TargetLike): void => {
    if (target.key === "Enter") saveSource(target.value ?? "");
    else if (target.key === "Escape") deps.onIntent({ kind: "panelClosed" });
  };

  const onTagClick = (target: TargetLike): void => {
    const tag = target.closest?.("[data-hr-meta-tag]")?.getAttribute("data-hr-meta-tag");
    if (tag !== null && tag !== undefined) removeTag(tag);
  };

  const onLinkClick = (target: TargetLike): void => {
    // The desktop shell has no new-window path (no `on_new_window` handler): the click
    // is rerouted through the `/open-external` bridge so the shell hands the URL to the
    // system browser. In a plain browser the `_blank` default carries the click.
    if (deps.openExternal === undefined) return;
    const url = meta?.sourceUrl;
    if (url === undefined || url === null || httpUrlOf(url) === undefined) return;
    target.preventDefault?.();
    deps.openExternal(url);
  };

  const show = (): void => {
    // Snapshot before focus moves: hide() hands focus back to this element.
    restoreFocus = host.activeElement?.() ?? undefined;
    host.attr(MP_PANEL, "hidden", undefined);
    error("");
    tagHint("");
    if (meta === undefined) {
      host.text(MP_EMPTY, COPY.metaLoading);
      host.attr(MP_EMPTY, "hidden", undefined);
    } else {
      render(meta);
    }
    refresh();
    host.focus?.(MP_TAG_INPUT);
  };

  const hide = (): void => {
    // Bump the sequence so a read/write reply landing after close is dropped.
    seq += 1;
    host.attr(MP_PANEL, "hidden", "");
    const target = restoreFocus;
    restoreFocus = undefined;
    // #54 semantics generalized: ANY focusable inside the panel (both inputs, the
    // source link, the clear button, every chip ×) must release DOM focus on
    // close — a hidden element that keeps it swallows the next keydown through
    // the editable guard. `activeElement` may be absent in fake hosts — the
    // whole restore/blur path then degrades to a no-op.
    const active = host.activeElement?.() ?? null;
    const focusables = host.all(`${MP_PANEL} input, ${MP_PANEL} button, ${MP_PANEL} a`);
    if (active === null || !focusables.includes(active)) return;
    if (target !== undefined && target.isConnected !== false) target.focus?.();
    // blur() is a no-op on an unfocused element: releasing every panel control
    // is simpler than finding which one holds focus (Chrome only releases the
    // holder; the rest are harmless no-ops).
    for (const el of focusables) el.blur?.();
  };

  host.text(MP_TITLE, COPY.metaTitle);
  host.attr(MP_PANEL, "aria-label", COPY.metaTitle);
  host.text(MP_TAGS_TITLE, COPY.metaTags);
  host.text(MP_SOURCE_TITLE, COPY.metaSource);
  host.text(MP_EMPTY, "");
  host.text(MP_ERROR, "");
  host.text(MP_TAG_HINT, "");
  host.attr(MP_TAG_INPUT, "placeholder", COPY.metaTagPlaceholder);
  host.attr(MP_TAG_INPUT, "aria-label", COPY.metaTagAdd);
  host.attr(MP_SOURCE_INPUT, "placeholder", COPY.metaSourcePlaceholder);
  host.attr(MP_SOURCE_INPUT, "aria-label", COPY.metaSource);
  host.text(MP_SOURCE_CLEAR, COPY.metaSourceClear);

  host.on(MP_TAG_INPUT, "keydown", onTagKey);
  host.on(MP_SOURCE_INPUT, "keydown", onSourceKey);
  host.on(MP_SOURCE_INPUT, "blur", (target) => {
    saveSource(target.value ?? "");
  });
  host.on(MP_TAGS, "click", onTagClick);
  host.on(MP_SOURCE_CLEAR, "click", () => {
    clearSource();
  });
  host.on(MP_SOURCE_LINK, "click", onLinkClick);

  const update = (next: ReaderState): void => {
    if (next.metaOpen === open) return;
    open = next.metaOpen;
    if (open) show();
    else hide();
  };

  return { update, refresh };
};
