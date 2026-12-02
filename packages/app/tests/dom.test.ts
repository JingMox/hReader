// This layer tests: `createDomHost` — mapping every `Host` method onto concrete `document` members,
// and "write only when it really changed" (equality short-circuit for text/html/blockHtml).

import { describe, expect, it, vi } from "vitest";

import { createDomHost, type NodeSpec } from "../src/dom.ts";
import {
  createFakeDocument,
  fakeElement,
  withBlocks,
  type FakeDocument,
  type FakeElement,
} from "./support/fake-dom.ts";

const docWith = (pairs: readonly (readonly [string, FakeElement])[]): FakeDocument => {
  const doc = createFakeDocument();
  for (const [selector, element] of pairs) doc.bySelector.set(selector, element);
  return doc;
};

describe("text/attr/html · write only on change", () => {
  it("should write text once and skip the identical value", () => {
    const element = fakeElement("span");
    const host = createDomHost(docWith([["#t", element]]));
    host.text("#t", "a");
    host.text("#t", "a");
    host.text("#missing", "b");
    expect(element.textContent).toBe("a");
  });

  it("should set and remove attributes, and ignore missing elements", () => {
    const element = fakeElement("div");
    const host = createDomHost(docWith([["#a", element]]));
    host.attr("#a", "data-x", "1");
    host.attr("#a", "data-x", undefined);
    host.attr("#missing", "data-x", "2");
    expect(element.getAttribute("data-x")).toBeNull();
  });

  it("should skip identical innerHTML but write a different one", () => {
    const element = fakeElement("div");
    const host = createDomHost(docWith([["#h", element]]));
    element.innerHTML = "<b>x</b>";
    element.htmlWrites.length = 0;
    host.html("#h", "<b>x</b>");
    host.html("#h", "<i>y</i>");
    host.html("#missing", "<i>z</i>");
    expect(element.innerHTML).toBe("<i>y</i>");
    expect(element.htmlWrites).toEqual(["<i>y</i>"]);
  });
});

describe("cls/scrollTo · optional elements do not blow up", () => {
  it("should toggle classes and tolerate a missing selector", () => {
    const element = fakeElement("div");
    const host = createDomHost(docWith([["#c", element]]));
    host.cls("#c", "on", true);
    host.cls("#missing", "on", true);
    expect(element.classes.get("on")).toBe(true);
  });

  it("should scroll only when the element has scrollIntoView", () => {
    const seen = fakeElement("div");
    const bare = fakeElement("div", false);
    const host = createDomHost(
      docWith([
        ["#f", seen],
        ["#b", bare],
      ]),
    );
    host.scrollTo("#f");
    host.scrollTo("#b");
    host.scrollTo("#missing");
    // Both arms must really run: with `scrollIntoView` → record once; without → silently no crash.
    expect(seen.calls).toEqual(["scroll:start"]);
    expect(bare.calls).toEqual([]);
  });

  it("should focus only when the element has a focus method", () => {
    const focus = vi.fn();
    const seen = { ...fakeElement("input"), focus };
    const bare = fakeElement("input");
    const host = createDomHost(
      docWith([
        ["#f", seen],
        ["#b", bare],
      ]),
    );
    host.focus?.("#f");
    host.focus?.("#b");
    host.focus?.("#missing");
    // With `focus` → one recorded call; absent/not found → silently no-op.
    expect(focus.mock.calls).toHaveLength(1);
  });

  it("should report the focused element and release it on blur", () => {
    const doc = createFakeDocument();
    const input = doc.element("input");
    const other = doc.element("input");
    doc.bySelector.set("#i", input);
    doc.bySelector.set("#o", other);
    const host = createDomHost(doc);

    expect(host.activeElement?.()).toBe(doc.body);
    expect(host.focused?.("#i")).toBe(false);
    input.focus?.();
    expect(host.activeElement?.()).toBe(input);
    expect(host.focused?.("#i")).toBe(true);
    expect(host.focused?.("#o")).toBe(false);
    expect(host.focused?.("#missing")).toBe(false);

    host.blur?.("#o");
    expect(doc.activeElement).toBe(input);
    host.blur?.("#i");
    expect(doc.activeElement).toBe(doc.body);
    expect(host.focused?.("#i")).toBe(false);
  });

  it("should report null when the document cannot expose an activeElement", () => {
    const host = createDomHost({
      body: { getAttribute: () => null },
      querySelector: () => null,
      createElement: () => fakeElement("div"),
    });
    expect(host.activeElement?.()).toBeNull();
    expect(host.focused?.("#i")).toBe(false);
  });
});

