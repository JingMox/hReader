// This layer: `patch-node/fragment.ts`'s own contract — context wrapping so structure
// elements parse back as themselves, the first-tag grammar, the empty/non-string gate,
// SVG animation rewrites judged per attribute kind, and the fragment-brought id
// diagnostic wording. Higher-level patch flows live in the io/ patch tests. Each case
// re-imports the module fresh so the assertions stand on the module's own definitions
// (mirrors what mutation runs cover).

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { HtmlNode } from "../src/html/constants";

const loadFragment = () => import("../src/ops/patch-node/fragment");
type FragmentModule = Awaited<ReturnType<typeof loadFragment>>;

let fragment: FragmentModule;
beforeEach(async () => {
  vi.resetModules();
  fragment = await loadFragment();
});

const failure = (html: string): { code: unknown; message: string } => {
  try {
    fragment.parseFragment(html);
  } catch (error: unknown) {
    return {
      code: Reflect.get(Object(error), "code"),
      message: String(Reflect.get(Object(error), "message")),
    };
  }
  return { code: undefined, message: "" };
};

const rootTagOf = (html: string): string | undefined => {
  const root: HtmlNode = fragment.parseFragment(html);
  return root.kind === "element" ? root.tag : undefined;
};

describe("parseFragment · context-wrapped structure elements", () => {
  it.each([
    ["<td>x</td>", "td"],
    ["<th>x</th>", "th"],
    ["<tr><td>x</td></tr>", "tr"],
    ["<tbody><tr><td>x</td></tr></tbody>", "tbody"],
    ["<thead><tr><td>x</td></tr></thead>", "thead"],
    ["<tfoot><tr><td>x</td></tr></tfoot>", "tfoot"],
    ["<caption>x</caption>", "caption"],
    ["<colgroup><col></colgroup>", "colgroup"],
    ["<col>", "col"],
    ["<option>x</option>", "option"],
    ["<optgroup><option>x</option></optgroup>", "optgroup"],
  ])("should parse %s back to a <%s> root", (html, tag) => {
    expect(rootTagOf(html)).toBe(tag);
  });
});

describe("parseFragment · first-tag grammar", () => {
  it("should still wrap a fragment whose first tag sits behind whitespace", () => {
    // Two leading spaces: only the full `\s*` grammar reaches the `<td>` here.
    expect(rootTagOf("  <td>x</td>")).toBe("td");
  });

  it("should not treat a tag name later in the text as the fragment root", () => {
    // `firstTagOf` is anchored at the start: finding `<tr` mid-text would wrap this in a
    // table context and silently succeed, instead of the parser dropping the stray tags.
    expect(failure("junk<tr><td>x</td></tr>").code).toBe("invalid_input");
  });

  it("should report dropped elements, not an escaped wrapper, for text before a table cell", () => {
    const error = failure("x<td>y</td>");

    // Anchored: there is no first tag, so the stray td is dropped and the refusal names
    // the dropped element. An unanchored regex would wrap this in a table chain and the
    // error would instead be about content escaping the wrapper.
    expect(error.code).toBe("invalid_input");
    expect(error.message).toContain("丢弃");
    expect(error.message).toContain("td");
  });

  it("should reject input that has no element at all rather than crashing on the match", () => {
    expect(failure("plain text, no markup").code).toBe("invalid_fragment");
  });

  it("should not count padding whitespace inside the context as a root", () => {
    // The whitespace around the td is not fragment content: counting it would make a
    // clean fragment look like "several root nodes".
    expect(rootTagOf(" <td>x</td> ")).toBe("td");
  });

  it("should wrap a fragment whose first tag arrives in uppercase", () => {
    // CONTEXT_ANCESTORS is keyed on lowercase: an unlowered lookup misses "TD" and the
    // parser drops the cell wholesale.
    expect(rootTagOf("<TD>x</TD>")).toBe("td");
  });
});

describe("parseFragment · select context drops non-option children", () => {
  it("should reject a stray element inside <option> rather than adopt it", () => {
    const error = failure("<option><div>x</div>y</option>");

    // "In select" insertion mode drops the <div> token, and the survival check turns
    // that drop into a refusal; parsed standalone the div would just stay a child.
    expect(error.code).toBe("invalid_input");
    expect(error.message).toContain("div");
  });

  it("should reject a stray element inside <optgroup> rather than adopt it", () => {
    const error = failure("<optgroup><div>y</div><option>x</option></optgroup>");

    expect(error.code).toBe("invalid_input");
    expect(error.message).toContain("div");
  });

  it("should still refuse an optgroup fragment that closes its select wrapper", () => {
    const error = failure("<optgroup></select><option>x</option></optgroup>");

    expect(error.code).toBe("invalid_input");
    expect(error.message).toContain("</select>");
  });
});

