// This layer covers `paramOf` (`packages/core/src/server/routes.ts`) — named
// route-parameter extraction. Per-site `params[key] ?? fallback` is gathered
// into this loop, and **both arms must really run**: a hit (returns the value)
// and a miss (returns fallback). Otherwise dead code just got relocated.

import { describe, expect, it } from "vitest";

import { paramOf } from "../../src/server/routes";

describe("paramOf · hits and misses", () => {
  it("should return the value when the key is present", () => {
    expect(paramOf({ docId: "a.html", anId: "an-1" }, "docId", "fallback.html")).toBe("a.html");
    expect(paramOf({ docId: "a.html", anId: "an-1" }, "anId", "")).toBe("an-1");
  });

  it("should return the fallback when the key is missing", () => {
    // The miss is a real path (direct calls like `dispatch(route, {}, req)`), not
    // a theoretical impossibility.
    expect(paramOf({}, "docId", "doc.html")).toBe("doc.html");
    expect(paramOf({ anId: "an-1" }, "docId", "doc.html")).toBe("doc.html");
  });

  it("should not be fooled by a value that equals the fallback", () => {
    // A hit whose value happens to equal fallback must still return it as-is (no
    // "equal to fallback means miss" shortcut).
    expect(paramOf({ docId: "doc.html" }, "docId", "doc.html")).toBe("doc.html");
  });

  it("should ignore inherited-ish keys not in the record and keep the first match", () => {
    expect(paramOf({ docId: "first.html", "0": "zero" }, "docId", "fb.html")).toBe("first.html");
  });

  it("should return an empty-string value rather than the fallback", () => {
    // `""` is a **present** value: degrading to fallback would silently swap an
    // empty param for another document name.
    expect(paramOf({ docId: "" }, "docId", "doc.html")).toBe("");
  });
});