const SPECS: readonly NodeSpec[] = [
  { tag: "li", attrs: { class: "x" }, text: "一", children: [{ tag: "b", text: "二" }] },
  { tag: "li" },
];

describe("children/blocks/blockHtml · body increment", () => {
  it("should paint NodeSpec children into the container", () => {
    const container = fakeElement("ul");
    const doc = docWith([["#c", container]]);
    const host = createDomHost(doc);
    const specs = SPECS;
    host.children("#c", specs);
    host.children("#missing", specs);
    expect(container.children).toHaveLength(2);
    expect(container.children[0]?.getAttribute("class")).toBe("x");
    expect(doc.created.filter((element) => element.tag === "li")).toHaveLength(2);
    expect(doc.created.filter((element) => element.tag === "b")).toHaveLength(1);
  });

  it("should index blocks by data-hr-id and skip id-less nodes", () => {
    const doc = createFakeDocument();
    const host = createDomHost(doc);
    const named = fakeElement("p");
    named.setAttribute("data-hr-id", "hr-a");
    named.innerHTML = "<em>a</em>";
    const anonymous = fakeElement("p");
    const box = doc.createElement("div");
    withBlocks(box, [named, anonymous]);
    doc.createElement = () => box;
    const index = host.blocks("<p data-hr-id=hr-a>x</p>");
    expect([...index.entries()]).toEqual([["hr-a", "<em>a</em>"]]);
  });

  it("should replace only a changed block and ignore a missing one", () => {
    const block = fakeElement("p");
    const host = createDomHost(docWith([['[data-hr-id="hr-a"]', block]]));
    host.blockHtml("hr-a", "<em>new</em>");
    host.blockHtml("hr-a", "<em>new</em>");
    host.blockHtml("hr-z", "<em>other</em>");
    expect(block.innerHTML).toBe("<em>new</em>");
    expect(block.htmlWrites).toEqual(["<em>new</em>"]);
  });
});

const noop = (): void => undefined;

describe("on/destroy · listen and unbind", () => {
  it("should register, fire and unbind a handler", () => {
    const element = fakeElement("div");
    const host = createDomHost(docWith([["#o", element]]));
    const seen: string[] = [];
    const off = host.on("#o", "click", (target) => {
      seen.push(target.value ?? "");
    });
    element.fire("click", { value: "v" });
    off();
    element.fire("click", { value: "ignored" });
    expect(seen).toEqual(["v"]);
    expect(element.listeners).toEqual([]);
  });

  it("should forward a string event key and omit a non-string one", () => {
    const element = fakeElement("div");
    const host = createDomHost(docWith([["#o", element]]));
    const seen: (string | undefined)[] = [];
    host.on("#o", "keydown", (target) => {
      seen.push(target.key);
    });
    element.fire("keydown", {}, { key: "Escape" });
    element.fire("keydown", {});
    element.fire("keydown", {}, { key: 13 });
    expect(seen).toEqual(["Escape", undefined, undefined]);
  });
});

