// Differential property: random pages must come through the pipeline with the
// same structure minus the removed elements, every url-bearing value rewritten
// to exactly the expected final value, and a clean self-check. The expected
// side is computed from the generated spec — not from the implementation's
// html — and every value is decoded off a fresh parse5 tree, never searched in
// the output string.

import { Window } from "happy-dom";
import fc from "fast-check";
import { parse as parse5, serialize as serialize5 } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { describe, expect, it } from "vitest";

import { processResources } from "../src/assets.ts";
import { tokenizeCssUrls } from "../src/css.ts";
import type { DomDocument, DomElement } from "../src/dom.ts";
import { unsafeOutputReason } from "../src/safety.ts";
import {
  dataUrlIsImage,
  normalizedScheme,
  serializePage,
  tokenizeSrcset,
  URL_ATTRS,
} from "../src/serialize.ts";

const PAGE = "https://a.example/dir/page.html";

type SpecNode = SpecEl | { readonly text: string };

interface SpecEl {
  readonly tag: string;
  readonly attrs: readonly (readonly [string, string])[];
  readonly kids: readonly SpecNode[];
}

// ---------------------------------------------------------------------------
// Expected-value model — mirrors the decided rules independently of the impl's
// html output. fetch always refuses, so http(s) urls stay absolute.
// ---------------------------------------------------------------------------

const attrUrlExpected = (raw: string): string => {
  const scheme = normalizedScheme(raw);
  if (scheme === "javascript:" || scheme === "vbscript:") return "#";
  if (scheme === "data:" && !dataUrlIsImage(raw)) return "#";
  if (raw === "" || raw.startsWith("#")) return raw;
  try {
    return new URL(raw, PAGE).href;
  } catch {
    return raw;
  }
};

/**
 * A fetchable slot's final value: everything `attrUrlExpected` yields plus the
 * worker's own `file:` neutralization (only fetchable slots get it).
 */
const fetchableUrlExpected = (raw: string): string => {
  const value = attrUrlExpected(raw);
  return normalizedScheme(value) === "file:" ? "#" : value;
};

/**
 * The serializer's lazy-img semantics: when `currentSrc` resolves differently
 * from the raw `src` attr (a `#`-src resolves to the page url, for one) the
 * resolved url wins and srcset/sizes/loading drop. Mirrors that decision.
 */
const imgSrcResolved = (raw: string): string | undefined => {
  if (raw === "") return undefined;
  let resolved = raw;
  try {
    resolved = new URL(raw, PAGE).href;
  } catch {
    // Unresolvable stays raw — no divergence possible.
  }
  const absolutized = raw.startsWith("#") ? raw : resolved;
  return resolved !== absolutized ? resolved : undefined;
};

/** Whether the slot is one the worker fetches (and therefore rewrites). */
const isFetchableAttr = (spec: SpecEl, name: string): boolean => {
  if (spec.tag === "img" && name === "src") return true;
  if (spec.tag === "video" && name === "poster") return true;
  if (spec.tag === "link" && name === "href") {
    const rel = spec.attrs.find(([n]) => n === "rel")?.[1] ?? "";
    const tokens = rel.trim().toLowerCase().split(/\s+/u);
    return tokens.includes("stylesheet") || tokens.includes("icon");
  }
  return false;
};

const FONT_MIMES =
  /^(font\/|application\/font-|application\/x-font-|application\/vnd\.ms-fontobject)/u;

const dataCssFetchable = (raw: string): boolean => {
  const flat = raw.replaceAll(/[\s\p{Cc}]/gu, "");
  const comma = flat.indexOf(",");
  const meta = comma === -1 ? flat.slice(5) : flat.slice(5, comma);
  const mime = (meta.split(";")[0] ?? "").toLowerCase();
  return mime.startsWith("image/") || FONT_MIMES.test(mime);
};

