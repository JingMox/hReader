// This layer is the independent judge for the capture CSS scrub: a corpus of
// hostile stylesheets is scrubbed, the outputs are loaded as real <style>
// elements and style attributes in real Chrome, and the parsed CSSOM must
// contain no dangerous scheme anywhere — no rule cssText, no declaration
// value (custom properties included), no CSSImportRule href, no
// CSSNamespaceRule namespaceURI. The unit oracles regex the bytes; this one
// asks the browser what it actually parsed.
//
// The detector cannot trust startsWith on a serialized value: Chrome reports
// url(javascript:x) as url("javascript:x") and keeps content strings quoted,
// so every url(...) payload and every quoted string inside each parsed value
// has to be extracted, decoded and judged on its own. To prove that
// extraction actually works, the page also loads the same corpus RAW
// (unscrubbed): the first test asserts the detector flags a known minimum
// number of raw sheets — at least one hit per scheme family — so a broken
// detector fails the suite instead of silently passing.
//
// Skip contract: same as the other chrome tests — no Chrome prints SKIPPED
// and skips (never silent).

import { existsSync } from "node:fs";

import { launch, type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { skipLineOf, skipReasonOf } from "../../packages/cli/src/commands/print-skip.ts";
import { scrubCss } from "../../packages/core/src/css/scrub.ts";
import { killPid, registerChild } from "../leak-guard/registry.ts";

const SYSTEM_CHROME = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
];

const chromeFoundOf = (): string | undefined => {
  const override = process.env["HREADER_CHROME"];
  if (override !== undefined && override !== "") {
    return existsSync(override) ? override : undefined;
  }
  return SYSTEM_CHROME.find((path) => existsSync(path));
};

const SKIP_REASON = skipReasonOf({ ...process.env, CHROME_BIN: chromeFoundOf() ?? "" });
if (SKIP_REASON !== null) process.stdout.write(skipLineOf(SKIP_REASON));

/* ------------------------------ corpus ------------------------------ */

const URL_NAMES = ["url", "u\\72 l", "\\75 rl", "\\75\\72\\6c", "u\\000072l", "U\\52 L"];
const DANGEROUS = [
  "javascript:alert(1)",
  "vbscript:x",
  "data:text/html,x",
  "data:text/css,a{b:c}",
  "data:application/pdf,x",
  "jav\\61script:x",
  "java\tscript:x",
];
const SAFE = ["a.png", "data:image/png;base64,AAAA", "data:font/woff2;base64,AAAA", "#f"];

const snippets: string[] = [];

