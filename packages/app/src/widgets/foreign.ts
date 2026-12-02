// This layer owns: iframe hosting, the trust banner, and the statusbar permission toggles for
// foreign / not-normalized documents.
// Foreign content only ever goes through `<iframe src="/s/<docId>">` — never innerHTML: the body
// does not land in the reader DOM, so block diff, annotations, and present mode naturally cannot
// reach it.

import type { DocEventLike, Host } from "../dom.ts";
import type { Schedule } from "../flash.ts";
import { releaseFocusInside } from "../focus.ts";
import { mountAnnotate, type AnnPanelIo, type AnnotateEnv, type AnnotateIo } from "./annotate.ts";
import { COPY } from "./copy.ts";

/** Legacy levels of the server's `trust` field (compatibility field): off = scripts do not run; local = scripts run. */
export type TrustLevel = "off" | "local";

/** Global permission mode: with allow/deny the per-doc record is ignored (toggles greyed out); with per-doc each document applies its own. */
export type PermissionMode = "allow" | "deny" | "per-doc";

/** Where an effective value comes from: doc = the per-document record; global = the global setting controls all. */
export type PermissionSource = "doc" | "global";

export interface DocPermissionModes {
  readonly scripts: PermissionMode;
  readonly network: PermissionMode;
}

/** Effective view shared by `info.permissions` and the `POST /permissions` reply (the two dimensions are independent). */
export interface DocPermissions {
  readonly scripts: boolean;
  readonly network: boolean;
  readonly scriptsSource: PermissionSource;
  readonly networkSource: PermissionSource;
  readonly modes: DocPermissionModes;
}

/** `POST /api/doc/:docId/permissions` request body: the two dimensions are independent; writing only one is allowed. */
export interface PermissionPatch {
  readonly scripts?: boolean;
  readonly network?: boolean;
}

export interface ForeignInput {
  readonly cls: "foreign" | "normalizable";
  /** Whether the document contains executable content (for the banner copy); whether it actually runs is governed by `permissions.scripts`. */
  readonly scripts: boolean;
  /** Effective permission view for foreign documents; absent for normalizable (permissions are meaningless there). */
  readonly permissions?: DocPermissions;
  /**
   * `/f/<cap>/<file>` frame entry minted by the server (multi-file pages);
   * absent on older servers — `srcOf` then falls back to the `/s/` redirect.
   */
  readonly frameUrl?: string;
}

/** Theme dropdown of the foreign shell: `POST /api/style` writes `<style id="hr-theme">` into the foreign file itself. */
export interface ForeignTheme {
  /** List from `GET /api/theme`; options are painted in server order. */
  readonly themes: readonly string[];
  /** Initial selection: the server default name (the theme actually in effect inside the file is not reported back — same convention as managed). */
  readonly current: string;
  /** Write-to-disk wrapper; resolve means server 200 (write-path failures must reject so the UI rolls back). */
  readonly apply: (id: string) => Promise<void>;
}

/** Navigation-gate state reported to the embedding shell (desktop): external navigation from the foreign iframe is allowed/denied by it. */
export interface DocGate {
  readonly docId: string;
  /** false = the current shell is not foreign (managed/empty workbench): the shell restores its default of handing external links to the system browser. */
  readonly foreign: boolean;
  /** Effective network dimension; only meaningful when foreign is true. */
  readonly network: boolean;
}

export interface ForeignDeps {
  readonly host: Host;
  readonly parent: string;
  readonly docId: string;
  readonly info: ForeignInput;
  /** Wrapper for `POST /permissions`; the resolved value is the server-confirmed effective view (write-path failures must reject). */
  readonly setPermissions: (patch: PermissionPatch) => Promise<DocPermissions>;
  /** `POST /normalize` + re-enter managed on success; failures must reject (the widget only pins the error onto the banner). */
  readonly normalize: () => Promise<void>;
  /** Theme-dropdown wiring; undefined = the control-bar theme slot is not wired (same when the list is empty). */
  readonly theme: ForeignTheme | undefined;
  /** When present, reports the navigation-gate state to the embedding shell (desktop); not wired in browsers. */
  readonly reportGate?: (gate: DocGate) => void;
  /** Annotate mode: `POST /annotate` + `…/sidecar` wrappers and the message env; absent = no annotate button. */
  readonly annotate?:
    | {
        readonly io: AnnotateIo;
        readonly env: AnnotateEnv;
        /** D55 side panel's write ops; absent = highlight popover only (no panel). */
        readonly panel?: { readonly io: AnnPanelIo } | undefined;
      }
    | undefined;
  /** The timer the annotate nav guard and the veto re-mount window run on; defaults to the real `setTimeout` (tests inject a manual clock). */
  readonly schedule?: Schedule | undefined;
}

