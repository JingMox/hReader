// This layer owns: telling the HTML-namespace `template` apart from same-named elements in
// foreign content (svg/math) — parse5 only gives HTML `template` a `content`; judging by nodeName
// would read undefined.childNodes and crash bare inside svg/math.
// Regression surface: no crash, no lost subtree, real template semantics unchanged, same behavior
// with locations on or off.

import { describe, expect, it } from "vitest";

import { parseHtml, serializeHtml } from "../../src/index";
import { parseFragment } from "../../src/ops/patch-node";
import type { HtmlElementNode, HtmlNode, SourceSpan } from "../../src/html/constants";

const LOCATIONS = [false, true] as const;

const rootOf = (html: string, locations: boolean): HtmlNode =>
  locations ? parseHtml(html, { locations: true }).root : parseHtml(html).root;

const elementsOf = (node: HtmlNode): HtmlElementNode[] => {
  const nested = "children" in node ? node.children.flatMap(elementsOf) : [];
  return node.kind === "element" ? [node, ...nested] : nested;
};

const byTag = (root: HtmlNode, tag: string): HtmlElementNode[] =>
  elementsOf(root).filter((element) => element.tag === tag);

const spanOf = (element: HtmlElementNode | undefined): SourceSpan | undefined =>
  element !== undefined && "span" in element ? element.span : undefined;

const textOf = (node: HtmlNode): string => {
  if (node.kind === "text") return node.value;
  return "children" in node ? node.children.map(textOf).join("") : "";
};

const DOC = (body: string): string => `<html><head></head><body>${body}</body></html>`;

describe("a <template> in foreign content must not be dereferenced as an HTML template", () => {
  it.each([
    ["closed", "<svg><template>x</template></svg>", "x"],
    ["unclosed", "<svg><template>", ""],
    ["uppercase tag", "<svg><TEMPLATE>y</TEMPLATE></svg>", "y"],
    ["math namespace", "<math><template>z</template></math>", "z"],
    ["child element", '<svg><template class="k"><text>t</text></template></svg>', "t"],
    [
      "nested in foreignObject",
      "<svg><foreignObject><template>w</template></foreignObject></svg>",
      "w",
    ],
  ])("should parse %s without throwing and keep the subtree", (_label, body, expectedText) => {
    for (const locations of LOCATIONS) {
      const tree = rootOf(DOC(body), locations);
      const templates = byTag(tree, "template");

      expect(templates).toHaveLength(1);
      expect(textOf(tree)).toBe(expectedText);
      expect(templates[0]?.children).toHaveLength(expectedText.length === 0 ? 0 : 1);
      // The subtree was not swallowed into the invisible area as an HTML template `content`:
      // after serialization it is still in place. The parser completes unclosed / uppercase-tag
      // input anyway; here we assert "the subtree is intact in the normalized output".
      const normalized = DOC(body)
        .replace("<TEMPLATE>", "<template>")
        .replace("</TEMPLATE>", "</template>");
      const closed =
        expectedText.length === 0 ? DOC("<svg><template></template></svg>") : normalized;
      expect(serializeHtml(parseHtml(DOC(body)))).toBe(closed);
    }
  });
});

describe("foreign content subtree fidelity (no crash ≠ no lost content)", () => {
  it("should keep <circle> inside an svg <template> over two round trips", () => {
    const html = DOC('<svg><template><circle cx="1"></circle></template></svg>');
    for (const locations of LOCATIONS) {
      const tree = rootOf(html, locations);
      const circles = byTag(tree, "circle");

      expect(circles).toHaveLength(1);
      expect(circles[0]?.attrs).toEqual([["cx", "1"]]);
      expect(serializeHtml(parseHtml(html))).toBe(html);
      expect(serializeHtml(parseHtml(serializeHtml(parseHtml(html))))).toBe(html);
    }
  });

  it("should keep the single-quoted / self-closing tree even though serialize normalizes quoting", () => {
    const source = DOC("<svg><template><circle cx='1'/></template></svg>");
    const normalized = DOC('<svg><template><circle cx="1"></circle></template></svg>');
    const tree = parseHtml(source).root;
    const circle = byTag(tree, "circle");

    expect(circle).toHaveLength(1);
    expect(circle[0]?.attrs).toEqual([["cx", "1"]]);
    // The serializer normalizes to double quotes and expands self-closing tags (without changing
    // the tree); pin this so "normalization" is not misjudged as "lost content".
    expect(serializeHtml(parseHtml(source))).toBe(normalized);
  });
});

describe("span and round-trip of foreign content", () => {
  it("should give a foreign <template> a real source span in locations mode", () => {
    const tree = parseHtml("<svg><template>x</template></svg>", { locations: true }).root;
    const template = byTag(tree, "template")[0];

    expect(template?.span).toEqual({ start: 5, end: 27, innerStart: 15, innerEnd: 16 });
    expect(byTag(tree, "svg")[0]?.span).toEqual({ start: 0, end: 33, innerStart: 5, innerEnd: 27 });
  });
});

describe("parseFragment (the applyPatch entry) no longer crashes bare", () => {
  it("should survive parseFragment instead of crashing with a TypeError", () => {
    for (const html of [
      "<svg><template>x</template></svg>",
      "<math><template>z</template></math>",
      "<svg><TEMPLATE>y</TEMPLATE></svg>",
    ]) {
      const node = parseFragment(html);

      expect(elementsOf(node).some((element) => element.tag === "template")).toBe(true);
    }
  });

  it("should parse the unclosed variant instead of crashing with a TypeError", () => {
    // Fragment validation has changed to "parse first, validate after": a single-root fragment is
    // completed by the HTML5 error-tolerant parser, so unclosed no longer counts as invalid.
    // This case still guards the "bare crash" it originally worried about: whatever happens, it
    // must yield a tree or an HrError, never a TypeError.
    let node: unknown;
    try {
      node = parseFragment("<svg><template>");
    } catch (thrown: unknown) {
      const code: unknown = Reflect.get(Object(thrown), "code");
      expect(typeof code).toBe("string");
      return;
    }
    expect(Object(node)).toHaveProperty("kind");
  });
});

describe("real template (HTML namespace) semantics unaffected by the fix", () => {
  it("should keep <template> children inline, in <head>, without a <content> wrapper", () => {
    for (const locations of LOCATIONS) {
      const tree = rootOf(
        "<html><head><template>x</template></head><body></body></html>",
        locations,
      );
      const templates = byTag(tree, "template");

      expect(templates).toHaveLength(1);
      expect(templates[0]?.children).toHaveLength(1);
      expect(templates[0] === undefined ? "" : textOf(templates[0])).toBe("x");
      expect(elementsOf(tree).some((element) => element.tag === "content")).toBe(false);
      expect(spanOf(templates[0])).toEqual(
        locations ? { start: 12, end: 34, innerStart: 22, innerEnd: 23 } : undefined,
      );
    }
  });

  it("should emit the HTML template element without any wrapper element", () => {
    const html = "<html><head><template>x</template></head><body></body></html>";

    expect(serializeHtml(parseHtml(html))).toBe(html);
  });
});
