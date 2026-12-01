// This layer owns: the list of anchors the UI template must have.
// "Function exists ≠ path reachable" — after `boot` mounts, each anchor is checked; a missing one
// **fails visibly** (statusbar + console.error), never silently skipped: one missing id in the
// template makes the whole interaction chain dead code.

import type { Host } from "./dom.ts";

export const REQUIRED_ANCHORS: readonly string[] = [
  // Skeleton
  "#hr-root",
  // Left column (library): title / search / TOC
  "#hr-library",
  "#hr-lib-title",
  "#hr-search",
  "#hr-toc-title",
  "#hr-toc",
  // Middle column (body + controls bar): theme stylesheet / controls labels / body
  "#hr-theme",
  "#hr-canvas",
  "#hr-controls",
  "#hr-theme-label",
  "#hr-theme-select",
  "#hr-focus-label",
  "#hr-doc",
  // Foreign/not-normalized document: banner (copy / action / error) + iframe host
  "#hr-foreign",
  "#hr-foreign-text",
  "#hr-foreign-action",
  "#hr-foreign-error",
  "#hr-foreign-frame",
  // Foreign annotations: banner toggle + selection popover (draft / hint / two buttons)
  "#hr-annotate-btn",
  "#hr-annotate-pop",
  "#hr-annotate-draft",
  "#hr-annotate-hint",
  "#hr-annotate-actions",
  "#hr-annotate-save",
  "#hr-annotate-cancel",
  // Foreign annotation panel (D55): title / error / pending / resolved / lost group / empty
  "#hr-ann-panel",
  "#hr-ann-title",
  "#hr-ann-error",
  "#hr-ann-pending",
  "#hr-ann-resolved",
  "#hr-ann-lost",
  "#hr-ann-group-lost",
  "#hr-ann-pending-title",
  "#hr-ann-resolved-title",
  "#hr-ann-lost-title",
  "#hr-ann-empty",
  // Library-search panel: input / hint line / the doc and annotation groups (titles are copy-driven too)
  "#hr-search-panel",
  "#hr-search-input",
  "#hr-search-hint",
  "#hr-search-docs",
  "#hr-search-docs-title",
  "#hr-search-docs-list",
  "#hr-search-anns",
  "#hr-search-anns-title",
  "#hr-search-anns-list",
  // Doc-metadata panel (info button): title / error / empty / tags group / source group
  "#hr-meta-panel",
  "#hr-meta-title",
  "#hr-meta-error",
  "#hr-meta-empty",
  "#hr-meta-tags-title",
  "#hr-meta-tags",
  "#hr-meta-tag-input",
  "#hr-meta-tag-hint",
  "#hr-meta-source-title",
  "#hr-meta-source-link",
  "#hr-meta-source-input",
  "#hr-meta-source-clear",
  // Present mode: entry button / overlay container / pager / exit
  "#hr-present-btn",
  "#hr-present",
  "#hr-present-pager",
  "#hr-present-exit",
  // Right column (sidenotes): title / selection button / editor / hints / two groups / diff
  "#hr-notes",
  "#hr-notes-title",
  "#hr-notes-actions",
  "#hr-note-btn",
  "#hr-note-editor",
  "#hr-note-draft",
  "#hr-note-error",
  "#hr-note-submit",
  "#hr-note-cancel",
  "#hr-notes-pending",
  "#hr-notes-resolved",
  "#hr-notes-body",
  "#hr-diff",
  "#hr-diff-chunks",
  "#hr-diff-status",
  // Bottom statusbar: connection / version / foreign permission toggles / doc-info entry / immersive entry / shortcuts / visible hint for `/`
  "#hr-statusbar",
  "#hr-conn",
  "#hr-version",
  "#hr-perms",
  "#hr-perm-scripts",
  "#hr-perm-network",
  "#hr-meta-btn",
  "#hr-immersive-btn",
  "#hr-shortcuts",
  "#hr-hint",
  // Fallback exit for immersive mode (top-edge hot-zone button; the only way out when the iframe
  // has focus and swallows Esc/i)
  "#hr-immersive-exit",
];

/** Anchors used only for container semantics: their content is filled by child elements or
 *  server-rendered markup; JS does not write to them directly.
 *  They must still exist in the template, but are not part of the "must have a write point" check.
 *
 *  Two sides of the same coin as `REQUIRED_ANCHORS`, so they share its source
 *  (`wiring-static.test.ts` also reads from here).
 *
 *  `#hr-search` is **not** here: it is just not wired yet, not a container. `disabled` keeps it
 *  from counting as an interactive element, while the write-point check still watches it (`boot`
 *  writes deferred copy into its `title` — a real write point); the day it gets wired, both rules
 *  relax together. */
export const CONTAINER_ANCHORS: readonly string[] = [
  "#hr-root",
  "#hr-library",
  "#hr-canvas",
  "#hr-controls",
  "#hr-notes-actions",
  "#hr-present",
  "#hr-annotate-actions",
];

/** Missing anchors (empty array = template complete); when `host.has` is absent (fake host),
 *  no check is done and an empty list is returned. */
export const missingAnchorsOf = (host: Pick<Host, "has">): readonly string[] => {
  const probe = host.has;
  if (probe === undefined) return [];
  // A fake host's `has` may throw on some selectors (tests cover this side explicitly):
  // a throw counts as "unknown", not as missing.
  const missing = (selector: string): boolean => {
    try {
      return !probe(selector);
    } catch {
      return false;
    }
  };
  return REQUIRED_ANCHORS.filter(missing);
};

/** The same set of missing anchors is reported only once (per process), so tests that boot
 *  repeatedly don't flood the output. */
let reported: string | undefined;

export const reportMissingAnchors = (
  host: Pick<Host, "text">,
  logger: (message: string) => void,
  missing: readonly string[],
): void => {
  if (missing.length === 0) return;
  const message = `UI 模板缺锚点: ${missing.join(", ")}`;
  if (reported === message) return;
  reported = message;
  logger(message);
  host.text("#hr-statusbar", message);
};