/**
 * Two-stage model: the serializer absolutizes every non-empty non-fragment
 * token (failures keep the raw text), then the worker applies scheme hygiene
 * to the EMITTED token — dangerous schemes collapse to `#`, non-asset data:
 * collapses (any data: in an @import, whose only payload type is a document),
 * and everything else keeps the emitted form (fetch always refuses, so even
 * http(s) urls stay absolute; generated data urls are far under the inline
 * cap, so none lands as an asset).
 */
const cssUrlExpected = (raw: string, kind: "url" | "import"): string => {
  let emitted = raw;
  if (raw !== "" && !raw.startsWith("#")) {
    try {
      emitted = new URL(raw, PAGE).href;
    } catch {
      // Unresolvable tokens keep their raw text through both stages.
    }
  }
  const scheme = normalizedScheme(emitted);
  if (scheme === "javascript:" || scheme === "vbscript:" || scheme === "file:") return "#";
  if (scheme === "data:") {
    return kind === "import" ? "#" : dataCssFetchable(emitted) ? emitted : "#";
  }
  return emitted;
};

/** Attr names that never survive the serializer on any element. */
const DROPPED_ATTR = (name: string): boolean =>
  name.startsWith("on") || name === "srcdoc" || name === "data-hr-canvas";

const expectedAttrs = (spec: SpecEl): Map<string, string> => {
  const lazySrc =
    spec.tag === "img"
      ? imgSrcResolved(spec.attrs.find(([n]) => n === "src")?.[1] ?? "")
      : undefined;
  const out = new Map<string, string>();
  for (const [name, raw] of spec.attrs) {
    if (DROPPED_ATTR(name)) continue;
    if (lazySrc !== undefined && (name === "srcset" || name === "sizes" || name === "loading")) {
      continue;
    }
    if (name === "src" && lazySrc !== undefined) {
      out.set("src", fetchableUrlExpected(lazySrc));
      continue;
    }
    if (name === "srcset") {
      // Only an img (or a picture's source) srcset is a fetchable slot.
      const candidateExpected = spec.tag === "img" ? fetchableUrlExpected : attrUrlExpected;
      const cands = tokenizeSrcset(raw);
      let value = "";
      let cursor = 0;
      for (const cand of cands) {
        value += raw.slice(cursor, cand.start) + candidateExpected(cand.url);
        cursor = cand.end;
      }
      out.set("srcset", value + raw.slice(cursor));
      continue;
    }
    out.set(
      name,
      URL_ATTRS.has(name)
        ? (isFetchableAttr(spec, name) ? fetchableUrlExpected : attrUrlExpected)(raw)
        : raw,
    );
  }
  const target = out.get("target") ?? "";
  if (spec.tag === "a" && target !== "" && target !== "_self") {
    out.set("rel", "noopener noreferrer");
  }
  return out;
};

// ---------------------------------------------------------------------------
// Random page generation — a spec tree the DOM is built from, so the expected
// structure is known exactly.
// ---------------------------------------------------------------------------

const TAGS = [
  "div",
  "p",
  "span",
  "a",
  "b",
  "i",
  "em",
  "strong",
  "ul",
  "ol",
  "li",
  "section",
  "article",
  "h1",
  "h2",
  "blockquote",
  "code",
  "pre",
  "img",
  "form",
  "object",
  "video",
  "style",
  "script",
  "noscript",
  "template",
  "iframe",
  "area",
  "br",
  "hr",
  "wbr",
  "link",
  "button",
] as const;

// img/br/hr/wbr/area/link are void; iframe children are fallback TEXT — never
// elements — so a generated subtree under one cannot survive a reparse.
const KIDLESS = new Set(["img", "br", "hr", "wbr", "area", "link", "iframe"]);

const urlArb: fc.Arbitrary<string> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      "a.png",
      "a.png?x",
      "a.png#y",
      "/abs/p.png",
      "https://b.example/x.png",
      "//b.example/y.png",
      "#frag",
      "javascript:alert(1)",
      "vbscript:x",
      "data:text/html,<b>x</b>",
      "data:image/png;base64,AAAA",
      "data:,empty",
      "data:font/woff2;base64,AAAA",
      "data:application/x-font-ttf;base64,AAAA",
      "blob:https://x/y",
      "file:///etc/hosts",
      "__hreader_res_0_0_",
      "p__hreader_res_9_12_.png",
      "mailto:a@b",
      "",
      "  java\tscript :x",
      "HTTPS://C.EXAMPLE/Q",
    ),
  },
  { weight: 1, arbitrary: fc.string({ maxLength: 24 }) },
);

