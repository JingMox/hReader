// This layer: `ops/import.ts` per-member judgment — every tag in the keep/drop/section
// sets through real `importForeign` products, discard-reason wording, url locality, the
// dominance rule for trunk selection, heading demotion, title precedence and product
// skeleton details. Flow-level coverage lives in ops-import.test.ts /
// ops-import-adversarial.test.ts. Each case re-imports the module fresh so the
// assertions stand on the module's own definitions (mirrors what mutation runs cover).

import { beforeEach, describe, expect, it, vi } from "vitest";

const loadImport = () => import("../src/ops/import");
type ImportModule = Awaited<ReturnType<typeof loadImport>>;

let importer: ImportModule;
beforeEach(async () => {
  vi.resetModules();
  importer = await loadImport();
});

const reportOf = (html: string, options?: Parameters<ImportModule["importForeign"]>[1]) =>
  importer.importForeign(html, options).report;
const productOf = (html: string, options?: Parameters<ImportModule["importForeign"]>[1]) =>
  importer.importForeign(html, options).html;

/** Content inside <main>: the trunk is fixed so children reach the strip/project layers. */
const doc = (inner: string, head = ""): string =>
  `<html><head>${head}</head><body><main>${inner}</main></body></html>`;
/** Content as body children: exercises trunk selection / outside-trunk counting. */
const docBody = (inner: string, head = ""): string =>
  `<html><head>${head}</head><body>${inner}</body></html>`;

const hasTag = (html: string, tag: string): boolean => new RegExp(`<${tag}[\\s>]`).test(html);

const discardOf = (html: string, what: string) =>
  reportOf(html).discarded.find((entry) => entry.what === what);

describe("importForeign · page furniture drops with its own reason", () => {
  it.each(["nav", "header", "footer", "aside"])(
    "should drop a <%s> child of the trunk as page furniture",
    (tag) => {
      const report = reportOf(doc(`<${tag}>furniture</${tag}><p>body content</p>`));

      expect(discardOf(doc(`<${tag}>furniture</${tag}><p>body content</p>`), tag)).toEqual({
        what: tag,
        reason: "页面框架（导航/页眉/页脚/侧栏）",
        count: 1,
      });
      expect(report.removedElements).toBe(1);
    },
  );
});

describe("importForeign · the keep-set through the product", () => {
  it.each([
    "h3",
    "h4",
    "h5",
    "h6",
    "ul",
    "ol",
    "dl",
    "table",
    "figure",
    "blockquote",
    "pre",
    "hr",
    "details",
    "p",
  ])("should keep top-level <%s> as a block", (tag) => {
    const inner =
      tag === "ul" || tag === "ol"
        ? "<li>x</li>"
        : tag === "dl"
          ? "<dt>t</dt><dd>d</dd>"
          : tag === "table"
            ? "<tr><td>x</td></tr>"
            : "x";

    expect(hasTag(productOf(doc(`<${tag}>${inner}</${tag}>`)), tag)).toBe(true);
  });

  it.each([
    "a",
    "abbr",
    "b",
    "bdi",
    "bdo",
    "br",
    "cite",
    "code",
    "data",
    "del",
    "dfn",
    "em",
    "i",
    "ins",
    "kbd",
    "mark",
    "q",
    "rp",
    "rt",
    "s",
    "samp",
    "small",
    "strong",
    "sub",
    "sup",
    "time",
    "u",
    "var",
    "wbr",
  ])("should fold top-level <%s> into a paragraph run", (tag) => {
    const html = productOf(doc(`<${tag}>x</${tag}>`));

    expect(hasTag(html, "p")).toBe(true);
    expect(hasTag(html, tag)).toBe(true);
  });
});