export interface ForeignHandle {
  /** Reload the iframe when `doc.changed` arrives (swap the src parameter, no diff — foreign documents have no blocks). */
  readonly refresh: (revision?: string) => void;
  /**
   * Permissions/classification may change elsewhere (disk write, global-settings change): repaint the
   * banner, toggles and sandbox from the server info; sandbox/CSP are only sampled at navigation commit, so an effective-combo change must reload the iframe.
   */
  readonly syncInfo: (next: ForeignInput) => void;
  /** `doc.annotations` (SSE, this doc): repaint highlights in annotate mode; a no-op otherwise. */
  readonly annotationsChanged: () => void;
  /** D61 search hit → enter annotate mode (when needed) and select this sidecar entry. */
  readonly focusAnnotation: (id: string) => void;
  readonly destroy: () => void;
}

/** The real-clock `Schedule`: cancel-returning `setTimeout` (same contract as boot's default). */
const defaultSchedule: Schedule = (ms, run) => {
  const handle = setTimeout(run, ms);
  return () => {
    clearTimeout(handle);
  };
};

/** The sliding window the veto-driven re-mount runs on; the 3rd veto inside it stops re-mounting (same shape as annotate's pull-back guard). */
const VETO_WINDOW_MS = 10_000;
const VETO_LIMIT = 3;