const cssTextArb: fc.Arbitrary<string> = fc
  .array(
    fc.oneof(
      {
        weight: 2,
        arbitrary: fc.constantFrom(
          "a{color:red}",
          "b{margin:0}",
          "@media x{a{b:c}}",
          "/* c */",
          'a{content:"</div>"}',
        ),
      },
      { weight: 3, arbitrary: urlArb.map((u) => `a{x:url("${u.replaceAll('"', "")}")}`) },
      { weight: 1, arbitrary: urlArb.map((u) => `a{x:url(${u.replaceAll(/["'()\\\s]/gu, "_")})}`) },
      { weight: 1, arbitrary: urlArb.map((u) => `@import "${u.replaceAll('"', "")}";`) },
    ),
    { maxLength: 4 },
  )
  .map((parts) => parts.join(""));

const attrValueArb = fc.oneof(
  { weight: 2, arbitrary: fc.constantFrom("x", "y z", "on", "1", "-", "_") },
  { weight: 1, arbitrary: fc.string({ maxLength: 16 }) },
);

const srcsetArb: fc.Arbitrary<string> = fc
  .array(
    fc.tuple(
      urlArb.map((u) => u.replaceAll(/\s/gu, "_")),
      fc.constantFrom("1x", "2x", "100w", ""),
    ),
    { maxLength: 4 },
  )
  .map((parts) => parts.map(([u, d]) => (d === "" ? u : `${u} ${d}`)).join(", "));

const plainAttrNames = ["title", "class", "id", "data-x", "aria-label", "contenteditable", "nonce"];

const attrsArb = (tag: string): fc.Arbitrary<readonly (readonly [string, string])[]> => {
  const entries: fc.Arbitrary<readonly [string, string]>[] = [
    fc.tuple(fc.constantFrom(...plainAttrNames), attrValueArb),
    fc.tuple(fc.constantFrom("onclick", "onmouseover"), attrValueArb),
    fc.constant<readonly [string, string]>(["srcdoc", "<p>x</p>"]),
    fc.constant<readonly [string, string]>(["data-hr-canvas", "c99"]),
    fc.tuple(fc.constant("style"), cssTextArb),
    fc.tuple(fc.constant("srcset"), srcsetArb),
  ];
  const urlAttrs: Record<string, readonly string[]> = {
    a: ["href", "ping", "target"],
    img: ["src", "longdesc"],
    form: ["action"],
    object: ["data"],
    video: ["poster", "src"],
    blockquote: ["cite"],
    iframe: ["src"],
    area: ["href"],
    link: ["href"],
    button: ["formaction"],
  };
  for (const name of urlAttrs[tag] ?? []) {
    entries.push(
      fc.tuple(
        fc.constant(name),
        name === "target" ? fc.constantFrom("_blank", "_top", "x") : urlArb,
      ),
    );
  }
  if (tag === "link") {
    entries.push(fc.constant<readonly [string, string]>(["rel", "stylesheet"]));
    entries.push(fc.constant<readonly [string, string]>(["rel", "icon"]));
  }
  return fc.array(fc.oneof(...entries), { maxLength: 5 }).map((list) => {
    const seen = new Set<string>();
    return list.filter(([name]) => {
      if (seen.has(name)) return false;
      seen.add(name);
      return true;
    });
  });
};

const textArb: fc.Arbitrary<string> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.constantFrom(
      "hello",
      "</style><script>alert(1)</script>",
      '"><img src=x onerror=1>',
      "plain text",
      "__hreader_res_0_0_",
      "<b>&amp;</b>",
      "]]>",
      "汉字",
    ),
  },
  { weight: 1, arbitrary: fc.string({ maxLength: 20 }) },
);

