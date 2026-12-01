// This layer owns the **real chain** of `locateTarget` / `patchTargetIdOf` (parseSelector →
// resolveSelector → cross-checking the two hops).
// Division of labour with `locate-target.test.ts`: that file mocks both underlying pieces into
// "only throws" and pins the **defensive arms** a white-box path cannot reach; this file **mocks
// nothing** and pins every success and refusal path a user really walks.
//
// Why a real chain is needed at all: the CLI e2e goes through a `spawn`ed child process where
// `@hreader/core` resolves to dist, so this repo's src coverage would read 0 forever — a hit path
// "ran but does not count". Here we call directly **in-process**, so what runs is src.
//
// Assertions pin user-visible things: the returned `selector`/`nodeId`/`matches`/`addressable`/
// `candidates`, and on refusal the thrown `code`/`message`/`data` (these reach the user via reportFailure).

import { describe, expect, it } from "vitest";

import { parseHtml } from "../src/html/parse";
import { HrError } from "../src/hr-error";
import type { HrErrorData } from "../src/hr-error";
import { locateTarget, patchTargetIdOf } from "../src/ops/locate";

const docWith = (body: string): ReturnType<typeof parseHtml> =>
  parseHtml(
    [
      "<!doctype html>",
      '<html><head><title>t</title></head><body><article data-hr-id="hr-root">',
      body,
      "</article></body></html>",
    ].join(""),
  );

/** An ordinary document: `<h2>` has an id, `<p>` has an id, `<em>` has no id (not addressable). */
const PLAIN = docWith(
  ['<h2 data-hr-id="hr-h2">标题</h2>', '<p data-hr-id="hr-x">正文</p>', "<em>强调</em>"].join(""),
);

const liOf = (count: number): string =>
  `<ul data-hr-id="hr-ul">${Array.from(
    { length: count },
    (_unused, index) => `<li data-hr-id="hr-l${String(index + 1)}">第 ${String(index + 1)} 项</li>`,
  ).join("")}</ul>`;

/** `h2` works both as a tag and as the id of an element that is **not** an `<h2>`: dual-interpretation material. */
const DUAL = docWith('<h2 data-hr-id="hr-h2">标题</h2><div data-hr-id="h2">div 也叫 h2</div>');

const errorOf = (run: () => unknown): HrError => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof HrError) return error;
    throw error;
  }
  throw new Error("expected locate to fail, but it succeeded");
};

const dataOf = (error: HrError): HrErrorData => {
  if (error.data === undefined)
    throw new Error("expected locate failure to carry data, but it did not");
  return error.data;
};

describe("locateTarget · selector hits (real grammar + real parsing)", () => {
  it("should return the hit element's own id and match count for a tag selector", () => {
    const located = locateTarget(PLAIN, "h2");

    expect(located.selector).toBe("h2");
    expect(located.nodeId).toBe("hr-h2");
    expect(located.matches).toBe(1);
    expect(located.addressable).toBe(1);
    expect([...located.candidates]).toEqual(["hr-h2"]);
  });

  it("should report a hit element without data-hr-id as matched but not addressable", () => {
    // `<em>` has no id: the hit is real, addressability is false — `read` can read it, `patch` cannot (the node_not_found arm).
    const located = locateTarget(PLAIN, "em");

    expect(located.selector).toBe("em");
    expect(located.nodeId).toBeUndefined();
    expect(located.matches).toBe(1);
    expect(located.addressable).toBe(0);
    expect([...located.candidates]).toEqual([]);
  });
});

describe("locateTarget · bare id falls back to the id hop (the grammar hop is wrong for it)", () => {
  it("should locate a bare id through the [data-hr-id=…] hop and report that hop's selector", () => {
    // `hr-x` is a grammar error in parseSelector (tag names may not contain `-`): this case works only because the fallback chain runs unconditionally.
    const located = locateTarget(PLAIN, "hr-x");

    expect(located.selector).toBe('[data-hr-id="hr-x"]');
    expect(located.nodeId).toBe("hr-x");
    expect(located.matches).toBe(1);
    expect(located.addressable).toBe(1);
  });
});

