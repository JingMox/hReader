// This layer tests: every write point that splices `data-hr-id` / `data-toc-id` into a CSS selector must go through `escapeAttr`.
// A malicious/corrupt id (`"`, `]`, `\`) must not close the selector — unescaped it would make `querySelector` throw
// SyntaxError; worse, the whole `doc.changed` reload pipeline gets cut by that one exception.

import { describe, expect, it } from "vitest";

import { createDomHost } from "../src/dom.ts";
import { flashChanged } from "../src/flash.ts";
import { escapeAttr } from "../src/escape-attr.ts";
import { mountCanvas } from "../src/widgets/canvas.ts";
import { mountLibrary } from "../src/widgets/library.ts";
import { createFakeDocument, fakeElement } from "./support/fake-dom.ts";
import { createFakeHost, stateOf } from "./support/fake-host.ts";

const ROOT = "#hr-root";

/** Attack chars in three directions: the closing quote, the closing bracket, the backslash that eats the next char. */
const HOSTILE = 'a"b]c\\d';

const escaped = (id: string): string => `[data-hr-id="${escapeAttr(id)}"]`;

describe("selector escaping · ids spliced into selectors must go through escapeAttr", () => {
  it("should escape ids coming from the SSE changedNodes payload", () => {
    const fake = createFakeHost();
    flashChanged(fake.host, [HOSTILE], () => () => undefined);

    const selector = fake.calls.find((call) => call.op === "cls")?.args[0];
    expect(selector).toBe(escaped(HOSTILE));
  });

  it("should escape ids when the canvas toggles the active-block class", () => {
    const fake = createFakeHost();
    mountCanvas({
      host: fake.host,
      parent: ROOT,
      state: stateOf({ blocks: [] }),
      input: { html: "", themes: [] },
      onIntent: () => undefined,
    }).update(stateOf({ blocks: [HOSTILE], activeId: HOSTILE }));

    const selector = fake.calls.find(
      (call) => call.op === "cls" && String(call.args[0]).includes("data-hr-id"),
    )?.args[0];
    expect(selector).toBe(`${ROOT} ${escaped(HOSTILE)}`);
  });

  it("should escape toc ids when the library highlights and scrolls", () => {
    const fake = createFakeHost();
    mountLibrary(fake.host, ROOT, stateOf(), () => undefined).update(
      stateOf({ blocks: [HOSTILE], activeId: HOSTILE }),
    );

    const selector = fake.calls.find(
      (call) => call.op === "cls" && String(call.args[0]).includes("data-toc-id"),
    )?.args[0];
    expect(selector).toBe(`${ROOT} [data-toc-id="${escapeAttr(HOSTILE)}"]`);

    fake.fire(`${ROOT} #hr-toc`, "click", { tocId: HOSTILE });
    const scrolled = fake.calls.find((call) => call.op === "scrollTo")?.args[0];
    expect(scrolled).toBe(`${ROOT} ${escaped(HOSTILE)}`);
  });
});

describe("selector escaping · dom host's by-id addressing", () => {
  const docWith = (selector: string) => {
    const doc = createFakeDocument();
    const element = fakeElement("p");
    doc.bySelector.set(selector, element);
    return { doc, element };
  };

  it("should reach the element whose id contains selector metachars in blockHtml", () => {
    const { doc, element } = docWith(escaped(HOSTILE));
    createDomHost(doc).blockHtml(HOSTILE, "<em>x</em>");
    expect(element.innerHTML).toBe("<em>x</em>");
  });

  it("should reach the element whose id contains selector metachars in removeBlock", () => {
    const { doc, element } = docWith(escaped(HOSTILE));
    let removed = false;
    const target = { ...element, remove: () => (removed = true) };
    doc.bySelector.set(escaped(HOSTILE), target);
    createDomHost(doc).removeBlock(HOSTILE);
    expect(removed).toBe(true);
  });
});
