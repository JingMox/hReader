// This layer is the independent judge for the capture CSS scrub: a corpus of
// hostile stylesheets is scrubbed, the outputs are loaded as real <style>
// elements and style attributes in real Chrome, and the parsed CSSOM must
// contain no dangerous scheme anywhere — no rule value, no custom property,
// no CSSImportRule href. The unit oracles regex the bytes; this one asks the
// browser what it actually parsed.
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

// Mirrors the node-side dangerousCssUrl: ws/control-stripped, decoded, lowercased.
const DANGER_EVAL = `
  const dangerous = (value) => {
    const n = String(value).replace(/[\\s\\u0000-\\u001f\\u007f-\\u009f]/g, "").toLowerCase();
    if (n.startsWith("javascript:") || n.startsWith("vbscript:")) return true;
    if (!n.startsWith("data:")) return false;
    const media = n.slice(5).split(",")[0].split(";")[0];
    return !/^(image|font)\\/|^application\\/(x-)?font-|^application\\/vnd\\.ms-fontobject$/.test(media);
  };
`;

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
    // The same judgments in a declaration-list context (style attributes):
    // strip the `a{`/`}` wrapper off each rule-shaped snippet.
    const attrs = snippets
      .map((css) => (/^a\{(.*)\}$/u.exec(css) ?? [])[1])
      .filter((inner): inner is string => inner !== undefined)
      .map((inner, i) => {
        const decl = (scrubCss(inner) ?? "").replaceAll('"', "&quot;");
        return `<div data-a="${String(i)}" style="${decl}"></div>`;
      })
      .join("");
    await page.setContent(
      `<!DOCTYPE html><html><head>${styles}</head><body>${attrs}</body></html>`,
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
    const findings = await page.evaluate(`(() => {
      ${DANGER_EVAL}
      const found = [];
      const walk = (rules) => {
        for (const rule of rules) {
          if (rule instanceof CSSImportRule && dangerous(rule.href)) {
            found.push("@import " + rule.href);
          }
          if (rule.style) {
            for (let i = 0; i < rule.style.length; i += 1) {
              const v = rule.style.getPropertyValue(rule.style[i]);
              if (dangerous(v)) found.push(rule.cssText.slice(0, 80) + " :: " + v);
            }
            if (dangerous(rule.style.cssText)) found.push("cssText " + rule.style.cssText.slice(0, 80));
          }
          if (rule.cssRules) walk(rule.cssRules);
        }
      };
      for (const sheet of document.styleSheets) {
        try { walk(sheet.cssRules); } catch (e) { /* cross-origin-safe anyway */ }
      }
      return JSON.stringify(found);
    })()`);
    expect(JSON.parse(String(findings))).toEqual([]);
  });

  it("should parse no dangerous scheme in any style attribute or computed style", async () => {
    expect(page).toBeDefined();
    if (page === undefined) throw new Error("no page");
    const findings = await page.evaluate(`(() => {
      ${DANGER_EVAL}
      const found = [];
      document.querySelectorAll("[style]").forEach((el) => {
        for (let i = 0; i < el.style.length; i += 1) {
          const v = el.style.getPropertyValue(el.style[i]);
          if (dangerous(v)) found.push(el.getAttribute("data-a") + " :: " + el.style[i] + "=" + v);
        }
        const c = getComputedStyle(el);
        for (const name of ["background", "backgroundImage", "listStyle", "content", "src", "borderImage", "cursor"]) {
          const v = c.getPropertyValue(name);
          if (dangerous(v)) found.push(el.getAttribute("data-a") + " computed " + name + "=" + v);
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
      for (const sheet of document.styleSheets) { try { walk(sheet.cssRules); } catch (e) {} }
      return JSON.stringify({ rules, imports, sheets: document.styleSheets.length });
    })()`);
    const parsed = JSON.parse(String(counts)) as { rules: number; imports: number; sheets: number };
    expect(parsed.sheets).toBe(snippets.length);
    expect(parsed.rules).toBeGreaterThan(30);
    expect(parsed.imports).toBeGreaterThanOrEqual(1);
  });
});