describe("locateTarget · a selector hitting several addressable elements", () => {
  it("should count every match while capping candidates at CANDIDATE_LIMIT", () => {
    const located = locateTarget(docWith(liOf(7)), "li");

    expect(located.matches).toBe(7);
    expect(located.addressable).toBe(7);
    expect(located.candidates).toHaveLength(5);
    expect([...located.candidates]).toEqual(["hr-l1", "hr-l2", "hr-l3", "hr-l4", "hr-l5"]);
  });
});

describe("locateTarget · refusal without picking when both readings hold", () => {
  it("should refuse a literal that is both a tag and another element's id", () => {
    const error = errorOf(() => locateTarget(DUAL, "h2"));
    const data = dataOf(error);

    expect(error.code).toBe("invalid_selector");
    expect(data.reason).toBe("ambiguous");
    // With dual readings `count` is the number of options (one id + one selector), while `matches` is the number of elements the selector hop hit.
    expect(data.count).toBe(2);
    expect(data.matches).toBe(1);
    expect(data.candidates).toEqual(["hr-h2", "h2"]);
    expect(error.message).toContain("'#h2'");
  });

  it("should not treat the element's own id as a second interpretation", () => {
    // `<h2 data-hr-id="h2">`: both hops point at the same node, so `collides` must be false — otherwise every self-referential id would be an ambiguity.
    const located = locateTarget(docWith('<h2 data-hr-id="h2">标题</h2>'), "h2");

    expect(located.nodeId).toBe("h2");
    expect(located.selector).toBe("h2");
  });

  it("should resolve an explicit [data-hr-id=…] selector without a collision", () => {
    // An explicit attribute selector: the string for the second hop is not a legal id itself, `collides` is false, and the selector hop is returned directly.
    const located = locateTarget(DUAL, '[data-hr-id="h2"]');

    expect(located.nodeId).toBe("h2");
    expect(located.selector).toBe('[data-hr-id="h2"]');
  });
});

describe("locateTarget · the code when both hops fail is decided by the target shape", () => {
  it("should report a syntax error as invalid_selector with reason syntax", () => {
    const error = errorOf(() => locateTarget(PLAIN, "p["));

    expect(error.code).toBe("invalid_selector");
    expect(dataOf(error).reason).toBe("syntax");
    expect(error.message).toContain("无法解析");
  });

  it("should report an absent but id-shaped literal as node_not_found", () => {
    const error = errorOf(() => locateTarget(PLAIN, "hr-zz"));

    expect(error.code).toBe("node_not_found");
    expect(error.message).toContain('"hr-zz"');
  });

  it("should report a valid selector with no match as node_not_found", () => {
    const error = errorOf(() => locateTarget(PLAIN, "table"));

    expect(error.code).toBe("node_not_found");
    expect(error.message).toContain('"table"');
  });
});

describe("patchTargetIdOf · patch accepts exactly one id", () => {
  it("should return the single hit's id", () => {
    expect(patchTargetIdOf(PLAIN, "h2")).toBe("hr-h2");
  });

  it("should refuse a hit without data-hr-id instead of blaming a missing id", () => {
    const error = errorOf(() => patchTargetIdOf(PLAIN, "em"));

    expect(error.code).toBe("node_not_found");
    expect(error.message).toContain("不可寻址");
  });

  it("should leave the ellipsis out when every candidate is already listed", () => {
    // "…and N more" is only appended when the cap cut off part of the list; saying "and 2 more" while both candidates are fully listed would be self-contradictory.
    const error = errorOf(() => patchTargetIdOf(docWith(liOf(2)), "li"));
    const data = dataOf(error);

    expect(data.count).toBe(2);
    expect(data.candidates).toEqual(["hr-l1", "hr-l2"]);
    expect(error.message).not.toContain("…等");
  });

  it("should refuse multiple addressable hits with count 7 and 5 candidates", () => {
    const error = errorOf(() => patchTargetIdOf(docWith(liOf(7)), "li"));
    const data = dataOf(error);

    expect(error.code).toBe("invalid_selector");
    expect(data.reason).toBe("ambiguous");
    expect(data.count).toBe(7);
    expect(data.matches).toBe(7);
    expect(data.candidates).toHaveLength(5);
    expect(error.message).toContain("…等 7 个");
  });
});