const specElArb = (depth: number): fc.Arbitrary<SpecEl> =>
  fc
    .tuple(
      fc.constantFrom(...TAGS),
      fc.array(
        depth <= 0
          ? textArb.map((text) => ({ text }))
          : fc.oneof(
              { weight: 2, arbitrary: textArb.map((text) => ({ text })) },
              { weight: 1, arbitrary: specElArb(depth - 1) },
            ),
        { maxLength: 3 },
      ),
    )
    .chain(([tag, kids]) =>
      fc
        .tuple(
          attrsArb(tag),
          tag === "style" || tag === "script" || tag === "noscript"
            ? cssTextArb.filter((s) => !s.includes("</"))
            : fc.constant(""),
        )
        .map(([attrs, css]) => ({
          tag,
          attrs,
          kids: KIDLESS.has(tag)
            ? []
            : tag === "style" || tag === "script" || tag === "noscript"
              ? [{ text: css }]
              : kids,
        })),
    );

const pageArb = fc.tuple(
  fc.array(specElArb(3), { minLength: 1, maxLength: 6 }),
  fc.array(
    cssTextArb.filter((s) => !s.includes("</")),
    { maxLength: 2 },
  ),
);

// ---------------------------------------------------------------------------
// DOM construction from the spec — programmatic, so hostile strings never pass
// through the html parser on the way in.
// ---------------------------------------------------------------------------

const buildDom = (specs: readonly SpecNode[], styleCss: readonly string[]): DomDocument => {
  const win = new Window({ url: PAGE });
  win.document.write("<html><head><title>t</title></head><body></body></html>");
  const body = win.document.querySelector("body");
  const build = (spec: SpecNode, into: { appendChild: (n: unknown) => void }): void => {
    if ("text" in spec) {
      into.appendChild(win.document.createTextNode(spec.text));
      return;
    }
    const el = win.document.createElement(spec.tag) as unknown as {
      setAttribute: (n: string, v: string) => void;
      appendChild: (n: unknown) => void;
      content?: { appendChild: (n: unknown) => void };
      textContent: string;
    };
    for (const [name, value] of spec.attrs) el.setAttribute(name, value);
    into.appendChild(el);
    const target = spec.tag === "template" && el.content !== undefined ? el.content : el;
    for (const kid of spec.kids) build(kid, target);
  };
  for (const spec of specs) {
    build(spec, body as unknown as { appendChild: (n: unknown) => void });
  }
  for (const css of styleCss) {
    const el = win.document.createElement("style");
    el.textContent = css;
    body?.appendChild(el);
  }
  return win.document as unknown as DomDocument;
};

// ---------------------------------------------------------------------------
// Paired walk: spec (minus dropped elements) vs the final parse5 tree.
// ---------------------------------------------------------------------------

type P5Node = DefaultTreeAdapterTypes.Node;
type P5Element = DefaultTreeAdapterTypes.Element;
type P5Parent = DefaultTreeAdapterTypes.ParentNode;

const DROPPED_TAGS = new Set([
  "script",
  "noscript",
  "base",
  "animate",
  "set",
  "animatemotion",
  "animatetransform",
  "discard",
]);

const kidsOf = (node: P5Node | P5Parent): readonly P5Node[] =>
  "content" in node ? node.content.childNodes : "childNodes" in node ? node.childNodes : [];

const elementsOf = (node: P5Node | P5Parent): readonly P5Element[] =>
  kidsOf(node).filter((n): n is P5Element => "tagName" in n);

const attrsMap = (el: P5Element): Map<string, string> =>
  new Map(
    el.attrs.map((a) => [a.prefix === undefined ? a.name : `${a.prefix}:${a.name}`, a.value]),
  );

const styleTextOf = (el: P5Element): string =>
  el.childNodes.map((c) => ("value" in c ? c.value : "")).join("");

