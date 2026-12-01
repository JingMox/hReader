import { describe, expect, it, vi } from "vitest";

import type { drainStack } from "../src/html/stack";
import { injectNodeIds, parseHtml, toDocumentModel } from "../src/index";
import type { DocumentModel } from "../src/index";

// Counts every task drained through the shared traversal boundary (html/stack):
// parse, inject and the model build all schedule their per-node work through
// `drainStack`, so the drained-task count is the pipeline's node-visit count —
// deterministic under any CPU load, unlike a wall-clock or CPU-time ratio.
const probe = vi.hoisted(() => ({ visits: 0 }));

vi.mock("../src/html/stack", async (importOriginal) => {
  const actual = await importOriginal<{ drainStack: typeof drainStack }>();
  return {
    ...actual,
    drainStack: function* <T>(stack: T[]): Generator<T> {
      for (const item of actual.drainStack(stack)) {
        probe.visits += 1;
        yield item;
      }
    },
  };
});

// Model contract: text ownership only follows the node tree (word boundaries include <br> and
// ignore CSS display); whitespace folding is ASCII-only; depth and 1MB performance have hard
// limits.

const derive = (html: string): DocumentModel =>
  toDocumentModel(injectNodeIds(parseHtml(html)).parsed);

const shapeOf = (model: DocumentModel): readonly string[] =>
  model.children.map((child) => `${child.tag}:${child.text}`);

const deepest = (model: DocumentModel): number => {
  let max = 0;
  const stack: (readonly [DocumentModel, number])[] = [[model, 0]];
  while (stack.length > 0) {
    const top = stack.pop();
    if (top === undefined) {
      break;
    }
    const [current, level] = top;
    max = Math.max(max, level);
    for (const child of current.children) {
      stack.push([child, level + 1]);
    }
  }
  return max;
};

const paragraph = (index: number): string =>
  `第 ${String(index)} 段：` +
  "读写分离、主从复制与脑裂取舍的工程判断，必须在具体延迟预算与一致性语义下讨论。".repeat(4);

/** Same construction as `html-perf.test.ts`: real long text, ~3000 sections at 1MB. */
const buildDocument = (sections: number): string => {
  const parts: string[] = ["<!DOCTYPE html><html><head><title>bench</title></head><body><article>"];
  for (let index = 0; index < sections; index += 1) {
    parts.push(
      `<section><h2>标题 ${String(index)}</h2><p>${paragraph(index)}</p><p>${paragraph(index + 1)}</p></section>`,
    );
  }
  parts.push("</article></body></html>");
  return parts.join("");
};

/** A node-dense 1MB: only catches "off-the-charts" regressions; the 200ms gate does not apply to it. */
const wide = (paragraphs: number): string =>
  `<article>${Array.from({ length: paragraphs }, (_, index) => `<p>第 ${String(index)} 段</p>`).join("\n")}</article>`;

/** Node visits of one full derive pipeline run (parse + inject + model build). */
const visitsFor = (html: string): number => {
  const before = probe.visits;
  derive(html);
  return probe.visits - before;
};

describe("toDocumentModel · text ownership", () => {
  it("should split text at block boundaries and keep inline runs merged", () => {
    expect(shapeOf(derive("<article><p>a<span>b</span></p><p>c</p></article>"))).toEqual([
      "p:ab",
      "p:c",
    ]);
  });

  it("should merge nested inline elements into the surrounding run", () => {
    expect(shapeOf(derive("<article><p>a<b><i>c</i>d</b>e</p></article>"))).toEqual(["p:acde"]);
  });

  it("should treat <br> as a word boundary instead of gluing the words", () => {
    const model = derive("<article><p>a<br>b</p></article>");

    expect(shapeOf(model)).toEqual(["p:a b"]);
    expect(shapeOf(model)).not.toEqual(["p:ab"]);
  });
});

describe("toDocumentModel · text ownership · continued", () => {
  it("should decide by the tag list, not by any display notion (bare div is transparent)", () => {
    const model = derive("<article><div>a<div>b</div></div><section>c</section></article>");

    expect(model.text).toBe("ab");
    expect(shapeOf(model)).toEqual(["section:c"]);
  });

  it("should give a block child's text to that child, never to the parent", () => {
    const model = derive("<article>loose<p>kept</p></article>");

    expect(model.text).toBe("loose");
    expect(shapeOf(model)).toEqual(["p:kept"]);
  });

  it("should give a div with a whitelisted component its own node", () => {
    const model = derive('<article><div data-hr-component="kpi-bento">k</div></article>');

    expect(shapeOf(model)).toEqual(["div:k"]);
    expect(model.children[0]?.component).toBe("kpi-bento");
  });

  it("should collapse the whitespace inside <pre> as well", () => {
    expect(shapeOf(derive("<article><pre>a\n\n  b</pre></article>"))).toEqual(["pre:a b"]);
  });
});

