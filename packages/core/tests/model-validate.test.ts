import { describe, expect, it } from "vitest";

import { injectNodeIds, parseHtml, validateDocument } from "../src/index";
import { DIAGNOSTIC_SEVERITY } from "../src/html/constants";
import type { Diagnostic, DiagnosticCode } from "../src/index";

// Contract: validateDocument's diagnostics share the parse layer's code space, are stable in
// document order, and dedupe on `code|path|message`; the four new codes' severity and "one per
// occurrence" granularity are pinned here.
//
// Injection removes duplicate ids first (keeps the first, the rest get `id_reassigned`), so
// `duplicate_id` can only fall out of **un-injected** input — exactly the shape the read entry sees.

const validate = (html: string): readonly Diagnostic[] =>
  validateDocument(injectNodeIds(parseHtml(html)).parsed);

/** Bypass injection: feed the raw parse result, so the duplicate ids are still there. */
const validateRaw = (html: string): readonly Diagnostic[] => validateDocument(parseHtml(html));

const triplesOf = (diagnostics: readonly Diagnostic[]): readonly string[] =>
  diagnostics.map((diagnostic) =>
    [diagnostic.code, diagnostic.path ?? "", diagnostic.message].join("|"),
  );

describe("validateDocument · duplicate_id", () => {
  it("should report every occurrence of a repeated id, with its own path", () => {
    const diagnostics = validateRaw(
      '<article data-hr-id="doc"><p data-hr-id="dup">a</p><p data-hr-id="dup">b</p><p data-hr-id="dup">c</p></article>',
    );

    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "duplicate_id",
      "duplicate_id",
      "duplicate_id",
    ]);
    expect(diagnostics.map((diagnostic) => diagnostic.path)).toEqual([
      "html[0]>body[1]>article[0]>p[0]",
      "html[0]>body[1]>article[0]>p[1]",
      "html[0]>body[1]>article[0]>p[2]",
    ]);
    expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      'data-hr-id="dup" 重复出现（共 3 处）',
      'data-hr-id="dup" 重复出现（共 3 处）',
      'data-hr-id="dup" 重复出现（共 3 处）',
    ]);
  });
});

describe("validateDocument · duplicate_id · continued", () => {
  it("should count the article itself when it shares the id", () => {
    const diagnostics = validateRaw(
      '<article data-hr-id="dup"><p data-hr-id="dup">a</p><p data-hr-id="dup">b</p></article>',
    );

    expect(diagnostics).toHaveLength(3);
    expect(diagnostics[0]?.message).toContain("共 3 处");
    expect(new Set(diagnostics.map((diagnostic) => diagnostic.path)).size).toBe(3);
  });

  it("should be an error and keep document order stable across calls", () => {
    const parsed = parseHtml(
      '<article data-hr-id="doc"><p data-hr-id="d">a</p><p data-hr-id="d">b</p></article>',
    );

    expect(validateDocument(parsed).map((diagnostic) => diagnostic.severity)).toEqual([
      "error",
      "error",
    ]);
    expect(triplesOf(validateDocument(parsed))).toEqual(triplesOf(validateDocument(parsed)));
  });

  it("should leave no duplicate_id behind once injection has renamed the repeats", () => {
    // Injection is the "rename first" half: the second `d` becomes a new id, so validate sees no duplicate.
    const diagnostics = validate(
      '<article data-hr-id="doc"><p data-hr-id="d">a</p><p data-hr-id="d">b</p></article>',
    );

    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["id_reassigned"]);
    expect(diagnostics[0]?.message).toContain('重复的 data-hr-id="d"（只保留第一个）');
  });
});