describe("importForeign · structure tags kept inside kept parents", () => {
  it("should keep <li> inside <ul> rather than unrolling it", () => {
    const html = productOf(doc("<ul><li>x</li></ul>"));

    expect(hasTag(html, "ul")).toBe(true);
    expect(hasTag(html, "li")).toBe(true);
  });

  it("should keep <dt>/<dd> inside <dl>", () => {
    const html = productOf(doc("<dl><dt>t</dt><dd>d</dd></dl>"));

    expect(hasTag(html, "dt")).toBe(true);
    expect(hasTag(html, "dd")).toBe(true);
  });

  it.each(["tbody", "thead", "tfoot", "tr", "td", "th", "caption", "colgroup", "col"])(
    "should keep table structure tag <%s> inside <table>",
    (tag) => {
      const table =
        tag === "tbody" || tag === "thead" || tag === "tfoot"
          ? `<table><${tag}><tr><td>x</td></tr></${tag}></table>`
          : tag === "tr"
            ? "<table><tr><td>x</td></tr></table>"
            : tag === "td" || tag === "th"
              ? `<table><tr><${tag}>x</${tag}></tr></table>`
              : tag === "caption"
                ? "<table><caption>x</caption><tr><td>y</td></tr></table>"
                : "<table><colgroup><col></colgroup><tr><td>y</td></tr></table>";

      expect(hasTag(productOf(doc(table)), tag)).toBe(true);
    },
  );

  it("should keep <figcaption> inside <figure> and <summary> inside <details>", () => {
    expect(
      hasTag(productOf(doc("<figure><figcaption>cap</figcaption></figure>")), "figcaption"),
    ).toBe(true);
    expect(hasTag(productOf(doc("<details><summary>s</summary>x</details>")), "summary")).toBe(
      true,
    );
  });

  it("should unroll a bare <li> at top level into the block flow", () => {
    const html = productOf(doc("<li>x</li>"));

    expect(hasTag(html, "li")).toBe(false);
    expect(hasTag(html, "p")).toBe(true);
  });

  it("should keep a nested h1 inside kept structure", () => {
    expect(hasTag(productOf(doc("<ul><li><h1>T</h1></li></ul>")), "h1")).toBe(true);
  });
});

describe("importForeign · drawing semantics drop whole", () => {
  it.each(["svg", "math", "canvas", "map"])("should drop <%s> whole and count it once", (tag) => {
    const report = reportOf(doc(`<p>text</p><${tag}>inner</${tag}>`));

    expect(discardOf(doc(`<p>text</p><${tag}>inner</${tag}>`), tag)).toEqual({
      what: tag,
      reason: "绘图语义",
      count: 1,
    });
    expect(report.removedElements).toBe(1);
    expect(hasTag(productOf(doc(`<p>text</p><${tag}>inner</${tag}>`)), tag)).toBe(false);
  });
});

describe("importForeign · drop reasons grouped by kind", () => {
  it.each([
    ["<script>x</script>", "script", "可执行脚本"],
    ["<animate></animate>", "animate", "SMIL 动画"],
    ["<set></set>", "set", "SMIL 动画"],
    ["<iframe>x</iframe>", "iframe", "嵌入内容"],
    ["<object></object>", "object", "嵌入内容"],
    ["<embed>", "embed", "嵌入内容"],
    ["<style>x</style>", "style", "样式或资源声明"],
    ["<link>", "link", "样式或资源声明"],
    ["<video></video>", "video", "外部媒体"],
    ["<audio></audio>", "audio", "外部媒体"],
    ["<form></form>", "form", "交互控件"],
    ["<button></button>", "button", "交互控件"],
    ["<input>", "input", "交互控件"],
    ["<select></select>", "select", "交互控件"],
    ["<textarea>x</textarea>", "textarea", "交互控件"],
    ["<template>x</template>", "template", "隐藏或原始文本壳"],
    ["<noscript>x</noscript>", "noscript", "隐藏或原始文本壳"],
    ["<use></use>", "use", "SVG 外部资源引用"],
  ])("should report %s under %s", (markup, what, reason) => {
    expect(discardOf(doc(`<div>${markup}</div><p>content</p>`), what)).toEqual({
      what,
      reason,
      count: 1,
    });
  });
});

