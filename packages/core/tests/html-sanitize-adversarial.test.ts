// This layer owns the adversarial tests for sanitize's two presets — judging risk across the
// whole "parse → strip → serialize → re-parse in a browser" chain, not only single-point
// verdicts. Covers mXSS, namespace confusion, pseudo-protocol encoding, raw-text shells and
// idempotency.

import { parse as parse5 } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { describe, expect, it } from "vitest";

import { join } from "node:path";

import {
  hasExecutableContent,
  hasExternalResource,
  isDroppedNode,
  nodePatchDeps,
  parseHtml,
  patchFile,
  sanitizedAttributesOf,
  serializeHtml,
} from "../src/index";
import type { HtmlElementNode, HtmlNode } from "../src/index";
import type { SanitizePreset } from "../src/index";
import { ARTICLE_DOC, DOC_FILE } from "./io/fixtures";
import { readTextAt, withWorkspace, writeBytesAt } from "./io/harness";

/**
 * The print pipeline's equivalent stripping (print-html.ts's verdict combination): whole-removal
 * hit → external-resource hit → attribute stripping.
 * Isomorphic to `ops/import`'s stripping layer but without shell removal/projection — this file
 * only tests sanitize verdicts, not import's block projection.
 */
const cleaned = (node: HtmlNode, preset: SanitizePreset): HtmlNode | undefined => {
  if (node.kind === "document") {
    return {
      kind: "document",
      children: node.children.flatMap((child) => {
        const kept = cleaned(child, preset);
        return kept === undefined ? [] : [kept];
      }),
    };
  }
  if (node.kind !== "element") return node;
  if (isDroppedNode(node, preset) || hasExternalResource(node, preset)) return undefined;
  const children = node.children.flatMap((child) => {
    const kept = cleaned(child, preset);
    return kept === undefined ? [] : [kept];
  });
  return {
    kind: "element",
    tag: node.tag,
    attrs: sanitizedAttributesOf(node, preset),
    children,
  };
};

const sanitizedToHtml = (html: string, preset: SanitizePreset): string => {
  const parsed = parseHtml(html);
  const root = cleaned(parsed.root, preset);
  return serializeHtml({
    root: root ?? { kind: "document", children: [] },
    diagnostics: [],
  });
};

/** Browser view: the `hr export`/`hr pdf` product parsed in a scripting-enabled browser — `<noscript>` is raw text. */
const browserParsedElements = (html: string): HtmlElementNode[] => {
  const document = parse5(html, { scriptingEnabled: true });
  const found: HtmlElementNode[] = [];
  const walk = (node: DefaultTreeAdapterTypes.Node): void => {
    if ("tagName" in node) {
      found.push({
        kind: "element",
        tag: node.tagName,
        attrs: node.attrs.map((attribute) => [attribute.name, attribute.value]),
        children: [],
      });
    }
    // A template's real content lives in `.content` (parse5's `childNodes` is empty); other ParentNodes use childNodes directly.
    const children =
      "childNodes" in node ? ("content" in node ? node.content.childNodes : node.childNodes) : [];
    for (const child of children) walk(child);
  };
  walk(document);
  return found;
};

const liveEventAttributes = (html: string): readonly string[] =>
  browserParsedElements(html).flatMap((element) =>
    element.attrs
      .filter(([name]) => name.toLowerCase().startsWith("on"))
      .map(([name, value]) => `${element.tag} ${name}=${value}`),
  );

describe("sanitize adversarial · resolved doubt: <xmp> text pass-through", () => {
  const DOC = "<article><xmp><script>alert(1)</script></xmp><p>正文</p></article>";

  it("should keep <xmp> and pass its script-looking text through under print", () => {
    const out = sanitizedToHtml(DOC, "print");

    // Pass-through is a fact: text is not escaped (xmp is in RAW_TEXT_TAGS). This test records the existing behavior.
    expect(out).toContain("<xmp><script>alert(1)</script></xmp>");
  });

  it("should prove the xmp passthrough is inert when a browser re-parses it", () => {
    const out = sanitizedToHtml(DOC, "print");

    // Conclusion: no real XSS — `<xmp>` is raw text on both the parser and the browser side, so
    // what passes through is a text node, not an element; and a text produced by the parser
    // cannot contain `</xmp` (it was already cut there).
    const elements = browserParsedElements(out);
    expect(elements.filter((element) => element.tag === "script")).toEqual([]);
    expect(liveEventAttributes(out)).toEqual([]);
  });
});

