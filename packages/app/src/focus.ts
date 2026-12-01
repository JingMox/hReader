// This layer owns: the #54/#57 focus-release rule shared by every widget that hides a
// container — a hidden element must never keep DOM focus. Chrome only collects focus off a
// `display:none` element at the next rendering step, so a keydown landing in that window
// still targets the hidden element and the editable-target guard in `keys.ts` swallows it.

import type { Host } from "./dom.ts";

/**
 * Call this at every point that hides `container` (a `hidden` attribute, a class flip, or a
 * mode attribute hiding it wholesale). When DOM focus is inside — or on the container
 * itself, e.g. an iframe — release it: every focusable inside is blurred and the container
 * blurred (a no-op on an unfocused element, so releasing the whole set is simpler than
 * finding the one holder — Chrome only releases the holder anyway). Focus lands back on
 * `<body>` — the same target #57 falls back to when no pre-open element can be restored.
 * Hosts without `activeElement`/`focused` (test fakes) degrade the whole check to a no-op.
 */
export const releaseFocusInside = (host: Host, container: string): void => {
  const active = host.activeElement?.() ?? null;
  if (active === null) return;
  const inside = host.all(
    `${container} input, ${container} textarea, ${container} button, ${container} a, ${container} select, ${container} iframe, ${container} summary, ${container} [contenteditable], ${container} [tabindex]`,
  );
  if (!inside.includes(active) && host.focused?.(container) !== true) return;
  for (const el of inside) el.blur?.();
  host.blur?.(container);
};