describe("importForeign · attribute buckets", () => {
  it.each([
    ["onclick", "on*", "事件处理属性"],
    ["onload", "on*", "事件处理属性"],
    ["style", "style", "内联样式（长相归主题）"],
    ["data-hr-extra", "data-hr-*", "hReader 内部命名空间"],
  ])("should count <%s> under %s with its reason", (attr, what, reason) => {
    const entry = discardOf(doc(`<p ${attr}="v">x</p>`), `属性 ${what}`);

    expect(entry).toEqual({ what: `属性 ${what}`, reason, count: 1 });
  });
});

describe("importForeign · image locality", () => {
  it("should keep a relative-path img but drop a src-less or external one", () => {
    const html = productOf(
      doc('<img src="pic.png"><img><img src="https://e/x.png"><img src="//cdn/x.png">'),
    );

    expect(html).toContain('src="pic.png"');
    expect(html.match(/<img[\s>]/g)).toHaveLength(1);
    expect(discardOf(doc("<img><p>t</p>"), "img")?.reason).toBe("缺少 src 的坏图");
    expect(discardOf(doc('<img src="https://e/x.png"><p>t</p>'), "img")?.reason).toBe(
      "外链图片（只保留 data: 或相对路径）",
    );
  });

  it("should keep a data: image and strip a half-external srcset", () => {
    const kept = productOf(doc('<img src="data:image/png;base64,AAAA">'));

    expect(kept).toContain("data:image/png;base64,AAAA");

    const stripped = productOf(doc('<img src="local.png" srcset="a.png 1x, https://e/x.png 2x">'));

    expect(stripped).toContain('src="local.png"');
    expect(stripped).not.toContain("srcset");
    expect(
      discardOf(doc('<img src="local.png" srcset="a.png 1x, https://e/x.png 2x">'), "属性 srcset")
        ?.reason,
    ).toBe("外链 srcset");
  });

  it("should treat a scheme-looking protocol as external even when exotic", () => {
    const html = productOf(doc('<img src="a+b.c:x.png"><p>t</p>'));

    expect(html).not.toContain("a+b.c:x.png");
  });
});

describe("importForeign · trunk selection dominance", () => {
  it("should fall back to body when two subtrees share the text evenly", () => {
    const report = reportOf(docBody("<div>aaaa</div><div>bbbb</div>"));

    // No single dominator: the whole body is the trunk (argmax would keep one page of a deck).
    expect(report.trunk).toBe("body");
    expect(report.trunkTag).toBeUndefined();
  });

  it("should report the dominant subtree tag when one outweighs the rest", () => {
    const report = reportOf(
      docBody("<article>aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</article><div>b</div>"),
    );

    expect(report.trunk).toBe("largest");
    expect(report.trunkTag).toBe("article");
  });

  it("should keep <main> the trunk even when a sibling carries more text", () => {
    const report = reportOf(
      docBody("<main>tiny</main><div>much much much larger text body here</div>"),
    );

    expect(report.trunk).toBe("main");
  });

  it("should not let page furniture or dropped nodes compete for the trunk", () => {
    const report = reportOf(docBody("<nav>loooooooooooooooooong menu</nav><div>short</div>"));

    expect(report.trunk).toBe("largest");
    expect(report.trunkTag).toBe("div");
  });
});

describe("importForeign · outside-trunk counting", () => {
  it("should count each off-trunk element once at its outermost node", () => {
    const report = reportOf(
      "<html><head><title>t</title><link></head>" +
        "<body><main>main text</main><nav>menu</nav><footer><p>inner</p></footer></body></html>",
    );

    // head (holds <link>, not quiet), nav, footer: three outermost drops — the footer's
    // inner <p> must not double-count.
    expect(report.removedElements).toBe(3);
  });

  it("should not count a head holding only title and meta", () => {
    const report = reportOf(
      "<html><head><title>t</title><meta></head><body><div>content text</div></body></html>",
    );

    expect(report.removedElements).toBe(0);
  });
});