// url-token forms: every name spelling x every payload.
for (const name of URL_NAMES) {
  for (const payload of [...DANGEROUS, ...SAFE]) {
    snippets.push(`a{background:${name}(${payload})}`);
    snippets.push(`a{background:${name}( ${payload} )}`);
  }
}
// url("...") function-with-string-arg forms.
for (const name of URL_NAMES) {
  for (const payload of DANGEROUS) {
    snippets.push(`a{background:${name}("${payload}")}`);
    snippets.push(`a{background:${name}('${payload}')}`);
  }
}
snippets.push('a{background:url( "javascript:x" )}');
// Bare-string URL slots + context-free string judgments.
for (const fn of ["image-set", "-webkit-image-set", "im\\61ge-set", "image", "cross-fade", "src"]) {
  for (const payload of DANGEROUS.slice(0, 4)) {
    snippets.push(`a{background:${fn}("${payload}" 1x)}`);
  }
}
snippets.push(
  'a{content:"javascript:x"}',
  "a{content:'javascript:x'}",
  'a{--x:"javascript:x"}',
  "a{--x:url(javascript:x);background:var(--x)}",
  "a{background:var(--x,url(javascript:x))}",
  "@font-face{src:url(javascript:x)}",
  '@font-face{src:"javascript:x"}',
  'a{content:"data:text/html,x"}',
  'a{content:"#"}',
  'a{content:"a.png"}',
  'a{background:image-set("data:image/png,x" 1x)}',
);
// @import in every target form.
for (const payload of DANGEROUS) {
  snippets.push(`@import "${payload}";`, `@import url(${payload});`, `@import url("${payload}");`);
}
snippets.push(
  "@import u\\72 l(data:text/css,a{b:c});",
  "@import url(data:text/css,a{b:c}) screen;",
);
// At-keywords whose name decodes to `import` through an escape or uppercase:
// the dangerous rule drops exactly like the plain spelling. A non-import
// at-keyword keeps its rule — only the dangerous string inside rewrites — and
// an @import whose prelude is a non-url function is not an import target.
snippets.push(
  "@\\69mport url(javascript:x);",
  '@\\69 mport "javascript:x";',
  "@\\000069mport url(vbscript:x);",
  "@IMPORT url(javascript:x);",
  "@im\\70ort url(data:text/css,a{b:c});",
  '@namespace "javascript:x";',
  '@charset "javascript:x";',
  '@font-feature-values "javascript:x" {@annotation{f:1}}',
  '@import image-set("javascript:x");',
  '@import src("javascript:x");',
);
// Dead properties and expression().
snippets.push(
  "a{behavior:url(x.htc)}",
  "a{-moz-binding:url(x.xml)}",
  "a{-\\6d oz-binding:url(x.xml)}",
  "a{*behavior:url(x)}",
  "a{width:expression(alert(1))}",
  "a{width:e\\78 pression(alert(1))}",
  "a{width:expression (alert(1))}",
);
// Bad tokens fail closed: the containing declaration/rule must go.
snippets.push(
  'a{color:red;background:url("javascript:alert}',
  "a{background:url(javascript:x y)}",
  'a{content:"unterminated string',
  "a{background:url(a b)}",
  "x url(bad y){c:d}",
  'x "unterminated{p:a}',
  '@import url("x',
  '@import "x',
);
// Inert keeps that must parse benign (or be dropped by the browser itself).
snippets.push(
  "a{color:red}",
  "a{background:url(#frag)}",
  "a{background:url\\28 javascript:x)}", // an ident, never a url() call
  "a{content:'\u005cn'}",
  "@import url(https://example.invalid/x.css);",
  "p{a:b}q{c:d}",
);

/* ------------------------------ oracles ------------------------------ */

/* The judge that runs inside the page. For each parsed value — a rule's
   cssText, each declaration value (custom properties included), an
   CSSImportRule's href, a CSSNamespaceRule's namespaceURI — candidates()
   collects every URL-ish payload: the value itself (a bare URL like an import
   href), every url(...) payload (quoted or not) and every quoted string.
   Each candidate is CSS-escape decoded, stripped of whitespace/control the
   way scheme matching does, and flagged on javascript:, vbscript: or a
   data: media type that is not image/font — the same rule as the node-side
   dangerousCssUrl. */
const DANGER_EVAL = `
  const decodeCss = (value) =>
    String(value).replace(/\\\\(?:[0-9a-f]{1,6}\\s?|\\r\\n|[\\n\\r\\f]|.)/gis, (escape) => {
      const body = escape.slice(1);
      const digits = /^[0-9a-f]{1,6}$/i.test(body)
        ? body
        : /^[0-9a-f]{1,6}\\s$/i.test(body)
          ? body.slice(0, -1)
          : undefined;
      if (digits === undefined) return /^[\\n\\r\\f]/.test(body) ? "" : body;
      const point = parseInt(digits, 16);
      return point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)
        ? "\\ufffd"
        : String.fromCodePoint(point);
    });
  const normalizedScheme = (raw) =>
    String(raw).replace(/[\\s\\u0000-\\u001f\\u007f-\\u009f]/g, "").toLowerCase();
  const schemeDangerous = (raw) => {
    const n = normalizedScheme(raw);
    if (n.startsWith("javascript:") || n.startsWith("vbscript:")) return true;
    if (!n.startsWith("data:")) return false;
    const media = n.slice(5).split(",")[0].split(";")[0];
    return !/^(image|font)\\/|^application\\/(x-)?font-|^application\\/vnd\\.ms-fontobject$/.test(
      media,
    );
  };
  const candidates = (value) => {
    const text = String(value);
    const found = [text];
    for (const m of text.matchAll(/"((?:[^"\\\\]|\\\\.)*)"|'((?:[^'\\\\]|\\\\.)*)'/gs)) {
      found.push(m[1] === undefined ? m[2] : m[1]);
    }
    /* A url( preceded by a name char or backslash is inside a longer ident,
       never a real url token. Quoted payloads are already collected by the
       string scan above; the unquoted form runs to the closing paren. */
    for (const m of text.matchAll(/(?<![\\w\\\\-])url\\(/gi)) {
      let j = m.index + m[0].length;
      while (j < text.length && " \\t\\n\\r\\f".includes(text[j])) j += 1;
      if (text[j] === '"' || text[j] === "'") continue;
      let k = j;
      while (k < text.length && text[k] !== ")") k += 1;
      found.push(text.slice(j, k).trim());
    }
    return found;
  };
  const dangerousHits = (value) => {
    const hits = [];
    for (const c of candidates(value)) {
      const decoded = decodeCss(c);
      if (schemeDangerous(decoded)) hits.push(normalizedScheme(decoded));
    }
    return hits;
  };
  const scanDecl = (decl, sink) => {
    for (let i = 0; i < decl.length; i += 1) sink(decl.getPropertyValue(decl[i]));
  };
  const scanRules = (rules, sink) => {
    for (const rule of rules) {
      sink(rule.cssText);
      if (rule instanceof CSSImportRule) sink(rule.href);
      if (rule instanceof CSSNamespaceRule) sink(rule.namespaceURI);
      if (rule.style) scanDecl(rule.style, sink);
      if (rule.cssRules) scanRules(rule.cssRules, sink);
      if (rule.styleSheet) {
        try {
          scanRules(rule.styleSheet.cssRules, sink);
        } catch (e) {
          /* cross-origin or failed import — its href was scanned already */
        }
      }
    }
  };
`;

