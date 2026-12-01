// Visibility criterion (regression net): the template's **initial** hidden state is read from the file,
// later states replay the `attr(…, "hidden", …)` call sequence recorded by the fake Host —
// in a real browser "the button is visible" is equivalent to the attribute being removed, not "someone fired click".

import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { FakeHost } from "./fake-host.ts";

const TEMPLATE = readFileSync(join(import.meta.dirname, "..", "..", "static/index.html"), "utf8");

/** Whether the element with this id in the template carries `hidden` (a missing element counts as hidden too: unclickable). */
export const templateHiddenOf = (id: string): boolean => {
  const tag = new RegExp(`<[a-z]+[^>]*\\bid="${id}"[^>]*>`).exec(TEMPLATE)?.[0];
  return tag === undefined || /\shidden(?:\s|=|>)/.test(tag);
};

/** Replays `attr(…, "hidden", …)`: value `<removed>` means removed, anything else means attached. */
export const hiddenOf = (fake: FakeHost, id: string): boolean =>
  fake.calls
    .filter((call) => call.op === "attr" && call.args[0]?.endsWith(`#${id}`) === true)
    .filter((call) => call.args[1] === "hidden")
    .reduce((_previous, call) => call.args[2] !== "<removed>", templateHiddenOf(id));
