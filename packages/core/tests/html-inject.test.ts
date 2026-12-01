import { readFileSync } from "node:fs";
import { chdir, cwd } from "node:process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { injectNodeIds, parseHtml, serializeHtml } from "../src/index";
import type { InjectedNodeIds } from "../src/index";
import {
  attributeValue,
  codesOf,
  collectElements,
  findElement,
  requireElement,
} from "./html-support";

const HR_ID = "data-hr-id";

const SAMPLE_DOC =
  '<article><h2>标题</h2><section data-hr-component="split-compare"><p>a</p><p>b</p></section></article>';
const ID_SHAPE = /^hr-[0-9a-f]{8}(-\d+)?$/u;

const inject = (html: string): InjectedNodeIds => injectNodeIds(parseHtml(html));

const idOf = (injected: InjectedNodeIds, tag: string): string | undefined => {
  const element = findElement(injected.parsed.root, tag);
  return element === undefined ? undefined : attributeValue(element, HR_ID);
};

const idAttributes = (
  injected: InjectedNodeIds,
  tag: string,
): readonly (readonly [string, string])[] =>
  requireElement(injected.parsed.root, tag).attrs.filter(([name]) => name === HR_ID);

describe("injectNodeIds · injection scope", () => {
  it("should inject block elements inside article and nothing outside it", () => {
    const injected = inject("<main><p>o</p></main><article><h2>a</h2><p>b</p></article>");
    const outside = requireElement(injected.parsed.root, "main").children[0];

    // The outermost <article> itself also enters the injection list (the model root needs a data-hr-id).
    expect(injected.injected).toHaveLength(3);
    if (outside?.kind !== "element") {
      throw new Error("expected an element below <main>");
    }
    const article = requireElement(injected.parsed.root, "article");
    expect(attributeValue(outside, HR_ID)).toBeUndefined();
    expect(attributeValue(article, HR_ID)).toMatch(ID_SHAPE);
    expect(attributeValue(requireElement(article, "p"), HR_ID)).toMatch(ID_SHAPE);
    expect(attributeValue(requireElement(article, "h2"), HR_ID)).toMatch(ID_SHAPE);
  });
});

describe("injectNodeIds · injection scope · continued", () => {
  it("should inject the article element itself as the model root", () => {
    const injected = inject("<article><p>a</p></article>");

    // The model root must carry a data-hr-id, so the article itself is an injection target.
    expect(injected.injected).toHaveLength(2);
    expect(attributeValue(requireElement(injected.parsed.root, "article"), HR_ID)).toMatch(
      ID_SHAPE,
    );
  });

  it("should keep article scope across nested articles", () => {
    const injected = inject("<article><article><p>a</p></article></article>");
    // requireElement starts looking from itself and would return the outer article itself; here we take the two articles in document order and split them.
    const articles = collectElements(injected.parsed.root).filter(
      (element) => element.tag === "article",
    );
    const [outer, inner] = articles;
    if (outer === undefined || inner === undefined) {
      throw new Error("expected an outer and an inner <article>");
    }

    // Only the outermost article itself plus the inner p get injected; the inner article is skipped because insideArticle is true.
    expect(injected.injected).toHaveLength(2);
    expect(attributeValue(outer, HR_ID)).toMatch(ID_SHAPE);
    expect(attributeValue(inner, HR_ID)).toBeUndefined();
  });
});

describe("injectNodeIds · div and the vocabulary", () => {
  // `div` unconditionally enters `ADDRESSABLE_TAGS` — annotations and patches must be able to
  // hit ordinary containers, with no `data-hr-component` required. This case guards "don't grade
  // it by the component attribute again".
  it("should give a plain div the same id treatment as a component div", () => {
    const injected = inject(
      '<article><div>a</div><div data-hr-component="kpi-bento">b</div></article>',
    );

    const withIds = collectElements(injected.parsed.root).filter(
      (element) => attributeValue(element, HR_ID) !== undefined,
    );
    // The article itself also carries an id, so pick that div out by its component attribute (in document order it sits after the article).
    const tagged = withIds.find(
      (element) => attributeValue(element, "data-hr-component") === "kpi-bento",
    );
    expect(injected.injected).toHaveLength(3);
    expect(withIds).toHaveLength(3);
    expect(withIds.filter((element) => element.tag === "div")).toHaveLength(2);
    expect(tagged?.tag).toBe("div");
  });

  it("should give distinct ids to distinct elements in the same document", () => {
    const injected = inject(
      "<article><h2>t</h2><p>a</p><p>a</p><section><p>a</p></section></article>",
    );

    expect(injected.injected).toHaveLength(6);
    expect(new Set(injected.injected).size).toBe(6);
  });
});

describe("injectNodeIds · block-level vocabulary", () => {
  // Inline and unknown tags still get no id; `h5`/`h6`/`div` are members of the addressable
  // surface, so all of them deserve an id.
  it("should skip inline and unknown tags but id h5, h6 and plain div", () => {
    const html =
      "<article><nav>n</nav><h5>t</h5><h6>t</h6><span>s</span><div>d</div><article><p>a</p></article></article>";

    const injected = inject(html);
    const span = requireElement(injected.parsed.root, "span");

    expect(injected.injected).toHaveLength(6);
    expect(attributeValue(span, HR_ID)).toBeUndefined();
  });
});

describe("injectNodeIds · real document", () => {
  it("should inject every block tag the card enumerates", () => {
    const tags = [
      "section",
      "header",
      "footer",
      "p",
      "h1",
      "h2",
      "h3",
      "h4",
      "ul",
      "ol",
      "li",
      "table",
      "figure",
      "details",
      "pre",
      "blockquote",
    ];
    const html = `<article>${tags.map((tag) => `<${tag}>x</${tag}>`).join("")}</article>`;

    expect(inject(html).injected).toHaveLength(tags.length + 1);
  });
});

