// This layer owns: the #54/#57 focus-release rule shared by every widget that hides a
// container — a hidden element must never keep DOM focus. Chrome only collects focus off a
// `display:none` element at the next rendering step, so a keydown landing in that window
// still targets the hidden element and the editable-target guard in `keys.ts` swallows it.

import type { Host } from "./dom.ts";

/**
 * Call this at every point that hides `container` (a `hidden` attribute, a class flip, or a
 * mode attribute hiding it wholesale). When DOM focus is inside — or on the container
 * itself, e.g. an iframe — release it: the focused element is blurred (Chrome only releases
 * the holder anyway) plus the container (a no-op on an unfocused element — hosts whose
 * elements cannot blur themselves still release). Focus lands back on `<body>` — the same
 * target #57 falls back to when no pre-open element can be restored.
 * "Inside" is containment (`${container} *`), never a focusable-kind list: iframes,
 * contenteditable, audio/video[controls], embed/object/area — whatever can hold focus,
 * including kinds added later. Hosts without `activeElement`/`focused` (test fakes)
 * degrade the whole check to a no-op.
 */
export const releaseFocusInside = (host: Host, container: string): void => {
  const active = host.activeElement?.() ?? null;
  if (active === null) return;
  const inside = host.all(`${container} *`);
  if (!inside.includes(active) && host.focused?.(container) !== true) return;
  active.blur?.();
  host.blur?.(container);
};