describe("parseFragment · input shape", () => {
  it("should reject a whitespace-only fragment as empty", () => {
    const error = failure("   ");

    expect(error.code).toBe("invalid_fragment");
    expect(error.message).toContain("片段为空或只有空白");
  });

  it("should reject non-string input as invalid_html", () => {
    const error = failure(42 as unknown as string);

    expect(error.code).toBe("invalid_html");
    expect(error.message).toContain("只接受字符串");
  });
});

describe("parseFragment · svg animation rewrites", () => {
  it("should reject an attributeName that targets an event handler", () => {
    expect(failure('<svg><animate attributeName="onload" to="x"/></svg>').code).toBe(
      "forbidden_content",
    );
  });

  it.each(["href", "src", "xlink:href"])(
    "should reject a javascript: value written to url target %s",
    (target) => {
      const error = failure(
        `<svg><animate attributeName="${target}" to="javascript:alert(1)"/></svg>`,
      );

      expect(error.code).toBe("forbidden_content");
      // The svg-scoped judgment fires before the generic attribute check on the same
      // element and names the rewrite mechanism — a generic "取值" message would mean
      // the animation path never ran.
      expect(error.message).toContain("可写危险 URL");
    },
  );

  it.each(["to", "from", "by"])(
    "should reject a javascript: value in the single-value attribute %s",
    (name) => {
      const error = failure(
        `<svg><animate attributeName="href" ${name}="javascript:alert(1)"/></svg>`,
      );

      expect(error.code).toBe("forbidden_content");
      expect(error.message).toContain("可写危险 URL");
    },
  );

  it("should reject a javascript: item inside the semicolon list of values", () => {
    const error = failure(
      '<svg><animate attributeName="href" values="safe;javascript:alert(1)"/></svg>',
    );

    expect(error.code).toBe("forbidden_content");
    expect(error.message).toContain("可写危险 URL");
  });

  it("should allow a non-url attributeName even with url-looking values", () => {
    // `to` on a style target is just a value: judging it as a URL would reject a
    // legitimate animation.
    expect(rootTagOf('<svg><animate attributeName="fill" to="red"/></svg>')).toBe("svg");
  });

  it("should leave animations outside <svg> to the ordinary attribute check", () => {
    // The svg-animation judgment only applies inside an svg subtree: the same-looking
    // element elsewhere is governed by the generic attribute rules only.
    expect(rootTagOf("<div><b>x</b></div>")).toBe("div");
  });

  it("should name the rewrite mechanism in the attributeName rejection message", () => {
    const error = failure('<svg><animate attributeName="onload" to="x"/></svg>');

    expect(error.code).toBe("forbidden_content");
    expect(error.message).toContain("attributeName");
    expect(error.message).toContain("事件处理器");
  });

  it("should only run the <meta> check on real meta tags", () => {
    // `http-equiv` on any other element is inert — the behavior-rewrite judgment is scoped to meta.
    expect(rootTagOf('<div http-equiv="refresh">x</div>')).toBe("div");
  });

  it("should not apply animation rules to a non-animation element inside <svg>", () => {
    // `attributeName` on a plain element means nothing — only SMIL elements can rewrite it.
    expect(rootTagOf('<svg><a attributeName="onload">x</a></svg>')).toBe("svg");
  });

  it("should allow a url-target animation whose written values are all clean", () => {
    // `attributeName` is a real URL target, so the judgment reaches the single-value and
    // list checks end to end — and must let clean values through, item by item.
    expect(rootTagOf('<svg><animate attributeName="href" to="a.png" values="1;2"/></svg>')).toBe(
      "svg",
    );
  });

  it("should allow a url-target animation that never writes a list value", () => {
    // No `values` attribute at all: the list branch must short-circuit instead of
    // judging a missing attribute.
    expect(rootTagOf('<svg><animate attributeName="href" to="a.png"/></svg>')).toBe("svg");
  });

  it("should leave a same-named animation element outside <svg> to the generic rules", () => {
    // Outside the svg subtree a <set> cannot rewrite parent attributes, so its
    // `attributeName` is plain data — the svg judgment is scoped, not global.
    expect(rootTagOf('<div><set attributeName="onload" to="x"/></div>')).toBe("div");
  });
});

describe("fragmentIdWarnings · fragment-brought id", () => {
  it("should report a discarded fragment id with its value in the message", () => {
    const warnings = fragment.fragmentIdWarnings("frag-own-id", "new-id");

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ code: "fragment_ids_ignored", severity: "warning" });
    expect(warnings[0]?.message).toContain('data-hr-id="frag-own-id"');
    expect(warnings[0]?.message).toContain("已忽略");
  });

  it("should stay silent when the fragment brought no id or kept its own", () => {
    expect(fragment.fragmentIdWarnings(undefined, "new-id")).toEqual([]);
    expect(fragment.fragmentIdWarnings("same-id", "same-id")).toEqual([]);
  });
});