describe("injectNodeIds · canonical document skeleton", () => {
  it("should inject the canonical document fixture without touching the meta script", () => {
    const html = readFileSync(
      fileURLToPath(new URL("fixtures/canonical-document.html", import.meta.url)),
      "utf8",
    );
    const injected = inject(html);

    expect(injected.injected).toHaveLength(5);
    expect(idOf(injected, "section")).toBe("sec-problem");
    expect(attributeValue(requireElement(injected.parsed.root, "script"), HR_ID)).toBeUndefined();
    expect(codesOf(injected.parsed)).toEqual([]);
  });
});

describe("injectNodeIds · existing IDs", () => {
  it("should keep a valid existing id without reporting it as injected", () => {
    const injected = inject('<article><p data-hr-id="custom-1">a</p></article>');

    expect(idOf(injected, "p")).toBe("custom-1");
    // An existing id does not enter injected; the article itself has no id, so it is the only entry.
    expect(injected.injected).toHaveLength(1);
    expect(attributeValue(requireElement(injected.parsed.root, "article"), HR_ID)).toBe(
      injected.injected[0],
    );
    expect(codesOf(injected.parsed)).toEqual([]);
  });

  it("should rewrite an invalid existing id and report invalid_hr_id", () => {
    const injected = inject('<article><p data-hr-id="Bad Id">a</p></article>');

    const [diagnostic] = injected.parsed.diagnostics;
    expect(diagnostic?.code).toBe("invalid_hr_id");
    expect(diagnostic?.message).toContain('data-hr-id="Bad Id"');
    expect(diagnostic?.path).toBe("html[0]>body[1]>article[0]>p[0]");
    expect(idOf(injected, "p")).toMatch(ID_SHAPE);
    expect(idAttributes(injected, "p")).toHaveLength(1);
  });

  it("should treat an empty data-hr-id as invalid", () => {
    const injected = inject('<article><p data-hr-id="">a</p></article>');

    expect(codesOf(injected.parsed)).toEqual(["invalid_hr_id"]);
    expect(idOf(injected, "p")).toMatch(ID_SHAPE);
  });

  it("should append diagnostics after the parse-level ones instead of replacing them", () => {
    // `1abc` is invalid (the first character must be a letter); `X` is a legal id under the new shape and cannot serve as the counterexample.
    const injected = inject(
      '<article><p data-hr-id="1abc">a</p><div data-hr-component="nope">b</div></article>',
    );

    expect(codesOf(injected.parsed)).toEqual(["invalid_component", "invalid_hr_id"]);
  });
});

describe("injectNodeIds · determinism", () => {
  it("should produce byte-identical output for the same input twice", () => {
    const first = inject(SAMPLE_DOC);
    const second = inject(SAMPLE_DOC);

    expect(serializeHtml(second.parsed)).toBe(serializeHtml(first.parsed));
    expect(second.injected).toEqual(first.injected);
  });

  it("should not depend on the process cwd", () => {
    const original = cwd();
    const baseline = serializeHtml(inject(SAMPLE_DOC).parsed);
    try {
      chdir(tmpdir());
      expect(serializeHtml(inject(SAMPLE_DOC).parsed)).toBe(baseline);
    } finally {
      chdir(original);
    }
  });

  it("should stay stable across 20 interleaved injections", async () => {
    const baseline = serializeHtml(inject(SAMPLE_DOC).parsed);
    const tasks = Array.from({ length: 20 }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return serializeHtml(inject(SAMPLE_DOC).parsed);
    });
    const results = await Promise.all(tasks);

    expect(results).toHaveLength(20);
    expect(new Set(results)).toEqual(new Set([baseline]));
  });
});

describe("injectNodeIds · idempotence", () => {
  it("should be idempotent: re-injecting already-injected output injects nothing", () => {
    const once = inject(SAMPLE_DOC);
    const twice = injectNodeIds(once.parsed);

    expect(twice.injected).toEqual([]);
    expect(serializeHtml(twice.parsed)).toBe(serializeHtml(once.parsed));
  });
});

describe("injectNodeIds · id conflict suffixes", () => {
  const baseDoc = "<article><p>a</p></article>";

  it("should append -2 when the computed base id is already taken", () => {
    const base = idOf(inject(baseDoc), "p");
    if (base === undefined) {
      throw new Error("expected an injected id");
    }
    const injected = inject(`<article><span data-hr-id="${base}">z</span><p>a</p></article>`);

    expect(idOf(injected, "p")).toBe(`${base}-2`);
  });

  it("should walk past taken suffixes instead of reusing them", () => {
    const base = idOf(inject(baseDoc), "p");
    if (base === undefined) {
      throw new Error("expected an injected id");
    }
    const injected = inject(
      `<article><span data-hr-id="${base}">z</span><span data-hr-id="${base}-2">z</span><p>a</p></article>`,
    );

    expect(idOf(injected, "p")).toBe(`${base}-3`);
  });

  it("should keep suffixed ids stable on a second run", () => {
    const base = idOf(inject(baseDoc), "p");
    if (base === undefined) {
      throw new Error("expected an injected id");
    }
    const seeded = inject(`<article><span data-hr-id="${base}">z</span><p>a</p></article>`);
    const again = injectNodeIds(seeded.parsed);

    expect(again.injected).toEqual([]);
    expect(idOf(again, "p")).toBe(`${base}-2`);
  });
});
