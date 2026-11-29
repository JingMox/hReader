// The fixpoint loop in sanitizeCaptureHtml is a security bound: it must keep
// scrubbing while the serialized output still changes on re-parse (an mXSS
// payload only neutralized on a later pass) AND must stop after a bounded
// number of passes when the input never converges. Both are observable only
// through the number of scrub passes — these tests inject a counting scrub.

import { describe, expect, it } from "vitest";

import { sanitizeCaptureHtml } from "../../src/capture/sanitize";

describe("capture sanitize fixpoint", () => {
  it("should keep scrubbing while a multi-pass payload still changes", () => {
    let calls = 0;
    const scrub = (input: string): string => {
      calls += 1;
      return calls === 1 ? `${input}<em>mXSS</em>` : input;
    };
    const out = sanitizeCaptureHtml("<p>x</p>", scrub);
    expect(calls).toBe(2);
    expect(out).toBe("<p>x</p><em>mXSS</em>");
  });

  it("should scrub a real breakout payload across passes until stable", () => {
    // The foster-parented <math>/<mglyph> subtree under <table> serializes
    // differently than the first parse placed it, so the scrub runs more than
    // once before the output stops changing.
    let calls = 0;
    const out = sanitizeCaptureHtml(
      "<table><math><mglyph><style>a</style></mglyph></math></table>",
      (input) => {
        calls += 1;
        return sanitizeCaptureHtml(input);
      },
    );
    expect(calls).toBe(2);
    expect(out).not.toContain("<script");
  });

  it("should stop after the pass bound when the input never converges", () => {
    let calls = 0;
    const out = sanitizeCaptureHtml("A", (input) => {
      calls += 1;
      return input === "A" ? "B" : "A";
    });
    expect(calls).toBe(4);
    // The result is the last pass's scrubbed output — never raw input.
    expect(out).toBe("A");
  });

  it("should return the last scrubbed pass, never raw input, when oscillating", () => {
    const seen: string[] = [];
    const out = sanitizeCaptureHtml("x", (input) => {
      seen.push(input);
      return `${input} `;
    });
    expect(seen).toHaveLength(4);
    expect(out).toBe("x    ");
  });
});