export const mountForeign = (deps: ForeignDeps): ForeignHandle => {
  const { host, parent } = deps;
  // Uppercase selector names: the static wiring test only recognizes literals/ALL-CAPS constants; lowercase locals get flagged as "no write point".
  const BANNER = `${parent} #hr-foreign`;
  const TEXT = `${parent} #hr-foreign-text`;
  const ACTION = `${parent} #hr-foreign-action`;
  const ERROR = `${parent} #hr-foreign-error`;
  const FRAME = `${parent} #hr-foreign-frame`;
  const THEME_LABEL = `${parent} #hr-theme-label`;
  const THEME_SELECT = `${parent} #hr-theme-select`;
  const PERMS = `${parent} #hr-perms`;
  const PERM_SCRIPTS = `${parent} #hr-perm-scripts`;
  const PERM_NETWORK = `${parent} #hr-perm-network`;

  // info is mutable: after `doc.changed`/`permissions.changed`, syncInfo replaces it wholesale with the latest server value.
  let info = deps.info;
  let perms = info.permissions;
  let loads = 0;
  /** Count of self-initiated navigations: each of our `src` writes records one, and the `load` event cancels it; a load that cannot be cancelled = the document navigating itself. */
  let expectedLoads = 0;
  /** While a write request is in flight the action slot/toggles ignore further clicks: normalize/permissions are serialized. */
  let pending = false;
  /** Any write that lands after destroy is discarded: the banner has been returned, resurrecting it would pollute the next document's shell. */
  let dead = false;
  /** Live veto-driven re-mounts inside the sliding window; each expires VETO_WINDOW_MS after it lands (the same sliding-window count as annotate's pull-backs). */
  let vetoPulls = 0;
  /** The cancel handle of each live re-mount's expiry timer (indexes follow the veto order). */
  const vetoCancels: (() => void)[] = [];
  const resetVetoState = (): void => {
    vetoPulls = 0;
    for (const cancel of vetoCancels.splice(0)) cancel();
  };
  /** The one timer source the annotate pull-back guard and the veto re-mount window share. */
  const schedule = deps.schedule ?? defaultSchedule;

  const srcOf = (tag: string | undefined): string => {
    // Prefer the server's `/f/` entry (no 302 hop); `/s/` stays the fallback
    // for older servers. `info` is re-read per call so a resync's fresher
    // cap always wins over a stale, now-404ing one.
    const base = info.frameUrl ?? `/s/${encodeURIComponent(deps.docId)}`;
    return tag === undefined ? base : `${base}?r=${encodeURIComponent(tag)}`;
  };

  /** A frame navigation we initiate ourselves: record it before writing `src` so the following load event cancels correctly. */
  const frameNavigate = (src: string): void => {
    expectedLoads += 1;
    host.attr(FRAME, "src", src);
  };

  /**
   * The text currently in the error slot — every write funnels through
   * `setError` so the loop-exit notice can hold the slot: while the notice is
   * the current text, nav-blocked writes must not replace it. The hold ends
   * whenever another writer takes the slot (any `setError` call), and the
   * decided clears are annotate re-entry and reader-driven frame navigation.
   */
  let errorText = "";
  const setError = (text: string): void => {
    errorText = text;
    host.text(ERROR, text);
  };

  const reportError = (cause: unknown): void => {
    // The banner must be present on failure: normalize's re-entry path hides it first, so errors must bring it back.
    host.attr(BANNER, "hidden", undefined);
    setError(cause instanceof Error ? cause.message : String(cause));
  };

  /**
   * Security invariants (do not loosen):
   * - `allow-scripts` and `allow-same-origin` are always mutually exclusive — grant both and the
   *   foreign document can read same-origin cookies/storage and issue requests under our origin, voiding the sandbox;
   * - `allow-popups` / `allow-modals` / `allow-top-navigation` / `allow-forms` never appear.
   * The network dimension does not enter the sandbox: network closing is the server CSP's job; the sandbox only governs whether scripts run.
   */
  const sandboxOf = (): string => (perms?.scripts === true ? "allow-scripts" : "");

  /** Annotate sub-widget: absent deps.annotate = not mounted (button stays hidden, zero message surface). */
  const annotate =
    deps.annotate === undefined
      ? undefined
      : mountAnnotate({
          host,
          parent,
          io: deps.annotate.io,
          env: deps.annotate.env,
          frame: {
            setSandbox: (value) => {
              host.attr(FRAME, "sandbox", value);
            },
            navigate: frameNavigate,
          },
          sandboxOff: sandboxOf,
          docSrc: () => srcOf(undefined),
          onError: reportError,
          clearError: () => {
            setError("");
          },
          schedule,
          panel: deps.annotate.panel,
        });
  /** In annotate mode sandbox is always allow-scripts: syncInfo/applyPerms repaints must not write it back to the permission value. */
  const frameSandbox = (): string =>
    annotate?.isActive() === true ? "allow-scripts" : sandboxOf();

  const bannerTextOf = (): string => {
    if (info.cls === "normalizable") return COPY.normalizableBanner;
    const parts: string[] = [COPY.foreignBanner];
    if (perms?.scripts === true) parts.push(COPY.foreignScriptsOn);
    else if (info.scripts) parts.push(COPY.foreignScriptsOff);
    if (perms?.network === true) parts.push(COPY.foreignNetworkOn);
    return parts.join(" · ");
  };

  /** Only one action slot: normalizable gets "normalize"; foreign's "allow scripts" yields to the toggle's greyed-out hint when the global mode takes over. */
  const actionLabelOf = (): string | undefined => {
    if (info.cls === "normalizable") return COPY.normalizableAction;
    if (!info.scripts || perms?.modes.scripts !== "per-doc") {
      return undefined;
    }
    return perms.scripts ? COPY.foreignDisallow : COPY.foreignAllow;
  };

  const paintToggle = (
    selector: string,
    dim: "scripts" | "network",
    label: string,
    view: DocPermissions,
  ): void => {
    const on = view[dim];
    const controlled = view.modes[dim] !== "per-doc";
    host.text(selector, `${label}：${on ? "开" : "关"}`);
    host.attr(selector, "data-on", on ? "true" : "false");
    host.attr(selector, "aria-pressed", on ? "true" : "false");
    host.attr(selector, "disabled", controlled ? "" : undefined);
    host.attr(
      selector,
      "title",
      controlled ? COPY.permControlled : `为本文档${on ? "关闭" : "开启"}${label}`,
    );
  };

  const paint = (): void => {
    host.attr(BANNER, "hidden", undefined);
    host.text(TEXT, bannerTextOf());
    const label = actionLabelOf();
    host.attr(ACTION, "hidden", label === undefined ? "" : undefined);
    // A hidden control must not keep DOM focus (#54 rule): releasing is a no-op
    // whenever focus sits elsewhere.
    if (label === undefined) releaseFocusInside(host, ACTION);
    if (label !== undefined) host.text(ACTION, label);
    host.attr(FRAME, "sandbox", frameSandbox());
    // The statusbar toggles exist only for foreign documents: normalizable/managed have no authorizable dimension.
    const granted = info.cls === "foreign" && perms !== undefined;
    host.attr(PERMS, "hidden", granted ? undefined : "");
    if (!granted) releaseFocusInside(host, PERMS);
    if (granted && perms !== undefined) {
      paintToggle(PERM_SCRIPTS, "scripts", COPY.permScripts, perms);
      paintToggle(PERM_NETWORK, "network", COPY.permNetwork, perms);
    }
    annotate?.repaint(info.cls);
  };

  const refresh = (revision?: string): void => {
    if (dead) return;
    // A reader-driven navigation (doc.changed / reload): the decided clear for
    // a held loop-exit notice — the slot resets and nav-blocked may write
    // again. Skipped when the slot is already empty: a plain reload must not
    // add a gratuitous clear-write the write-counting pins would see.
    if (errorText !== "") setError("");
    // A fresh document load also starts the veto re-mount window over — the next storm gets its full budget again.
    resetVetoState();
    // In annotate mode doc.changed is not a src swap: the token is single-use, so re-mint and reload with the new frameUrl.
    if (annotate?.isActive() === true) {
      annotate.refresh();
      return;
    }
    // Use the event's revision for cache-bust when present; only then fall back to the local counter (a backstop that stays out of the normal path).
    const tag = revision ?? `n${String((loads += 1))}`;
    frameNavigate(srcOf(tag));
  };

  /**
   * A load we did not initiate: meta refresh / target=_self / location= took the document page away from /s/.
   * "Network" is all-in semantics — with it on, in-frame navigation proceeds; with it off, we pull back to /s/ and note the block on the banner.
   * No dead check is needed here: destroy unbinds this load listener first, so it cannot be dispatched after teardown.
   */
  const onFrameLoad = (): void => {
    if (expectedLoads > 0) {
      expectedLoads -= 1;
      // D89 known limitation: a navigation whose commit reaches the reader
      // before the annotate navigation's `load` event dispatches commits on
      // this credit — a parse-time `location=` or an immediate on-load redirect
      // (`load` + `setTimeout(0)`) supersedes the annotate navigation so its
      // `load` never fires — indistinguishable here from the intended
      // navigation's commit, so no pull-back is counted. The cost is bounded:
      // annotate mode stays on over a document without the annotator — no
      // annotation can land, nothing leaks, and the user can turn the mode
      // off. Every later uncredited load still counts toward the pull-back
      // limit below.
      return;
    }
    if (perms?.network === true) return;
    host.attr(BANNER, "hidden", undefined);
    // The loop-exit notice holds the slot until the user acts: the page keeps
    // looping after the exit, so nav-blocked would overwrite it ~instantly.
    if (errorText !== COPY.annotateLoopExit) setError(COPY.foreignNavBlocked);
    if (annotate?.isActive() === true) {
      annotate.pullBack();
      return;
    }
    frameNavigate(srcOf(undefined));
  };

  /**
   * A cross-origin self-navigation never reaches the wire: the shell's `frame-src 'self'` CSP vetoes it
   * pre-commit, Chrome reports the veto on the document as `securitypolicyviolation` (never on the iframe),
   * and the frame lands on an error page. With network off that error page's own load drives the reset as
   * usual, so here only the notice is written; with network on nothing else notices, so the veto also
   * re-mounts the doc — bounded by the same 3-in-10-s sliding window as the annotate pull-back guard: a
   * page that self-navigates on every load would otherwise drive an unbounded re-mount storm, so the
   * third veto inside the window leaves the notice shown and the frame on its last state, and a
   * reader-driven reload resets the count. While annotate mode is active it owns the error slot and the
   * minted frame — defer; once it has left with the loop notice held, the same hold applies as in
   * `onFrameLoad` — the notice is not overwritten. A form submission without `allow-forms` never reaches
   * this path: the sandbox blocks it before CSP, so no violation event fires and the page stays alive —
   * accepted. No dead check is needed here: destroy unbinds this listener first, so it cannot be
   * dispatched after teardown.
   */
  const onFrameViolation = (event: DocEventLike): void => {
    if (event.effectiveDirective !== "frame-src") return;
    if (annotate?.isActive() === true) return;
    host.attr(BANNER, "hidden", undefined);
    if (errorText !== COPY.annotateLoopExit) setError(COPY.foreignNavBlocked);
    if (perms?.network !== true) return;
    vetoPulls += 1;
    vetoCancels.push(
      schedule(VETO_WINDOW_MS, () => {
        vetoPulls -= 1;
      }),
    );
    // The third veto inside the window no longer re-mounts: the notice stays shown and the frame stays
    // on its last (error-page) state until the reader reloads.
    if (vetoPulls >= VETO_LIMIT) return;
    frameNavigate(srcOf(undefined));
  };

  /** Effective-combo change detection: sandbox and CSP are both sampled only at navigation, so an effective change without a reload changes nothing. */
  const effectiveOf = (p: DocPermissions | undefined): string =>
    `${p?.scripts === true ? "1" : "0"}${p?.network === true ? "1" : "0"}`;

  /** Push the current foreign shell's gate state to the embedding shell (the desktop arbitrates external navigation of the foreign iframe by it). */
  const reportGate = (): void => {
    deps.reportGate?.({
      docId: deps.docId,
      foreign: true,
      network: perms?.network === true,
    });
  };

  const applyPerms = (next: DocPermissions): void => {
    const changed = effectiveOf(next) !== effectiveOf(perms);
    perms = next;
    paint();
    reportGate();
    if (changed) refresh();
  };

  const writePerms = (patch: PermissionPatch): void => {
    pending = true;
    setError("");
    void deps.setPermissions(patch).then(
      (next) => {
        pending = false;
        if (dead) return;
        applyPerms(next);
      },
      (cause: unknown) => {
        pending = false;
        if (dead) return;
        reportError(cause);
      },
    );
  };

  const runAction = (): void => {
    if (pending) return;
    setError("");
    if (info.cls === "normalizable") {
      pending = true;
      void deps.normalize().then(
        () => {
          pending = false;
        },
        (cause: unknown) => {
          pending = false;
          if (dead) return;
          reportError(cause);
        },
      );
      return;
    }
    if (perms?.modes.scripts !== "per-doc") return;
    writePerms({ scripts: !perms.scripts });
  };

  const onToggle = (dim: "scripts" | "network") => (): void => {
    // disabled is the presentation layer; this is the same gate at the logic layer (the greyed-out source can be bypassed, so the check cannot be dropped).
    if (pending || info.cls !== "foreign" || perms === undefined) return;
    if (perms.modes[dim] !== "per-doc") return;
    writePerms(dim === "scripts" ? { scripts: !perms.scripts } : { network: !perms.network });
  };

  // `data-hr-doc` is the sole mode switch: hiding the sidebar/present shell and the full-bleed iframe all live in the style layer.
  host.attr(parent, "data-hr-doc", "framed");
  host.attr(FRAME, "title", COPY.foreignFrameTitle);
  // The foreign page gets no referrer: a referrer would leak intranet paths/session params to the embedded document.
  host.attr(FRAME, "referrerpolicy", "no-referrer");
  // Fullscreen API called by the foreign page itself: only enlarges the iframe, orthogonal to the sandbox, loosens no allow-*.
  host.attr(FRAME, "allow", "fullscreen");

  // Theme dropdown: "changing theme" for a foreign document writes `<style id="hr-theme">` into the file,
  // then reloads the iframe to bring the new theme in; a failed write rolls back the displayed value and pins the error on the banner.
  const theme = deps.theme;
  let selected = theme?.current ?? "";
  const settleWrite = (): void => {
    pending = false;
  };
  const onTheme = (target: { readonly value?: string }): void => {
    const next = target.value;
    if (theme === undefined || next === undefined || next === "" || next === selected || pending) {
      if (theme !== undefined) host.attr(THEME_SELECT, "value", selected);
      return;
    }
    pending = true;
    setError("");
    const previous = selected;
    selected = next;
    void theme.apply(next).then(
      () => {
        settleWrite();
        if (dead) return;
        refresh();
      },
      (cause: unknown) => {
        settleWrite();
        selected = previous;
        if (dead) return;
        host.attr(THEME_SELECT, "value", previous);
        reportError(cause);
      },
    );
  };

  // sandbox must precede the first src: navigation commits sample the sandbox flags at that moment,
  // and src-before-sandbox turns the first load into an unsandboxed one on bfcache/element-reuse paths.
  paint();
  if (theme !== undefined) {
    host.text(THEME_LABEL, COPY.controlsTheme);
    host.children(
      THEME_SELECT,
      theme.themes.map((id) => ({
        tag: "option",
        // The `selected` content attribute is the real first choice: select has no value content attribute,
        // so later attr("value") is only a synchronous write a fake host can assert (same convention as managed's canvas).
        attrs: { value: id, ...(id === selected ? { selected: "" } : {}) },
        text: id,
      })),
    );
    host.attr(THEME_SELECT, "value", selected);
  }
  frameNavigate(srcOf(undefined));
  host.attr(FRAME, "hidden", undefined);
  const offLoad = host.on(FRAME, "load", onFrameLoad);
  const offViolation = host.onDocument?.("securitypolicyviolation", onFrameViolation);
  const offAction = host.on(ACTION, "click", runAction);
  const offScripts = host.on(PERM_SCRIPTS, "click", onToggle("scripts"));
  const offNetwork = host.on(PERM_NETWORK, "click", onToggle("network"));
  const offTheme = theme === undefined ? () => undefined : host.on(THEME_SELECT, "change", onTheme);
  // The select ships `disabled` in the template (same pre-boot deferral as the managed canvas): it may go
  // live only once the change handler exists — a foreign doc without theme wiring keeps it inert.
  if (theme !== undefined) host.attr(THEME_SELECT, "disabled", undefined);
  reportGate();

  return {
    refresh,
    syncInfo: (next: ForeignInput): void => {
      if (dead) return;
      // A rotated cap (server restart) must reload even when the effective
      // combo is unchanged — otherwise the frame keeps a stale URL that 404s.
      const changed =
        effectiveOf(next.permissions) !== effectiveOf(perms) || next.frameUrl !== info.frameUrl;
      info = next;
      perms = next.permissions;
      paint();
      reportGate();
      if (changed) refresh();
    },
    annotationsChanged: () => {
      annotate?.annotationsChanged();
    },
    focusAnnotation: (id) => {
      annotate?.focusAnnotation(id);
    },
    destroy: () => {
      dead = true;
      annotate?.destroy();
      resetVetoState();
      offLoad();
      offViolation?.();
      offAction();
      offScripts();
      offNetwork();
      offTheme();
      host.attr(parent, "data-hr-doc", undefined);
      host.attr(BANNER, "hidden", "");
      host.attr(PERMS, "hidden", "");
      host.attr(FRAME, "hidden", "");
      // about:blank rather than removing src: scripts under allow-scripts only truly stop when the source changes.
      host.attr(FRAME, "src", "about:blank");
      // The hidden chrome (banner action, perm toggles, the frame itself) must
      // not keep DOM focus once it is display:none (#54 rule).
      releaseFocusInside(host, BANNER);
      releaseFocusInside(host, PERMS);
      releaseFocusInside(host, FRAME);
      // Foreign shell leaving (doc switch / normalize re-entering managed): hand back the gate so external links return to the system-browser default.
      deps.reportGate?.({ docId: deps.docId, foreign: false, network: false });
    },
  };
};