describe("toDocumentModel · whitespace folding", () => {
  it("should collapse newlines, tabs and runs of spaces into one space", () => {
    expect(shapeOf(derive("<article><p>a\n\tb   c</p></article>"))).toEqual(["p:a b c"]);
  });

  it("should trim the ASCII whitespace that sits on a boundary", () => {
    expect(shapeOf(derive("<article><p>  a  </p><p> b</p></article>"))).toEqual(["p:a", "p:b"]);
  });

  // The spec does not pin NBSP/ideographic space — it only says "whitespace folds". Under
  // the strict reading, folding only ASCII whitespace without widening the character class
  // is what counts as normalization, and this case follows that reading — the current
  // implementation is red (`\s+`/u folds NBSP, U+3000 and U+FEFF into ASCII space too).
  // Until the fix lands, `it.fails` watches it as a known crack; do not delete.
  // KD-01
  it.fails("should keep NBSP and ideographic space (only ASCII whitespace is folded)", () => {
    expect(shapeOf(derive("<article><p>a\u00A0b\u3000c</p></article>"))).toEqual([
      "p:a\u00A0b\u3000c",
    ]);
  });

  it("should currently fold NBSP and U+3000 into one ASCII space (KD-01, pinned as-is)", () => {
    expect(shapeOf(derive("<article><p>a\u00A0b\u3000c</p></article>"))).toEqual(["p:a b c"]);
    expect(shapeOf(derive("<article><p>a\u00A0\u00A0b</p></article>"))).toEqual(["p:a b"]);
  });

  it("should keep zero width spaces (they are not ECMAScript whitespace)", () => {
    expect(shapeOf(derive("<article><p>a\u200Bb</p></article>"))).toEqual(["p:a\u200Bb"]);
  });

  it("should fold an entity-derived space like a literal space", () => {
    expect(shapeOf(derive("<article><p>a&#32;&#32;b</p></article>"))).toEqual(["p:a b"]);
  });

  it("should keep a single space between two inline runs of different tags", () => {
    expect(shapeOf(derive("<article><p>a<b>b</b> <i>c</i></p></article>"))).toEqual(["p:ab c"]);
  });
});

describe("toDocumentModel · depth and performance", () => {
  it("should survive 4000 block levels without a stack overflow (freeze path included)", () => {
    const html = `<article>${"<section>".repeat(4000)}x${"</section>".repeat(4000)}</article>`;
    const model = derive(html);

    expect(deepest(model)).toBe(4000);
    expect(Object.isFrozen(model)).toBe(true);
    expect(model.children.length).toBe(1);
  });

  // Work is counted, not timed: `visitsFor` returns the number of tasks the
  // pipeline drains through `drainStack`, i.e. the node-visit count — a pure
  // function of input and code, immune to CPU contention. The wall-clock ratio
  // and the absolute 200ms budget of this scenario both live in
  // tests/perf/model.perf.test.ts.
  it("should grow traversal work linearly against a 1/10 reference on a 1MB document", () => {
    const referenceHtml = buildDocument(300);
    const bigHtml = buildDocument(3000);

    expect(bigHtml.length).toBeGreaterThan(1_000_000);
    const referenceVisits = visitsFor(referenceHtml);
    const bigVisits = visitsFor(bigHtml);

    // 10x the input: linear is ~10x the visits, quadratic would be ~100x.
    expect(
      bigVisits / referenceVisits,
      `big/reference node visits ${(bigVisits / referenceVisits).toFixed(2)}`,
    ).toBeLessThanOrEqual(12);
  });
});

describe("toDocumentModel · depth and performance · continued", () => {
  it("should keep traversal work close to linear in the number of blocks", () => {
    const small = visitsFor(wide(10_000));
    const large = visitsFor(wide(20_000));

    // 2x the input: linear is ~2x the visits, quadratic would be ~4x.
    expect(
      large / small,
      `large/small node visits ${(large / small).toFixed(2)}`,
    ).toBeLessThanOrEqual(2.4);
  });
});
