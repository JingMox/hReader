// This layer: the URL-bypass surface of SVG animations — `;`-separated values must be
// checked item by item, and an animation targeting an "element-level URL attribute" must
// be judged by the same rule as writing href directly; pure-layer import, not via io.

import { describe, expect, it } from "vitest";

import { parseFragment } from "../../src/ops/patch-node";

const codeOfFragment = (html: string): string => {
  try {
    parseFragment(html);
    return "no_throw";
  } catch (error: unknown) {
    const code: unknown = Reflect.get(Object(error), "code");
    return typeof code === "string" ? code : "no_code";
  }
};

describe("values is a semicolon-separated list and must be checked per item", () => {
  it.each([
    '<svg><animate attributeName="href" values="safe;javascript:alert(1)"/></svg>',
    '<svg><animate attributeName="href" values="0 ; 1 ; JavaScript:alert(1)"/></svg>',
    '<svg><animate attributeName="xlink:href" values="a;b;data:text/html;base64,xx"/></svg>',
    '<svg><set attributeName="src" values="ok;java&#9;script:alert(1)"/></svg>',
  ])("should reject %s with forbidden_content", (fragment) => {
    expect(codeOfFragment(fragment)).toBe("forbidden_content");
  });

  it("should not treat a single-value semicolon as a list separator ", () => {
    expect(codeOfFragment('<svg><animate attributeName="href" to="safe;../x.html"/></svg>')).toBe(
      "no_throw",
    );
    expect(codeOfFragment('<svg><animate attributeName="href" values="0;1;0"/></svg>')).toBe(
      "no_throw",
    );
    expect(codeOfFragment('<svg><animate attributeName="href" values="red;blue"/></svg>')).toBe(
      "no_throw",
    );
  });
});

describe("animation-target URL attributes judged the same as a direct href", () => {
  it.each([
    '<svg><animate attributeName="href" to="javascript:alert(1)"/></svg>',
    '<svg><animate attributeName="href" from="  JaVaScRiPt:alert(1)"/></svg>',
    '<svg><animate attributeName="href" by="data:text/html,<script>"/></svg>',
    '<svg><a href="safe;javascript:alert(1)">t</a></svg>',
    '<svg><a xlink:href="0;data:text/html">t</a></svg>',
  ])("should reject %s with forbidden_content", (fragment) => {
    expect(codeOfFragment(fragment)).toBe("forbidden_content");
  });

  it("should still allow animations that target ordinary presentation attributes", () => {
    expect(codeOfFragment('<svg><animate attributeName="fill" to="red"/></svg>')).toBe("no_throw");
    // An animation without attributeName (empty target) must not be killed by the URL check.
    expect(codeOfFragment('<svg><animate to="safe"/></svg>')).toBe("no_throw");
    expect(codeOfFragment('<svg><animate attributeName="opacity" values="0;1;0"/></svg>')).toBe(
      "no_throw",
    );
    // The attribute-level rejection is global; an <animate> outside svg does not get the
    // extra "animation target" check.
    expect(codeOfFragment('<div><animate attributeName="href" to="safe"/></div>')).toBe("no_throw");
    expect(codeOfFragment('<div><animate attributeName="href" to="javascript:x"/></div>')).toBe(
      "forbidden_content",
    );
  });
});

describe("meta · charset-only must also be rejected", () => {
  it("should reject <meta charset> and <meta http-equiv> separately", () => {
    expect(codeOfFragment('<meta charset="utf-8"/>')).toBe("forbidden_content");
    expect(codeOfFragment('<meta http-equiv="refresh" content="0;url=/x"/>')).toBe(
      "forbidden_content",
    );
    expect(codeOfFragment('<meta name="viewport" content="width=device-width"/>')).toBe("no_throw");
  });
});

describe("animation elements · URL attribute matrix (element × attribute × single/list)", () => {
  // The corpus table used to cover only the href attribute name; the src/by/xlink:href
  // and from/by axes were always empty.
  it.each([
    [
      '<svg><animate attributeName="src" from="javascript:alert(1)"/></svg>',
      "src + from single value",
    ],
    ['<svg><animate attributeName="src" by="data:text/html,<b>"/></svg>', "src + by single value"],
    [
      '<svg><animate attributeName="src" values="ok;javascript:alert(1)"/></svg>',
      "src + values list",
    ],
    [
      '<svg><set attributeName="xlink:href" values="a;b;data:text/html"/></svg>',
      "xlink:href + set list",
    ],
    ['<svg><animate xlink:href="safe;javascript:alert(1)"/></svg>', "generic-scan xlink:href list"],
  ])("should reject %s (%s) with forbidden_content", (fragment) => {
    expect(codeOfFragment(fragment)).toBe("forbidden_content");
  });

  it.each([
    [
      '<svg><animate attributeName="src" values="a.png;b.png"/></svg>',
      "src list with only relative URLs",
    ],
    [
      '<svg><animate attributeName="xlink:href" to="https://ok.example/a;b"/></svg>',
      "semicolon inside a single value",
    ],
    ['<svg><animate attributeName="stroke-width" values="1;2;1"/></svg>', "non-URL numeric list"],
  ])("should allow %s (%s)", (fragment) => {
    expect(codeOfFragment(fragment)).toBe("no_throw");
  });
});