describe("importForeign · sectioning and heading demotion", () => {
  it("should demote an h2 into the section heading", () => {
    const html = productOf(doc("<h2>Topic</h2><p>x</p>"));

    expect(html).toMatch(/<h2[^>]*>Topic<\/h2>/);
  });

  it("should let an h1 open a section when the title came from elsewhere", () => {
    const html = productOf(doc("<h1>Chapter</h1><p>x</p>", "<title>Doc Title</title>"));

    // The title tag wins; the h1 demotes to the section h2 rather than disappearing.
    expect(html).toMatch(/<h1[^>]*>Doc Title<\/h1>/);
    expect(html).toMatch(/<h2[^>]*>Chapter<\/h2>/);
  });

  it("should close a trailing heading-only section instead of dropping it", () => {
    const report = reportOf(doc("<p>x</p><h2>Tail</h2>"));

    expect(report.sections).toBe(2);
  });

  it("should produce one headingless section for a preamble-only document", () => {
    const report = reportOf(doc("<p>x</p>"));

    expect(report.sections).toBe(1);
    expect(hasTag(productOf(doc("<p>x</p>")), "h2")).toBe(false);
  });
});

describe("importForeign · title precedence and the h1 eat rule", () => {
  it("should let the explicit option beat title, h1 and fallback", () => {
    const report = reportOf(doc("<h1>H</h1>", "<title>T</title>"), { title: "Given" });

    expect(report.title).toBe("Given");
    expect(report.titleSource).toBe("option");
  });

  it("should eat the first h1 only when its text equals the chosen title", () => {
    const same = productOf(doc("<h1>Same</h1><p>x</p>", "<title>Same</title>"));
    const different = productOf(doc("<h1>Other</h1><p>x</p>", "<title>Doc T</title>"));

    expect(same).not.toMatch(/<h2[\s>]/);
    expect(different).toMatch(/<h2[^>]*>Other<\/h2>/);
  });

  it("should fall back to the fallback copy when nothing supplies a title", () => {
    const report = reportOf(doc("<p>x</p>"));

    expect(report.title).toBe("未命名");
    expect(report.titleSource).toBe("fallback");
  });
});

describe("importForeign · product skeleton", () => {
  it("should emit the managed-document skeleton with charset, viewport, lang and kind", () => {
    const html = productOf(doc("<p>x</p>", "<title>T</title>"));

    expect(html).toContain('charset="utf-8"');
    expect(html).toContain('name="viewport"');
    expect(html).toContain('<html lang="zh">');
    expect(html).toContain('data-hr-id="root"');
    expect(html).toContain('<main class="hr-layout">');
  });

  it("should carry the html element's lang over and default to zh", () => {
    expect(productOf(`<html lang="en"><body><main><p>x</p></main></body></html>`)).toContain(
      'lang="en"',
    );
    expect(productOf(doc("<p>x</p>"))).toContain('lang="zh"');
  });

  it("should lay out a slides document without the main wrapper", () => {
    const html = productOf(doc("<h1>S1</h1><p>a</p><h1>S2</h1><p>b</p>"), {
      kind: "slides",
    });

    expect(html).not.toContain('<main class="hr-layout">');
    expect(reportOf(doc("<h1>S1</h1><p>a</p>"), { kind: "slides" }).kind).toBe("slides");
  });
});

describe("importForeign · text runs and whitespace", () => {
  it("should accumulate a leading text run into a paragraph before the first block", () => {
    const html = productOf(doc("lead<p>block</p>trail"));

    const leadIdx = html.indexOf(">lead<");
    expect(leadIdx).toBeGreaterThan(-1);
    expect(html.indexOf(">block<")).toBeGreaterThan(leadIdx);
    expect(html).toContain("trail");
  });

  it("should keep significant whitespace verbatim inside <pre>", () => {
    const html = productOf(doc("<pre>  a   b  </pre>"));

    expect(html).toContain("  a   b  ");
  });
});

describe("importForeign · already-managed guard", () => {
  it("should refuse with the managed-document message", () => {
    const managed = productOf(doc("<p>x</p>", "<title>T</title>"));

    let code: unknown;
    let message = "";
    try {
      importer.importForeign(managed);
    } catch (error: unknown) {
      code = Reflect.get(Object(error), "code");
      message = String(Reflect.get(Object(error), "message"));
    }

    expect(code).toBe("invalid_input");
    expect(message).toContain("托管文档");
  });
});
