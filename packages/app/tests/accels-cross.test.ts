// This layer tests: cross-assertions between `packages/desktop/accels.json` (the sole source of truth for
// global shortcuts) and `src/keys.ts` (the in-app key map). Both packages have their own unit tests, but "the
// same key handled by both sides" is only visible across files: `keys.ts:24`'s `modified()` = `metaKey||ctrlKey||altKey`
// (**no Shift**) is the first gate, while `shortcut.rs::parse_accel` only guarantees a global key carries Cmd/Ctrl/Alt. Either side alone stays self-consistent; together they can fight over a key.
//
// Assertion plan:
// A1 every accelerator must carry a modifier `modified()` recognizes (Cmd/Ctrl/Alt): a global key without
//    them lives in the `modified()`-is-false world, same domain as the in-app reserved keys
//    (Escape / Shift+D / w / j / k / h / c) — exactly the `Shift+K` kind that "looks harmless but eats the Shift layer".
// A2 run it through `keys.ts`'s own `intentOf`: a key with Cmd/Ctrl/Alt must be short-circuited by `modified()` (no intent).
// A3 a global key must not occupy `Escape` (`shortcut.rs`'s `ReservedKey`), or the app never sees Escape again.
//
// Known limitation: accelerators use tauri's Code names (`"K"`), in-app keys use lowercase `event.key` (`"k"`),
// so A2 cannot prove a collision by string equality — only that short-circuiting happens. The real cross-file contract is A1/A3.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { intentOf, type KeyLike } from "../src/keys.ts";
import { stateOf } from "./support/fake-host.ts";

const ACCELS_JSON = join(import.meta.dirname, "..", "..", "desktop", "accels.json");

/** Modifiers `keys.ts:24` recognizes: if any of them is true, `intentOf` returns `undefined` on its first line. */
const MODIFIED_FLAGS: readonly string[] = [
  "CmdOrCtrl",
  "CommandOrControl",
  "Ctrl",
  "Control",
  "Alt",
  "Option",
];

const ESCAPE_CODE = "escape";

interface ParsedAccel {
  readonly alias: string;
  readonly text: string;
  readonly modifiers: readonly string[];
  readonly code: string;
}

const parseAccel = (alias: string, text: string): ParsedAccel => {
  const parts = text.split("+");
  const code = parts.at(-1) ?? "";
  return { alias, text, modifiers: parts.slice(0, -1), code };
};

/** Same convention as `shortcut.rs::parse_accel`: `code` is the last segment after `+`, everything else is a modifier. */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const loadAccels = (): readonly ParsedAccel[] => {
  const raw: unknown = JSON.parse(readFileSync(ACCELS_JSON, "utf8"));
  if (raw === null) return [];
  if (!isRecord(raw)) throw new Error("accels.json top level must be an object");
  return Object.entries(raw).map(([alias, value]) => {
    if (typeof value !== "string") throw new Error(`${alias} must be a string`);
    return parseAccel(alias, value);
  });
};

const ACCELS = loadAccels();

/** No modifier `modified()` recognizes = Shift only (or a bare key): exactly the kind of global key that is forbidden. */
const lacksModified = (accel: ParsedAccel): boolean =>
  accel.modifiers.filter((modifier) => MODIFIED_FLAGS.includes(modifier)).length === 0;

/** Translates an accelerator into the event `keys.ts` would see: CmdOrCtrl is meta on macOS, ctrl elsewhere. */
const eventOf = (accel: ParsedAccel): KeyLike => {
  const has = (names: readonly string[]): boolean =>
    accel.modifiers.some((modifier) => names.includes(modifier));
  return {
    key: accel.code,
    metaKey: has(["CmdOrCtrl", "CommandOrControl"]) && process.platform === "darwin",
    ctrlKey:
      has(["Ctrl", "Control"]) ||
      (has(["CmdOrCtrl", "CommandOrControl"]) && process.platform !== "darwin"),
    altKey: has(["Alt", "Option"]),
    shiftKey: has(["Shift"]),
  };
};

describe("accels.json × keys.ts · cross-assertions", () => {
  it("should find the accelerator file and parse it", () => {
    expect(ACCELS.length).toBeGreaterThan(0);
  });

  it.each(ACCELS.map((accel) => [accel.alias, accel] as const))(
    "should have %s carry a modifier keys.ts's modified() recognizes",
    (_alias, accel) => {
      // Only Shift left (or nothing at all) → `modified()` does not short-circuit → same domain as in-app reserved keys.
      expect(
        lacksModified(accel),
        `${accel.text} has only Shift left after removing Cmd/Ctrl/Alt`,
      ).toBe(false);
    },
  );

  it.each(ACCELS.map((accel) => [accel.alias, accel] as const))(
    "should have %s short-circuited by modified() (no intent in-app)",
    (_alias, accel) => {
      expect(intentOf(eventOf(accel), stateOf({ activeId: "hr-b" }))).toBeUndefined();
    },
  );

  it.each(ACCELS.map((accel) => [accel.alias, accel] as const))(
    "should keep %s from occupying Escape (shortcut.rs's ReservedKey)",
    (_alias, accel) => {
      expect(accel.code.toLowerCase()).not.toBe(ESCAPE_CODE);
    },
  );

  it("should keep Escape meaningful to the app (the reason it is reserved)", () => {
    expect(intentOf({ key: "Escape" }, stateOf())).toEqual({ kind: "panelClosed" });
  });

  it("should flag a bare Shift global key so adding Shift+K to accels.json goes red", () => {
    // Verifies the case above with the same criterion: `Shift+K` looks harmless, but `modified()` does not short-circuit in the webview,
    // so the Shift layer gets eaten by the global registration. Its `lacksModified` must be true.
    expect(lacksModified(parseAccel("stealFocus", "Shift+K"))).toBe(true);
    expect(lacksModified(parseAccel("showWindow", "CmdOrCtrl+Shift+H"))).toBe(false);
  });
});