describe("sanitize adversarial · the <noscript> raw-text ambiguity", () => {
  // `<noscript>` content parsed as markup and serialized back to HTML — a `</noscript>` inside
  // attribute values/comments would cut the raw text short in a scripting-enabled browser and
  // produce live elements (mXSS). Removing the whole subtree is the only closing option:
  // stripping attributes only still leaves the `</noscript>` boundary characters to be re-cut as
  // text/markup.
  const ATTR_ESCAPE =
    '<div><noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript></div>';

  it("should drop noscript and its whole subtree under print, leaving no live element", async () => {
    await withWorkspace(async (dir) => {
      await writeBytesAt(join(dir, DOC_FILE), new TextEncoder().encode(ARTICLE_DOC));
      // Consistent with the injection chain and the report: `hr_patch_node`'s append allows
      // `<noscript>` (it is not on the fragment blocklist), and a `</noscript>` inside an
      // attribute value is just ordinary characters — the real defense is on the print-stripping
      // side.
      const result = await patchFile(
        {
          workspace: dir,
          file: DOC_FILE,
          request: { targetId: "box", action: "append", html: ATTR_ESCAPE },
        },
        nodePatchDeps,
      );
      expect(result.changed).toBe(true);
      expect(await readTextAt(join(dir, DOC_FILE))).toContain("noscript");

      const out = sanitizedToHtml(await readTextAt(join(dir, DOC_FILE)), "print");
      const reparsed = browserParsedElements(out);

      expect(reparsed.filter((element) => element.tag === "noscript")).toEqual([]);
      expect(reparsed.filter((element) => element.tag === "img")).toEqual([]);
      expect(liveEventAttributes(out)).toEqual([]);
      expect(hasExecutableContent(parseHtml(out).root)).toBe(false);
    });
  });

  it("should eliminate noscript raw-text ambiguity under import", () => {
    const hostile = '<noscript><p title="</noscript><img src=x onerror=alert(1)>">';
    const out = sanitizedToHtml(`<article>${hostile}</article>`, "import");

    expect(out).not.toContain("noscript");
    expect(liveEventAttributes(out)).toEqual([]);
  });
});

describe("sanitize adversarial · namespaces and second entry points", () => {
  it.each([
    "<svg><script>alert(1)</script></svg>",
    '<math><annotation-xml encoding="text/html"><script>alert(1)</script></annotation-xml></math>',
    '<svg><foreignObject><p onclick="x()">f</p></foreignObject></svg>',
    '<svg><animate attributeName="href" values="javascript:alert(1)"/></svg>',
    '<svg><set attributeName="onmouseover" to="alert(1)"/></svg>',
  ])("should leave no executable surface for %s under import", (hostile) => {
    const out = sanitizedToHtml(`<article>${hostile}</article>`, "import");

    expect(out).not.toContain("<script");
    expect(liveEventAttributes(out)).toEqual([]);
    expect(hasExecutableContent(parseHtml(out).root)).toBe(false);
  });

  it("should strip mXSS-shaped markup down to inert content under print", () => {
    // The classic mglyph/mtext mixed-namespace escape shape: however the parser reorders it, no event attribute may appear in the output.
    const hostile =
      '<math><mtext><table><mglyph><style><!--</style><img title="--><img src=1 onerror=alert(1)>">';
    const out = sanitizedToHtml(`<article>${hostile}</article>`, "print");

    expect(liveEventAttributes(out)).toEqual([]);
  });
});

describe("sanitize adversarial · pseudo-protocol encoding", () => {
  it.each([
    '<a href="&#106;avascript:alert(1)">x</a>',
    '<a href="java&Tab;script:alert(1)">x</a>',
    '<a href="jav&#x09;ascript:alert(1)">x</a>',
    '<a href=" &#14; javascript:alert(1)">x</a>',
    '<a href="javascript&#58;alert(1)">x</a>',
  ])("should strip the entity-obfuscated dangerous href under print: %s", (hostile) => {
    const out = sanitizedToHtml(`<article>${hostile}</article>`, "print");

    expect(out.toLowerCase()).not.toContain("javascript");
  });
});