/** A parse5 node as a spec: tag/attrs verbatim, children recursive (template bodies live under `content`). */
const specOf = (node: P5Node): SpecNode | undefined => {
  if ("tagName" in node) {
    const kids = "content" in node ? node.content.childNodes : node.childNodes;
    return {
      tag: node.tagName.toLowerCase(),
      attrs: node.attrs.map(
        (a) => [a.prefix === undefined ? a.name : `${a.prefix}:${a.name}`, a.value] as const,
      ),
      kids: kids.map(specOf).filter((n): n is SpecNode => n !== undefined),
    };
  }
  if (node.nodeName === "#text" && "value" in node) return { text: node.value };
  return undefined;
};

/**
 * The expected body spec comes from what a REAL parser makes of the body's
 * serialized DOM. The DOM is built programmatically, so it can hold nesting no
 * HTML parser reproduces (a `<form>` inside a `<form>` gets dropped, a `<tr>`
 * leaves its table) — and the pipeline parses the serialized page, re-serializes,
 * and the assertion parses THAT, so the oracle runs the same
 * parse5 → serialize5 → parse5 round trip (G90: a single parseFragment pass
 * undercounts — a nested `<form>` that survives the first parse is dropped by
 * the second, and the emitted bytes are what the final parse sees).
 * Attr values stay the SOURCE ones (`body.innerHTML`, before the serializer's
 * url rewriting) — `expectedAttrs` models the rewrite itself.
 */
const specOfBody = (doc: DomDocument): readonly SpecNode[] => {
  const bodyEl = (doc as unknown as { querySelector(s: string): DomElement | null }).querySelector(
    "body",
  );
  const inner = (bodyEl as unknown as { innerHTML: string }).innerHTML;
  const reparsed = parse5(
    serialize5(
      parse5(`<!doctype html><html><body>${inner}</body></html>`, {
        scriptingEnabled: true,
      }),
    ),
  );
  const htmlEl = elementsOf(reparsed).find((e) => e.tagName === "html");
  const body =
    htmlEl === undefined ? undefined : elementsOf(htmlEl).find((e) => e.tagName === "body");
  if (body === undefined) return [];
  return body.childNodes.map(specOf).filter((n): n is SpecNode => n !== undefined);
};

const checkCssTokens = (expected: string, emitted: string, where: string): void => {
  const want = tokenizeCssUrls(expected, 1000).map((t) => cssUrlExpected(t.url, t.kind));
  const got = tokenizeCssUrls(emitted, 1000).map((t) => t.url);
  expect(got, `css urls of ${where}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`).toEqual([
    ...want,
  ]);
};

/** Spec children minus dropped elements and empty texts (an empty #text node serializes to nothing), with adjacent texts coalesced — a serialize + reparse merges sibling #text nodes into one. */
const specKidsOf = (spec: SpecEl): readonly SpecNode[] => {
  const out: SpecNode[] = [];
  for (const k of spec.kids) {
    if ("text" in k) {
      if (k.text === "") continue;
      const last = out[out.length - 1];
      if (last !== undefined && "text" in last) {
        out[out.length - 1] = { text: last.text + k.text };
        continue;
      }
      out.push(k);
      continue;
    }
    if (!DROPPED_TAGS.has(k.tag)) out.push(k);
  }
  return out;
};