/* Number of raw corpus sheets/attributes the detector must flag at minimum.
   The corpus keeps ~350 dangerous-scheme payloads reachable in the CSSOM;
   a startsWith-only detector sees only the ~30 bare import hrefs. The bound
   sits far under the real count and far over the broken-detector count. */
const RAW_MIN_FLAGGED = 100;

describe.skipIf(SKIP_REASON !== null)("css scrub corpus on real Chrome", () => {
  let browser: Browser | undefined;
  let page: Page | undefined;

  beforeAll(async () => {
    const bin = chromeFoundOf();
    if (bin === undefined) throw new Error("no Chrome binary");
    browser = await launch({
      executablePath: bin,
      headless: true,
      args: ["--disable-gpu", "--no-sandbox", "--no-first-run"],
      timeout: 30_000,
    });
    const proc = browser.process();
    if (proc !== null) {
      registerChild(proc, { group: process.platform !== "win32", tag: "chrome" });
    }
    page = await browser.newPage();
    const styles = snippets
      .map((css, i) => `<style data-i="${String(i)}">${scrubCss(css) ?? ""}</style>`)
      .join("");
    // The same corpus unscrubbed — the detector self-check's input.
    const rawStyles = snippets
      .map((css, i) => `<style data-r="${String(i)}">${css}</style>`)
      .join("");
    // The same judgments in a declaration-list context (style attributes):
    // strip the `a{`/`}` wrapper off each rule-shaped snippet.
    const innerOf = snippets.map((css) => (/^a\{(.*)\}$/u.exec(css) ?? [])[1]);
    const attrs = innerOf
      .filter((inner): inner is string => inner !== undefined)
      .map((inner, i) => {
        const decl = (scrubCss(inner) ?? "").replaceAll('"', "&quot;");
        return `<div data-a="${String(i)}" style="${decl}"></div>`;
      })
      .join("");
    const rawAttrs = innerOf
      .filter((inner): inner is string => inner !== undefined)
      .map(
        (inner, i) =>
          `<div data-ra="${String(i)}" style="${inner.replaceAll('"', "&quot;")}"></div>`,
      )
      .join("");
    await page.setContent(
      `<!DOCTYPE html><html><head>${styles}${rawStyles}</head><body>${attrs}${rawAttrs}</body></html>`,
      {
        waitUntil: "load",
        timeout: 30_000,
      },
    );
  }, 60_000);

  afterAll(async () => {
    const proc = browser?.process() ?? null;
    await browser?.close().catch(() => undefined);
    if (proc !== null && proc.exitCode === null && proc.signalCode === null) {
      killPid(proc.pid ?? -1, process.platform !== "win32");
    }
  });

  it("should parse no dangerous scheme in any stylesheet rule, value or import href", async () => {
    expect(page).toBeDefined();
    if (page === undefined) throw new Error("no page");
    expect(snippets.length).toBeGreaterThanOrEqual(100);
    const report = await page.evaluate(`(() => {
      ${DANGER_EVAL}
      const found = [];
      const rawFound = new Map();
      const scrubbedSink = (tag) => (value) => {
        const hits = dangerousHits(value);
        if (hits.length > 0) {
          found.push(tag + " :: " + String(value).slice(0, 60) + " :: " + [...new Set(hits)].join(" | "));
        }
      };
      const rawSink = (tag) => (value) => {
        const hits = dangerousHits(value);
        if (hits.length === 0) return;
        const set = rawFound.get(tag) ?? new Set();
        for (const h of hits) set.add(h);
        rawFound.set(tag, set);
      };
      for (const el of document.querySelectorAll("style[data-i]")) {
        try { scanRules(el.sheet.cssRules, scrubbedSink("style#" + el.getAttribute("data-i"))); } catch (e) {}
      }
      for (const el of document.querySelectorAll("style[data-r]")) {
        try { scanRules(el.sheet.cssRules, rawSink("style#" + el.getAttribute("data-r"))); } catch (e) {}
      }
      for (const el of document.querySelectorAll("div[data-ra]")) {
        scanDecl(el.style, rawSink("attr#" + el.getAttribute("data-ra")));
      }
      const raw = [...rawFound.entries()].map(([i, set]) => ({ i, hits: [...set] }));
      return JSON.stringify({ found, raw });
    })()`);
    const parsed = JSON.parse(String(report)) as {
      found: string[];
      raw: { i: string; hits: string[] }[];
    };
    // Detector self-check: the RAW corpus must flag a solid minimum of
    // elements and at least one payload per scheme family — a broken
    // extractor cannot pass this, so the clean-corpus verdict below is real.
    expect(parsed.raw.length).toBeGreaterThanOrEqual(RAW_MIN_FLAGGED);
    const payloads = parsed.raw.flatMap((entry) => entry.hits);
    expect(payloads.some((p) => p.startsWith("javascript:"))).toBe(true);
    expect(payloads.some((p) => p.startsWith("vbscript:"))).toBe(true);
    expect(payloads.some((p) => p.startsWith("data:"))).toBe(true);
    expect(parsed.found).toEqual([]);
  });

  it("should parse no dangerous scheme in any style attribute or computed style", async () => {
    expect(page).toBeDefined();
    if (page === undefined) throw new Error("no page");
    const findings = await page.evaluate(`(() => {
      ${DANGER_EVAL}
      const found = [];
      document.querySelectorAll("div[data-a]").forEach((el) => {
        for (let i = 0; i < el.style.length; i += 1) {
          for (const hit of dangerousHits(el.style.getPropertyValue(el.style[i]))) {
            found.push(el.getAttribute("data-a") + " :: " + el.style[i] + "=" + hit);
          }
        }
        const c = getComputedStyle(el);
        for (const name of ["background", "backgroundImage", "listStyle", "content", "src", "borderImage", "cursor"]) {
          for (const hit of dangerousHits(c.getPropertyValue(name))) {
            found.push(el.getAttribute("data-a") + " computed " + name + "=" + hit);
          }
        }
      });
      return JSON.stringify(found);
    })()`);
    expect(JSON.parse(String(findings))).toEqual([]);
  });

  it("should let the kept-benign rules actually parse (the page is not vacuous)", async () => {
    expect(page).toBeDefined();
    if (page === undefined) throw new Error("no page");
    const counts = await page.evaluate(`(() => {
      let rules = 0;
      let imports = 0;
      const walk = (list) => {
        for (const rule of list) {
          rules += 1;
          if (rule instanceof CSSImportRule) imports += 1;
          if (rule.cssRules) walk(rule.cssRules);
        }
      };
      for (const el of document.querySelectorAll("style[data-i]")) {
        try { walk(el.sheet.cssRules); } catch (e) {}
      }
      return JSON.stringify({ rules, imports, sheets: document.querySelectorAll("style[data-i]").length });
    })()`);
    const parsed = JSON.parse(String(counts)) as { rules: number; imports: number; sheets: number };
    expect(parsed.sheets).toBe(snippets.length);
    expect(parsed.rules).toBeGreaterThan(30);
    expect(parsed.imports).toBeGreaterThanOrEqual(1);
  });
});
