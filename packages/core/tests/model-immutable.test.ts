import { describe, expect, it } from "vitest";

import { injectNodeIds, parseHtml, toDocumentModel } from "../src/index";
import type { DocumentModel } from "../src/index";

// Model contract: model nodes and arrays are deeply frozen, writes are no-ops or throw
// TypeError, and two derivations are deep-equal but not the same reference (no shared mutable
// substructure). Iterative traversal is used here, so 4000 deep does no self-harm.

const SAMPLE = [
  "<article>",
  "<header><h2>t</h2><p>lead</p></header>",
  '<section data-hr-component="kpi-bento"><h2>k</h2><ul><li>a</li><li>b</li></ul></section>',
  "<section><p>tail</p></section>",
  "</article>",
].join("");

const modelOf = (html: string): DocumentModel =>
  toDocumentModel(injectNodeIds(parseHtml(html)).parsed);

/** Collect the whole model pre-order (including each level's children array), for "check each one" rather than sampling the root. */
const walk = (root: DocumentModel): readonly DocumentModel[] => {
  const seen: DocumentModel[] = [];
  const stack: DocumentModel[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) {
      break;
    }
    seen.push(node);
    for (const childModel of node.children) {
      stack.push(childModel);
    }
  }
  return seen;
};

const rootOf = (model: DocumentModel): DocumentModel => model;

describe("DocumentModel · deep freezing", () => {
  it("should freeze every node and every children array", () => {
    const nodes = walk(modelOf(SAMPLE));

    expect(nodes.length).toBeGreaterThan(6);
    expect(nodes.filter((node) => !Object.isFrozen(node))).toEqual([]);
    expect(nodes.filter((node) => !Object.isFrozen(node.children))).toEqual([]);
  });

  it("should throw TypeError when a frozen property is redefined", () => {
    const root = rootOf(modelOf(SAMPLE));

    expect(() => {
      Object.defineProperty(root, "text", { value: "hacked" });
    }).toThrow(TypeError);
  });

  it("should refuse a property write through Reflect.set", () => {
    const root = modelOf(SAMPLE);

    expect(Reflect.set(root, "text", "hacked")).toBe(false);
    expect(root.text).toBe("");
  });

  it("should throw TypeError when pushing into a frozen children array", () => {
    const root = modelOf(SAMPLE);

    expect(() => Reflect.apply(Array.prototype.push, root.children, ["x"])).toThrow(TypeError);
    expect(root.children).toHaveLength(3);
  });

  it("should throw TypeError when splicing a frozen children array", () => {
    const root = modelOf(SAMPLE);

    expect(() => {
      Reflect.apply(Array.prototype.splice, root.children, [0, 1]);
    }).toThrow(TypeError);
  });
});

describe("DocumentModel · pure data and repeated derivation", () => {
  it("should survive structuredClone unchanged", () => {
    const model = modelOf(SAMPLE);
    const clone: DocumentModel = structuredClone(model);

    expect(clone).toEqual(model);
    expect(clone).not.toBe(model);
    expect(Object.isFrozen(clone)).toBe(false);
  });

  it("should return deep-equal models that share no references across calls", () => {
    const injected = injectNodeIds(parseHtml(SAMPLE));
    const first = toDocumentModel(injected.parsed);
    const second = toDocumentModel(injected.parsed);
    const other = walk(second);
    const shared = walk(first).filter((node, index) => node === other[index]);

    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(first.children).not.toBe(second.children);
    // Compare references node by node: if any level reused the same object, this catches it.
    expect(shared).toEqual([]);
  });
});

describe("DocumentModel · pure data and repeated derivation · continued", () => {
  it("should not be affected by mutating a clone", () => {
    const model = modelOf(SAMPLE);
    const clone: DocumentModel = structuredClone(model);

    // The clone is not frozen so push works directly; if the original model shared the array with the clone, it would grow here too.
    Reflect.apply(Array.prototype.push, clone.children, [clone]);

    expect(model.children).toHaveLength(3);
    expect(injectNodeIds(parseHtml(SAMPLE)).parsed).not.toBe(undefined);
    expect(toDocumentModel(injectNodeIds(parseHtml(SAMPLE)).parsed)).toEqual(model);
  });

  it("should re-derive fresh nodes after the source tree changes", () => {
    const before = modelOf(SAMPLE);
    const changed = modelOf(SAMPLE.replace("lead", "LEAD"));
    const textsOf = (model: DocumentModel): readonly string[] =>
      walk(model)
        .filter((node) => node.tag === "p")
        .map((node) => node.text);

    expect(before).not.toEqual(changed);
    expect(textsOf(before)).toContain("lead");
    expect(textsOf(changed)).toContain("LEAD");
    expect(textsOf(changed)).not.toContain("lead");
  });
});
