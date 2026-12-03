// This layer: `patch-node/locate.ts`'s observable contract — `findElement` returns the
// first match in document order (pre-order descent, never breadth) and `parentElementOf`
// returns the direct container element. Defensive "not found" branches live in
// patch-locate-parent.test.ts; the patch flows that consume these live in patch tests.
// Each case re-imports the module fresh so the assertions stand on the module's own
// definitions (mirrors what mutation runs cover).

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { HtmlElementNode, HtmlNode } from "../src/html/constants";
import { parseHtml } from "../src/html/parse";

const loadLocate = () => import("../src/ops/patch-node/locate");
type LocateModule = Awaited<ReturnType<typeof loadLocate>>;

let locate: LocateModule;
beforeEach(async () => {
  vi.resetModules();
  locate = await loadLocate();
});

const element = (
  tag: string,
  children: readonly HtmlNode[] = [],
  attrs: readonly (readonly [string, string])[] = [],
): HtmlElementNode => ({ kind: "element", tag, attrs, children });

const elementById = (root: HtmlNode, id: string): HtmlElementNode | undefined =>
  locate.findElement(root, (node) =>
    node.attrs.some(([name, value]) => name === "id" && value === id),
  );

describe("findElement · first hit in document order", () => {
  it("should return the earliest match in pre-order, not the shallowest", () => {
    // Document order puts the nested match ahead of its later sibling: a breadth-first
    // scan would answer `sib` and a last-child-first scan `sib` too.
    const deep = element("b", [], [["id", "deep"]]);
    const root = {
      kind: "document",
      children: [element("div", [deep]), element("b", [], [["id", "sib"]])],
    } as const;

    expect(locate.findElement(root as unknown as HtmlNode, (node) => node.tag === "b")).toBe(deep);
  });

  it("should reach matches sitting only under the first child", () => {
    // If traversal skipped the first child the match would look absent.
    const wanted = element("em", [], [["id", "wanted"]]);
    const root = {
      kind: "document",
      children: [element("div", [wanted]), element("aside")],
    } as const;

    expect(elementById(root as unknown as HtmlNode, "wanted")).toBe(wanted);
  });

  it("should return the root element itself when it matches", () => {
    const root = element("article", [element("p")]);

    expect(locate.findElement(root, (node) => node.tag === "article")).toBe(root);
  });

  it("should return undefined when nothing matches", () => {
    const root = parseHtml("<div><p>x</p></div>").root;

    expect(locate.findElement(root, (node) => node.tag === "marquee")).toBeUndefined();
  });
});

describe("parentElementOf · the direct container", () => {
  it("should return the element holding the child, walking past deeper subtrees", () => {
    const leaf = element("span");
    const mid = element("section", [leaf]);
    const outer = element("article", [mid]);
    const root = { kind: "document", children: [outer] } as const;

    expect(locate.parentElementOf(root as unknown as HtmlNode, leaf)).toBe(mid);
    expect(locate.parentElementOf(root as unknown as HtmlNode, mid)).toBe(outer);
  });

  it("should find the child among siblings, not just the first slot", () => {
    const third = element("li");
    const list = element("ul", [element("li"), element("li"), third]);
    const root = { kind: "document", children: [list] } as const;

    expect(locate.parentElementOf(root as unknown as HtmlNode, third)).toBe(list);
  });
});
