import { describe, expect, it, vi } from "vitest";

import { DIAGNOSTIC_SEVERITY, RAW_TEXT_TAGS } from "../src/html/constants";
import { stableHex8 } from "../src/html/hash";
import type { drainStack } from "../src/html/stack";
import { injectNodeIds, parseHtml, serializeHtml } from "../src/index";
import { codesOf, findElement, messagesOf } from "./html-support";

// Counts every task drained through the shared traversal boundary (html/stack):
// parse and inject both schedule their per-node work through `drainStack`, so
// the drained-task count is the pipeline's node-visit count — deterministic
// under any CPU load, unlike a wall-clock or CPU-time ratio.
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

// This layer owns the regression gate for the html parse/inject fixes — each block corresponds
// to a defect that was fixed, and each is shaped "must be red before the fix".

const BODY = (inner: string): string =>
  `<!DOCTYPE html><html><head></head><body>${inner}</body></html>`;
const ARTICLE = (inner: string): string => BODY(`<article>${inner}</article>`);
const roundPrint = (html: string): string => serializeHtml(parseHtml(html));
const codesFor = (html: string): readonly string[] => codesOf(parseHtml(html));

const ASTRAL_SAMPLES: readonly string[] = [
  "😀",
  "😁",
  "😂",
  "😃",
  "😄",
  "😅",
  "😆",
  "😇",
  "😈",
  "😉",
  "😊",
  "😋",
  "😌",
  "😍",
  "😎",
  "😏",
  "😐",
  "😑",
  "😒",
  "😓",
];

describe("hash · surrogate pairs no longer share the same hash", () => {
  it("should give distinct hex8 for two astral chars sharing a surrogate", () => {
    // The old implementation mixed in UTF-16 units one by one: the high surrogates matched and the low-unit difference got swallowed by later multiplications → same value.
    expect(stableHex8("😀")).not.toBe(stableHex8("😁"));
  });

  it("should keep 20 consecutive astral chars collision free", () => {
    const hashed = new Set(ASTRAL_SAMPLES.map((sample) => stableHex8(sample)));

    expect(hashed.size).toBe(ASTRAL_SAMPLES.length);
  });

  it("should stay deterministic and eight lowercase hex digits", () => {
    expect(stableHex8("😀")).toBe(stableHex8("😀"));
    expect(stableHex8("@hreader:😀")).toMatch(/^[0-9a-f]{8}$/u);
  });
});

const nestedDocument = (depth: number): string =>
  ARTICLE(`${"<div>".repeat(depth)}x${"</div>".repeat(depth)}`);

/** Node visits of one parse + inject run, via the shared traversal boundary. */
const injectVisits = (html: string): number => {
  const before = probe.visits;
  injectNodeIds(parseHtml(html));
  return probe.visits - before;
};

// Linearity criterion: node visits of one parse+inject pass when depth grows 4x —
// linear is ~4x, O(n²) ~16x; the bound sits between the two. A counted bound needs
// no sampling windows: the visit count is a pure function of input and code, so
// contention cannot flake it the way the old timing ratio did. The wall-clock
// version of this case and the absolute `deep < 200ms` budget live in
// tests/perf/html.perf.test.ts.
describe("inject · deep nesting time is roughly linear", () => {
  it("should grow traversal work linearly (not quadratically) with nesting depth", () => {
    const shallow = injectVisits(nestedDocument(1000));
    const deep = injectVisits(nestedDocument(4000));

    expect(
      deep / shallow,
      `v(4000)/v(1000) node visits = ${(deep / shallow).toFixed(2)}`,
    ).toBeLessThanOrEqual(4.8);
  }, 120_000);

  it("should inject an id into every nested <div> regardless of depth", () => {
    const injected = injectNodeIds(parseHtml(nestedDocument(4000)));
    let cursor = findElement(injected.parsed.root, "article");
    let levels = 0;
    while (cursor !== undefined && levels < 4000) {
      const inner = findElement(cursor, "div");
      if (inner === undefined) {
        break;
      }
      levels += 1;
      cursor = inner;
    }

    expect(levels).toBe(4000);
  });
});