describe("validateDocument · heading_level_jump", () => {
  it("should warn on a two level jump", () => {
    const diagnostics = validate("<article><h2>a</h2><h4>b</h4></article>");

    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["heading_level_jump"]);
    expect(diagnostics[0]?.severity).toBe("warning");
    expect(diagnostics[0]?.message).toBe("标题层级从 h2 跳到 h4（跳级 >1）");
    // The index is the node's own index in the parent's children: h2 takes 0, so h4 is `h4[1]`.
    expect(diagnostics[0]?.path).toBe("html[0]>body[1]>article[0]>h4[1]");
  });

  it("should warn when an h1 is followed by an h3", () => {
    expect(validate("<article><h1>t</h1><h3>u</h3></article>").map((d) => d.code)).toEqual([
      "heading_level_jump",
    ]);
  });

  it("should stay quiet for h2 followed by h3 and for repeated h2", () => {
    expect(validate("<article><h2>a</h2><h3>b</h3></article>")).toEqual([]);
    expect(validate("<article><h2>a</h2><h2>b</h2></article>")).toEqual([]);
  });

  it("should accept a single h1 inside the article (v2 removed the skip-root code)", () => {
    expect(validate("<article><h1>t</h1></article>")).toEqual([]);
    expect(Object.hasOwn(DIAGNOSTIC_SEVERITY, "heading_level_skip_root")).toBe(false);
  });

  it("should still track headings that have no article ancestor", () => {
    const diagnostics = validate("<div><h2>a</h2><h4>b</h4></div>");

    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "heading_level_jump",
      "missing_article",
    ]);
  });
});

describe("validateDocument · article counts", () => {
  it("should report multiple_article once per surplus article", () => {
    const diagnostics = validate(
      '<article data-hr-id="a1">x</article><article data-hr-id="a2">y</article><article data-hr-id="a3">z</article>',
    );

    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "multiple_article",
      "multiple_article",
    ]);
    expect(diagnostics.map((diagnostic) => diagnostic.path)).toEqual([
      "html[0]>body[1]>article[1]",
      "html[0]>body[1]>article[2]",
    ]);
    expect(diagnostics[0]?.message).toBe("文档里有 3 个 <article>（应为 1 个）");
  });

  it("should report missing_article without a path", () => {
    const [diagnostic, ...rest] = validate("<div>a</div>");

    expect(rest).toEqual([]);
    expect(diagnostic?.code).toBe("missing_article");
    expect(diagnostic?.severity).toBe("error");
    expect(diagnostic?.message).toBe("文档里没有 <article>");
    expect(diagnostic === undefined ? true : "path" in diagnostic).toBe(false);
  });
});

describe("validateDocument · merging with parse diagnostics", () => {
  it("should keep parser diagnostics first and remain stable across calls", () => {
    // Injection renames first: `Bad Id` → invalid_hr_id (in place), the second `dup` →
    // id_reassigned; `duplicate_id` that injection would have handled no longer exists here.
    const html =
      "<article><h2>a</h2><h4>b</h4><p data-hr-id='Bad Id'>x</p><p data-hr-id='dup'>1</p><p data-hr-id='dup'>2</p></article>";
    const injected = injectNodeIds(parseHtml(html));
    const first = validateDocument(injected.parsed);

    expect(first.map((diagnostic) => diagnostic.code)).toEqual([
      "invalid_hr_id",
      "id_reassigned",
      "heading_level_jump",
    ]);
    expect(triplesOf(validateDocument(injected.parsed))).toEqual(triplesOf(first));
  });

  it("should not emit the same code|path|message twice", () => {
    const diagnostics = validate(
      '<article data-hr-id="doc"><h2>a</h2><h4>b</h4><div data-hr-component="nope">x</div><p data-hr-id="Bad Id">y</p></article>',
    );
    const triples = triplesOf(diagnostics);

    expect(triples.length).toBeGreaterThan(2);
    expect(new Set(triples).size).toBe(triples.length);
  });

  it("should map every new code to the severity the card fixes", () => {
    expect(DIAGNOSTIC_SEVERITY["duplicate_id" satisfies DiagnosticCode]).toBe("error");
    expect(DIAGNOSTIC_SEVERITY["missing_article" satisfies DiagnosticCode]).toBe("error");
    expect(DIAGNOSTIC_SEVERITY["multiple_article" satisfies DiagnosticCode]).toBe("error");
    expect(DIAGNOSTIC_SEVERITY["heading_level_jump" satisfies DiagnosticCode]).toBe("warning");
  });
});