describe("on/destroy · tocId pre-resolution", () => {
  it("should pre-resolve tocId and fall back to undefined without a data-toc-id ancestor", () => {
    const element = fakeElement("div");
    const host = createDomHost(docWith([["#o", element]]));
    const seen: (string | undefined)[] = [];
    host.on("#o", "click", (target) => {
      seen.push(target.tocId);
    });
    element.fire("click", { closest: () => ({ getAttribute: () => "hr-a" }) });
    element.fire("click", { closest: () => null });
    expect(seen).toEqual(["hr-a", undefined]);
  });

  it("should return a no-op unbinder for a missing selector", () => {
    const host = createDomHost(createFakeDocument());
    const off = host.on("#missing", "click", noop);
    expect(off).toBeTypeOf("function");
    // Missing element returns a real no-op: callable twice without throwing, and no unbinder is registered.
    expect(() => {
      off();
      off();
    }).not.toThrow();
    expect(() => {
      host.destroy();
    }).not.toThrow();
  });
});

describe("onDocument · document-level listeners", () => {
  it("should register, fire and unbind a document-level handler", () => {
    const doc = createFakeDocument();
    const host = createDomHost(doc);
    const seen: (string | undefined)[] = [];
    const off = host.onDocument?.("securitypolicyviolation", (event) => {
      seen.push(event.effectiveDirective);
    });

    doc.fireDocument("securitypolicyviolation", { effectiveDirective: "frame-src" });
    off?.();
    doc.fireDocument("securitypolicyviolation", { effectiveDirective: "frame-src" });

    expect(seen).toEqual(["frame-src"]);
  });

  it("should unbind document-level handlers when the host is destroyed", () => {
    const doc = createFakeDocument();
    const host = createDomHost(doc);
    const seen: (string | undefined)[] = [];
    host.onDocument?.("securitypolicyviolation", (event) => {
      seen.push(event.effectiveDirective);
    });

    host.destroy();
    doc.fireDocument("securitypolicyviolation", { effectiveDirective: "frame-src" });

    expect(seen).toEqual([]);
  });

  it("should return a no-op unbinder when the document cannot listen", () => {
    const host = createDomHost({
      body: { getAttribute: () => null },
      querySelector: () => null,
      createElement: () => fakeElement("div"),
    });
    const off = host.onDocument?.("securitypolicyviolation", noop);
    expect(off).toBeTypeOf("function");
    // Without add/removeEventListener the binding degrades silently; the returned unbinder must still run.
    expect(() => {
      off?.();
      host.destroy();
    }).not.toThrow();
  });
});

describe("destroy · unbind all listeners at once", () => {
  it("should unbind everything on destroy", () => {
    const a = fakeElement("div");
    const b = fakeElement("div");
    const host = createDomHost(
      docWith([
        ["#a", a],
        ["#b", b],
      ]),
    );
    const offA = host.on("#a", "click", noop);
    host.on("#b", "change", noop);
    expect(offA).toBeTypeOf("function");
    host.destroy();
    expect(a.listeners).toEqual([]);
    expect(b.listeners).toEqual([]);
  });
});

describe("dom · removeBlock", () => {
  it("should remove the block element and ignore an unknown id", () => {
    const doc = createFakeDocument();
    const element = { ...fakeElement("article"), remove: vi.fn() };
    doc.bySelector.set('[data-hr-id="hr-a"]', element);
    const host = createDomHost(doc);
    host.removeBlock("hr-a");
    host.removeBlock("hr-missing");
    expect(element.remove.mock.calls).toHaveLength(1);
  });
});

describe("dom · all", () => {
  it("should return the registered matches in document order", () => {
    const doc = createFakeDocument();
    const a = fakeElement("li");
    const b = fakeElement("li");
    doc.bySelectorAll.set("li", [a, b]);
    expect(createDomHost(doc).all("li")).toEqual([a, b]);
    expect(createDomHost(doc).all("p")).toEqual([]);
  });

  it("should return an empty list when the document cannot enumerate", () => {
    const host = createDomHost({
      body: { getAttribute: () => null },
      querySelector: () => null,
      createElement: (tag) => fakeElement(tag),
    });
    expect(host.all("li")).toEqual([]);
  });
});