describe("serialize · raw text list matching the browser", () => {
  const RAW_SAMPLE = "<b>&amp;</b>";

  it.each([...RAW_TEXT_TAGS])("should keep %s content unescaped on a round trip", (tag) => {
    const source = BODY(`<${tag}>${RAW_SAMPLE}</${tag}>`);

    // One tag missing from the list → it gets escaped like an ordinary element into &lt;b&gt; and the strings immediately differ.
    expect(roundPrint(source)).toBe(source);
  });

  it("should still escape RCDATA contents exactly once", () => {
    // Inside RCDATA `</b>` is literal text, not a tag, so after parsing the content is <b>&</b> and serialization escapes it exactly once.
    expect(roundPrint(BODY("<textarea><b>&amp;</b></textarea>"))).toBe(
      BODY("<textarea>&lt;b&gt;&amp;&lt;/b&gt;</textarea>"),
    );
  });

  it("should not count script and style as escapable again", () => {
    expect(RAW_TEXT_TAGS.has("script")).toBe(true);
    expect(RAW_TEXT_TAGS.has("div")).toBe(false);
  });
});

describe("meta · only script#hr-meta counts", () => {
  it("should not treat a div#hr-meta as the metadata script", () => {
    // The old implementation accepted "any element with id=hr-meta"; a div holding non-JSON text wrongly reported script_in_meta.
    expect(codesFor(BODY('<div id="hr-meta">not json</div>'))).toEqual([]);
  });

  it("should still flag a script#hr-meta whose JSON was truncated", () => {
    expect(codesFor(BODY('<script id="hr-meta">{"a":1</script>'))).toEqual(["script_in_meta"]);
  });
});

describe("diagnostic · severity and tag naming", () => {
  it("should actually emit the error tier for misnesting", () => {
    const parsed = parseHtml("<div><span><b></div>");

    expect(parsed.diagnostics.map((diagnostic) => diagnostic.severity)).toEqual(["error", "error"]);
    expect(DIAGNOSTIC_SEVERITY.misnested_tag).toBe("error");
  });

  it("should keep the warning tier populated too", () => {
    const parsed = parseHtml("<div><span>x");

    expect(parsed.diagnostics.map((diagnostic) => diagnostic.severity)).toEqual([
      "warning",
      "warning",
    ]);
  });

  it("should name the unmatched end tag, not its start tag", () => {
    // The old implementation took the tag name in the message from the top of the stack (the start tag), so the mismatched-tag diagnostic named the wrong tag.
    expect(messagesOf(parseHtml("<div>x</span></div>"))).toEqual([
      "<span> 的结束标签没有对应的开始标签",
    ]);
  });

  it("should name the outer end tag in force-close messages", () => {
    expect(messagesOf(parseHtml("<div><span><b></div>"))).toEqual([
      "<span> 被 </div> 强行闭合，属于错嵌套",
      "<b> 被 </div> 强行闭合，属于错嵌套",
    ]);
  });
});

describe("balance · fixing noise did not fix real problems away", () => {
  it("should still report cross-nested formatting elements", () => {
    expect(codesFor("<div><b><i></div>")).toEqual(["misnested_tag", "misnested_tag"]);
  });

  it("should document the remaining heuristic limit on <p><b>a</p>", () => {
    // Known boundary (not a regression, not a P0): the token-level stack cannot see the adoption
    // agency's "reconstructed formatting elements", so in <p><b>a</p> the b is actually closed by
    // EOF, yet it is still reported as "force-closed by </p>".
    // If this is ever changed to tree-level comparison, this assertion goes red and asks to be
    // rewritten — which is exactly its purpose.
    expect(codesFor("<p><b>a</p>")).toEqual(["misnested_tag"]);
  });
});
