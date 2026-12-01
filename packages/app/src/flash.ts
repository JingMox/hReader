// This layer owns: after `doc.changed`, "flash the changed blocks" — only add/remove a class on
// the DOM, reclaimed 2 seconds later by the **injected** timer.
// Pure wiring: `schedule` is injected by `boot` (the real implementation is `setTimeout`), so
// this is testable and has no globals.

import type { Host } from "./dom.ts";
import { escapeAttr } from "./escape-attr.ts";

/** Flash duration: 2 seconds. */
const FLASH_MS = 2000;

const FLASH_CLASS = "hr-flash";

export type Schedule = (ms: number, run: () => void) => () => void;

/** `changedNodes` in a `doc.changed` payload: only accept an array of strings; any deviation counts as empty (a dirty payload must not blank the screen). */
export const changedNodesOf = (raw: unknown): readonly string[] => {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const nodes: unknown = Reflect.get(parsed, "changedNodes");
  if (!Array.isArray(nodes)) return [];
  return nodes.filter((item): item is string => typeof item === "string" && item !== "");
};

/** Add the class to each block, then remove them one by one after `FLASH_MS`; the returned cancel is for destroy/tests. */
export const flashChanged = (
  host: Host,
  ids: readonly string[],
  schedule: Schedule,
): (() => void) => {
  const cancels = ids.map((id) => {
    const selector = `[data-hr-id="${escapeAttr(id)}"]`;
    host.cls(selector, FLASH_CLASS, true);
    return schedule(FLASH_MS, () => {
      host.cls(selector, FLASH_CLASS, false);
    });
  });
  return () => {
    for (const cancel of cancels) cancel();
  };
};