describe("sanitize adversarial · external url() convention in style attributes", () => {
  // The verdict first decodes escapes per CSS spec and tolerates whitespace inside quotes and
  // case variants: a browser handed `url(\68 ttp://…)` or `url( ' http://…' )` really issues the
  // external request, so matching only the literal `url(//` would be a miss.
  it.each([
    '<p style="background:url(http://evil.example/x.png)">x</p>',
    '<p style="background:url(//evil.example/x.png)">x</p>',
    "<p style=\"background:url('https://evil.example/x.png')\">x</p>",
    '<p style="background:url(\\68 ttp://evil.example/x.png)">x</p>',
    '<p style="background:u\\72 l(\\000068ttp://evil.example/x.png)">x</p>',
    '<p style="background:URL(HTTP://evil.example/x.png)">x</p>',
    "<p style=\"background:url( ' http://evil.example/x.png' )\">x</p>",
    '<p style="background:url(\\2f\\2f evil.example/x.png)">x</p>',
  ])("should drop the external url() shape under print: %s", (hostile) => {
    const out = sanitizedToHtml(`<article>${hostile}</article>`, "print");

    expect(out).not.toContain("evil.example");
  });

  it("should keep a benign inline style when no url() is present", () => {
    const out = sanitizedToHtml('<article><p style="color:#333">x</p></article>', "print");

    expect(out).toContain('style="color:#333"');
  });

  it("should treat non-hex escapes, line continuations and invalid code points per CSS Syntax", () => {
    // The decoder's other three branches: `\!` is a single-char escape, `\<LF>` is a line
    // continuation (deleted), and `\0`/`\110000`/`\d800` (out-of-range or surrogate) all
    // normalize to U+FFFD — none is url(), so the style is kept verbatim.
    const out = sanitizedToHtml(
      "<article><p style=\"content:'\\!\\\n\\0 \\110000 \\d800 x'\">x</p></article>",
      "print",
    );

    expect(out).toContain("style=");
    expect(out).not.toContain("evil.example");
  });
});

describe("sanitize adversarial · full coverage of the whole-removal list", () => {
  it.each([
    '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
    '<base href="https://evil.example/">',
    '<meta http-equiv="refresh" content="0; url=javascript:alert(1)">',
    '<object data="javascript:alert(1)"></object>',
    '<embed src="javascript:alert(1)">',
    "<template><script>alert(1)</script></template>",
    "<xmp><img onerror=alert(1)></xmp>",
    "<noembed><img onerror=alert(1)></noembed>",
    "<plaintext><img onerror=alert(1)>",
  ])("should remove the raw-text/embedded payload under import: %s", (hostile) => {
    const out = sanitizedToHtml(`<article>${hostile}</article>`, "import");

    expect(hasExecutableContent(parseHtml(out).root)).toBe(false);
    expect(liveEventAttributes(out)).toEqual([]);
  });
});

describe("sanitize adversarial · idempotency", () => {
  const HOSTILES = [
    '<article><noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript><p>ok</p></article>',
    '<article><xmp><script>alert(1)</script></xmp><p style="color:red" onclick="f()">ok</p></article>',
    '<article><svg><script>x</script><foreignObject><p>f</p></foreignObject></svg><a href="javascript:x">l</a></article>',
    '<article><img src="https://cdn.example/x.png"><img src="data:image/png;base64,AA"><template><b>t</b></template></article>',
  ];

  it.each(["print", "import"] as const)(
    "should be idempotent under %s: sanitize(sanitize(x)) === sanitize(x)",
    (preset) => {
      for (const hostile of HOSTILES) {
        const once = sanitizedToHtml(hostile, preset);
        const twice = sanitizedToHtml(once, preset);
        expect(twice).toBe(once);
      }
    },
  );
});

describe("hasExecutableContent · false-negative surface", () => {
  it("should report executable for javascript: in form action", () => {
    expect(
      hasExecutableContent(parseHtml('<form action="javascript:alert(1)"><p>x</p></form>').root),
    ).toBe(true);
  });

  it("should report executable for javascript: in button/input formaction", () => {
    expect(
      hasExecutableContent(parseHtml('<button formaction="javascript:alert(1)">go</button>').root),
    ).toBe(true);
    expect(
      hasExecutableContent(parseHtml('<input formaction="javascript:alert(1)" value="go">').root),
    ).toBe(true);
  });

  it("should report executable for an on* attribute with unusual spacing/case", () => {
    expect(hasExecutableContent(parseHtml('<p ONCLICK="x()">t</p>').root)).toBe(true);
    expect(hasExecutableContent(parseHtml('<img src=x onerror = "alert(1)">').root)).toBe(true);
  });

  it("should stay false for <xmp> text passthrough (inert in browser)", () => {
    expect(hasExecutableContent(parseHtml("<xmp><script>alert(1)</script></xmp>").root)).toBe(
      false,
    );
  });
});