const checkElement = (spec: SpecEl, el: P5Element): void => {
  expect(el.tagName.toLowerCase(), `tag for ${spec.tag}`).toBe(spec.tag);
  const expected = expectedAttrs(spec);
  const got = attrsMap(el);
  for (const [name, want] of expected) {
    if (name === "style") {
      const emitted = got.get("style");
      expect(emitted, `<${spec.tag}> must keep the style attr`).toBeDefined();
      checkCssTokens(
        spec.attrs.find(([n]) => n === "style")?.[1] ?? "",
        emitted ?? "",
        `style attr of <${spec.tag}>`,
      );
      continue;
    }
    expect(got.get(name), `attr ${name} of <${spec.tag}>`).toBe(want);
  }
  for (const name of got.keys()) {
    expect(expected.has(name), `unexpected attr ${name} on <${spec.tag}>`).toBe(true);
  }
  if (spec.tag === "style") {
    checkCssTokens(
      spec.kids[0] !== undefined && "text" in spec.kids[0] ? spec.kids[0].text : "",
      styleTextOf(el),
      `<style> body`,
    );
    // Rawtext safety: no literal "</" may survive inside a <style> body.
    expect(styleTextOf(el).includes("</")).toBe(false);
    return;
  }
  const want = specKidsOf(spec);
  const outKids = kidsOf(el);
  expect(outKids.length, `child count of <${spec.tag}>`).toBe(want.length);
  for (const [i, s] of want.entries()) {
    const o = outKids[i];
    expect(o, `child ${String(i)} of <${spec.tag}>`).toBeDefined();
    if ("text" in s) {
      expect(o !== undefined && "value" in o ? o.value : "").toBe(s.text);
      continue;
    }
    expect(
      o !== undefined && "tagName" in o,
      `child ${String(i)} of <${spec.tag}> must be an element`,
    ).toBe(true);
    if (o !== undefined && "tagName" in o) checkElement(s, o);
  }
};

const run = async (kids: readonly SpecNode[], styleCss: readonly string[]) => {
  const doc = buildDom(kids, styleCss);
  const spec = specOfBody(doc);
  const page = serializePage(doc);
  const out = await processResources(
    { html: page.html, canvases: page.canvases, pageUrl: page.url },
    { fetch: () => Promise.reject(new Error("denied")) },
  );
  return { ...out, spec };
};

// ---------------------------------------------------------------------------

/** One generated page through the pipeline: structure, url values, and the fail-closed audit. */
const checkPage = async ([kids, styleCss]: readonly [
  readonly SpecNode[],
  readonly string[],
]): Promise<void> => {
  const { html, spec } = await run(kids, styleCss);
  // (c) the fail-closed audit must pass on every page.
  expect(unsafeOutputReason(html)).toBeUndefined();
  const out = parse5(html);
  const htmlEl = elementsOf(out).find((e) => e.tagName === "html");
  const head =
    htmlEl === undefined ? undefined : elementsOf(htmlEl).find((e) => e.tagName === "head");
  const body =
    htmlEl === undefined ? undefined : elementsOf(htmlEl).find((e) => e.tagName === "body");
  if (htmlEl === undefined || head === undefined || body === undefined) {
    expect.unreachable("output must carry html/head/body");
  }
  // The head carries exactly the injected charset meta — nothing else is
  // allowed to appear there.
  const headElements = elementsOf(head);
  expect(headElements.map((e) => e.tagName)).toEqual(["meta", "title"]);
  const specKids: readonly SpecNode[] = specKidsOf({
    tag: "body",
    attrs: [],
    kids: spec,
  });
  const outKids = kidsOf(body);
  expect(outKids.length).toBe(specKids.length);
  for (const [i, s] of specKids.entries()) {
    const o = outKids[i];
    expect(o).toBeDefined();
    if ("text" in s) {
      expect(o !== undefined && "value" in o ? o.value : "").toBe(s.text);
      continue;
    }
    expect(o !== undefined && "tagName" in o).toBe(true);
    if (o !== undefined && "tagName" in o) checkElement(s, o);
  }
};

describe("differential property · random pages through the whole pipeline", () => {
  it("should keep the structure, rewrite every url to its expected value, and stay clean", async () => {
    await fc.assert(fc.asyncProperty(pageArb, checkPage), { numRuns: 300 });
  });

  it("should keep the structure for the nested-<form> page that broke the one-pass oracle (G90)", async () => {
    // Seed -76662747 generates `form > div > (form, form)` — a DOM no HTML
    // parser reproduces; the spec must model the pipeline's own
    // parse→serialize→parse, which drops the nested forms pass by pass.
    await fc.assert(fc.asyncProperty(pageArb, checkPage), {
      numRuns: 300,
      seed: -76662747,
    });
  });
});