describe("validateDocument · merging with parse diagnostics · continued", () => {
  it("should flag an illegal id that reached validate without injection", () => {
    const diagnostics = validateDocument(
      parseHtml('<article data-hr-id="Bad Id"><p>a</p></article>'),
    );

    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["invalid_hr_id"]);
    expect(diagnostics[0]?.message).toBe(
      'data-hr-id="Bad Id" 不合法（应为 ^[A-Za-z][A-Za-z0-9_-]{0,63}$）',
    );
    expect(diagnostics[0]?.path).toBe("html[0]>body[1]>article[0]");
  });

  it("should flag an empty data-hr-id on any element", () => {
    const diagnostics = validateDocument(
      parseHtml('<article data-hr-id="doc"><p data-hr-id="">a</p></article>'),
    );

    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["invalid_hr_id"]);
    expect(diagnostics[0]?.message).toBe(
      'data-hr-id="" 不合法（应为 ^[A-Za-z][A-Za-z0-9_-]{0,63}$）',
    );
    expect(diagnostics[0]?.path).toBe("html[0]>body[1]>article[0]>p[0]");
  });

  it("should report an article without data-hr-id instead of throwing", () => {
    // Un-injected input: validate only diagnoses (recoverable); toDocumentModel throws invalid_document (unrecoverable).
    const diagnostics = validateDocument(parseHtml("<article><p>a</p></article>"));

    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["invalid_hr_id"]);
    expect(diagnostics[0]?.message).toBe("<article> 缺少 data-hr-id");
    expect(diagnostics[0]?.severity).toBe("warning");
  });
});

// The two layers' paths must be verbatim-identical (no leading `>`, grammar `tag[i]>tag[i]>…`,
// anchored at `html[0]`).
// The case below feeds **the same source text, the same `<p>`** into both layers: that `<p>`'s
// `data-hr-id` is illegal for both layers, so the inject layer and the validate layer each report
// one `invalid_hr_id`, and the two `path`s can be compared with `===`.
// Changing the convention on either side (adding a leading `>`, swapping the separator, counting
// from body, off-by-one sibling index) turns this red.
// Note: a "legal duplicate id" cannot be used to build this — inject's `used` set is
// **pre-scanned** (observed: a generated id that collides with an existing `hr-xxxxxxxx` backs
// off to `hr-xxxxxxxx-2`), so after injection no duplicate of an existing id can exist, and the
// two layers can never report `invalid_hr_id` vs `duplicate_id` on the same node.
describe("validateDocument · path isomorphic with injectNodeIds", () => {
  const CLASH = '<article data-hr-id="doc"><div><p data-hr-id="Bad Id">a</p></div></article>';

  it("should give one element byte-identical paths in both layers", () => {
    const fromInject = injectNodeIds(parseHtml(CLASH)).parsed.diagnostics.find(
      (diagnostic) => diagnostic.code === "invalid_hr_id",
    );
    const fromValidate = validateDocument(parseHtml(CLASH)).find(
      (diagnostic) => diagnostic.code === "invalid_hr_id",
    );

    expect(fromInject?.path).toBe("html[0]>body[1]>article[0]>div[0]>p[0]");
    expect(fromValidate?.path).toBe(fromInject?.path);
    expect(fromInject?.path).not.toMatch(/^>/u);
  });
});

// The merge key is `code|path|message`, and `multiple_article` / `missing_article` have no path —
// so one batch of diagnostics necessarily contains both "has path" and "no path" keys. This case
// feeds exactly those two kinds, so both paths of `diagnostic.path ?? ""` in `validate.ts`'s
// merge really execute.
describe("validateDocument · the merge key's missing path", () => {
  it("should merge a path-less diagnostic together with a path-bearing one", () => {
    const diagnostics = validateDocument(parseHtml('<div data-hr-id="Bad Id">x</div>'));
    const byCode = new Map(diagnostics.map((diagnostic) => [diagnostic.code, diagnostic]));

    expect([...byCode.keys()].sort()).toEqual(["invalid_hr_id", "missing_article"]);
    expect(byCode.get("missing_article")?.path).toBeUndefined();
    expect(byCode.get("invalid_hr_id")?.path).toBe("html[0]>body[1]>div[0]");
  });
});
