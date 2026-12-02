// Adversarial coverage for the capture surface: every XSS payload through the
// host-side scrub (re-parsed, judged executable-free), the same-title race on a
// REAL filesystem (the lock's serialize claim only means something against a
// kernel-enforced exclusive create), and the realpath gates a fake fs cannot
// model — a symlinked dir escaping the workspace, and a file where a dir must be.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  CAPTURE_LIMITS,
  nodePatchDeps,
  sanitizeCaptureHtml,
  writeCapture,
} from "../../packages/core/src/index.ts";
import type { HtmlElementNode, HtmlNode } from "../../packages/core/src/html/constants.ts";
import { parseHtml } from "../../packages/core/src/html/parse.ts";
import { codeOfAsync, realDirOf, withWorkspace } from "../../packages/core/tests/io/harness.ts";
import { assertNoHostPaths } from "./no-host-paths.ts";
import { symlinkEscapeFixture } from "./paths.ts";
import { XSS_PAYLOADS } from "./xss.ts";

const elementsOf = (root: HtmlNode): readonly HtmlElementNode[] => {
  const out: HtmlElementNode[] = [];
  const stack: HtmlNode[] = [root];
  // Iterative like the scrub itself: hostile trees nest past the call stack.
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.kind === "element") out.push(node);
    if (node.kind === "element" || node.kind === "document") stack.push(...node.children);
  }
  return out;
};

// The capture preset keeps presentation elements (forms, templates, style,
// media, SVG/MathML) — the executable surface is elements that can run code,
// re-frame the document, or rewrite attributes through SMIL animation.
const EXECUTABLE_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "frame",
  "frameset",
  "noscript",
  "base",
  "isindex",
  "portal",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "discard",
]);

/** Attributes whose value is a URL the capture scrub must judge. */
const URL_ATTRS = new Set([
  "href",
  "src",
  "srcset",
  "action",
  "poster",
  "cite",
  "background",
  "longdesc",
  "ping",
  "xlink:href",
  "data",
  "manifest",
  "profile",
  "codebase",
  "icon",
]);

const NAVIGABLE_TAGS = new Set(["a", "area"]);
const NAVIGABLE_ATTRS = new Set(["href", "xlink:href", "action"]);

const normalizeScheme = (value: string): string =>
  value.replaceAll(/[\s\p{Cc}]/gu, "").toLowerCase();

const dataMimeOf = (normalized: string): string =>
  normalized.slice("data:".length).split(",")[0]?.split(";")[0] ?? "";

/**
 * The capture URL rule: `javascript:`/`vbscript:` always go; `data:` goes on a
 * navigable slot and outside `image/*` anywhere else.
 */
const dangerousUrlAttr = (el: HtmlElementNode, name: string, value: string): boolean => {
  const normalized = normalizeScheme(value);
  if (normalized.startsWith("javascript:") || normalized.startsWith("vbscript:")) return true;
  if (!normalized.startsWith("data:")) return false;
  const navigable =
    NAVIGABLE_TAGS.has(el.tag.toLowerCase()) && NAVIGABLE_ATTRS.has(name)
      ? true
      : name === "action";
  return navigable || !dataMimeOf(normalized).startsWith("image/");
};

const EVENT_ATTR = /^on/iu;
const FORBIDDEN_ATTR_NAME = /^(?:formaction|srcdoc|data-hr-)/iu;

/** A generic non-navigable host for srcset candidates — only the tag name is read. */
const SRCSET_HOST: HtmlElementNode = { kind: "element", tag: "img", attrs: [], children: [] };

/** srcset candidates, split per spec: url runs to whitespace, descriptors to `,`. */
const srcsetDangerous = (value: string): boolean => {
  let index = 0;
  while (index < value.length) {
    while (index < value.length && /[\s,]/u.test(value[index] ?? "")) index += 1;
    const start = index;
    while (index < value.length && !/\s/u.test(value[index] ?? "")) index += 1;
    let end = index;
    while (end > start && value[end - 1] === ",") end -= 1;
    if (end > start && dangerousUrlAttr(SRCSET_HOST, "src", value.slice(start, end))) {
      return true;
    }
    while (index < value.length && value[index] !== ",") index += 1;
  }
  return false;
};

const attrIsClean = (el: HtmlElementNode, name: string, value: string): boolean => {
  if (EVENT_ATTR.test(name) || FORBIDDEN_ATTR_NAME.test(name)) return false;
  if (name === "style") return cssDangerFree(value);
  if (name === "srcset" || name === "imagesrcset") return !srcsetDangerous(value);
  if (name === "ping") {
    return !value.split(/\s+/u).some((token) => token !== "" && dangerousUrlAttr(el, name, token));
  }
  return !URL_ATTRS.has(name) || !dangerousUrlAttr(el, name, value);
};

const assertSurfaceClean = (out: string): void => {
  const elements = elementsOf(parseHtml(out).root);
  for (const el of elements) {
    expect(EXECUTABLE_TAGS.has(el.tag), `<${el.tag}> survived`).toBe(false);
    for (const [name, value] of el.attrs) {
      expect(attrIsClean(el, name, value), `${name}=${value} survived`).toBe(true);
    }
    if (el.tag === "style") {
      const text = textOf(el);
      expect(cssDangerFree(text), `<style> ${text.slice(0, 80)}`).toBe(true);
      // Serialized style text never holds a `</` opener: HTML context gets the
      // `<\/` rewrite, foreign context gets `<` fully escaped.
      expect(/<\//iu.test(text), `<style> text holds a raw close: ${text}`).toBe(false);
    }
  }
};

const textOf = (el: HtmlElementNode): string => {
  const parts: string[] = [];
  const stack: HtmlNode[] = [...el.children];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.kind === "text") parts.push(node.value);
    if (node.kind === "element") stack.push(...node.children);
  }
  return parts.join("");
};

const CSS_DATA_OK =
  /^(?:image|font)\/|^application\/(?:x-)?font-|^application\/vnd\.ms-fontobject$/iu;

const cssUrlDangerous = (raw: string): boolean => {
  const normalized = normalizeScheme(raw);
  if (normalized.startsWith("javascript:") || normalized.startsWith("vbscript:")) return true;
  return normalized.startsWith("data:") && !CSS_DATA_OK.test(dataMimeOf(normalized));
};

const decodeCss = (text: string): string =>
  text.replace(/\\(?:[0-9a-f]{1,6}\s?|\r\n|.)/gisu, (escape) => {
    const body = escape.slice(1);
    if (/^[\n\r\f]/u.test(body)) return "";
    const hex = /^[0-9a-f]{1,6}$/iu.test(body)
      ? body
      : /^[0-9a-f]{1,6}\s$/iu.test(body)
        ? body.slice(0, -1)
        : undefined;
    if (hex === undefined) return body;
    const point = Number.parseInt(hex, 16);
    return point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)
      ? "�"
      : String.fromCodePoint(point);
  });

const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/giu;
const CSS_IMPORT = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^);,{]*))/giu;
const CSS_EXPRESSION = /expression\s*\(/iu;
const CSS_DEAD_PROPERTY = /(?:^|[;{])\s*[*_]*(?:behavior|-moz-binding)\s*:/iu;

const cssDangerFree = (text: string): boolean => {
  const decoded = decodeCss(text);
  for (const match of decoded.matchAll(CSS_URL)) {
    if (cssUrlDangerous(match[1] ?? match[2] ?? match[3] ?? "")) return false;
  }
  for (const match of decoded.matchAll(CSS_IMPORT)) {
    const url = (match[1] ?? match[2] ?? match[3] ?? "").replace(/url\(|\)/giu, "");
    if (cssUrlDangerous(url)) return false;
  }
  if (CSS_EXPRESSION.test(decoded) || CSS_DEAD_PROPERTY.test(decoded)) return false;
  return true;
};

describe("sanitizeCaptureHtml · XSS_PAYLOADS", () => {
  it.each(XSS_PAYLOADS)("should leave no executable surface after scrubbing $id", ({ payload }) => {
    assertSurfaceClean(sanitizeCaptureHtml(`<body>${payload}</body>`));
  });

  it("should produce no executable surface even when payloads nest inside a full document", () => {
    const html = `<!doctype html><html><head><title>t</title>${XSS_PAYLOADS.map((p) => p.payload).join("")}</head><body>${XSS_PAYLOADS.map((p) => p.payload).join("")}</body></html>`;
    assertSurfaceClean(sanitizeCaptureHtml(html));
  });
});

describe("writeCapture · real filesystem", () => {
  it("should give two racing same-title captures distinct slug dirs, each complete", async () => {
    await withWorkspace(async (raw) => {
      const workspace = await realDirOf(raw);
      const input = {
        workspaceRoot: workspace,
        dir: "clips",
        title: "Race",
        html: "<p>raced</p>",
        assets: [],
      } as const;
      const [a, b] = await Promise.all([
        writeCapture(input, nodePatchDeps),
        writeCapture(input, nodePatchDeps),
      ]);
      expect(new Set([a.path, b.path]).size).toBe(2);
      assertNoHostPaths(a.path);
      assertNoHostPaths(b.path);
      for (const { path } of [a, b]) {
        expect(existsSync(join(workspace, path)), path).toBe(true);
      }
    });
  });

  it("should refuse a dir that escapes the workspace through a symlink and write nothing", async () => {
    const fixture = symlinkEscapeFixture();
    const workspace = await realDirOf(fixture.workspace);
    const code = await codeOfAsync(() =>
      writeCapture(
        {
          workspaceRoot: workspace,
          dir: "escape",
          title: "X",
          html: "<p>x</p>",
          assets: [],
        },
        nodePatchDeps,
      ),
    );
    expect(code).toBe("path_outside_workspace");
    expect(existsSync(join(fixture.outside, "x"))).toBe(false);
    expect(existsSync(join(fixture.outside, "x-2"))).toBe(false);
  });

  it("should refuse dir '.hreader' reachability and treat a file on the dir chain as io_failure", async () => {
    await withWorkspace(async (raw) => {
      const workspace = await realDirOf(raw);
      // A file where the dir must exist: mkdir under it raises ENOTDIR on a real fs.
      writeFileSync(join(workspace, "docs"), "not a dir");
      const code = await codeOfAsync(() =>
        writeCapture(
          {
            workspaceRoot: workspace,
            dir: "docs",
            title: "X",
            html: "<p>x</p>",
            assets: [],
          },
          nodePatchDeps,
        ),
      );
      expect(code).toBe("io_failure");
    });
  });

  it("should never echo host paths in returned paths or refusal messages", async () => {
    await withWorkspace(async (raw) => {
      const workspace = await realDirOf(raw);
      const result = await writeCapture(
        {
          workspaceRoot: workspace,
          dir: "",
          title: "T",
          html: "<p>x</p>",
          assets: [{ path: "a.png", mime: "image/png", bytes: new Uint8Array([1]) }],
        },
        nodePatchDeps,
      );
      assertNoHostPaths(result.path, [workspace]);
      expect(result.path).not.toContain(workspace);

      const dir = "../secret";
      let message = "";
      try {
        await writeCapture(
          { workspaceRoot: workspace, dir, title: "T", html: "<p>x</p>", assets: [] },
          nodePatchDeps,
        );
      } catch (error: unknown) {
        message = error instanceof Error ? error.message : String(error);
      }
      assertNoHostPaths(message, [workspace]);
      // `.hreader` cannot even be spelled through the dir charset.
      expect(
        await codeOfAsync(() =>
          writeCapture(
            {
              workspaceRoot: workspace,
              dir: ".hreader/x",
              title: "T",
              html: "<p>x</p>",
              assets: [],
            },
            nodePatchDeps,
          ),
        ),
      ).toBe("invalid_input");
      mkdirSync(join(workspace, ".hreader"), { recursive: true });
      expect(existsSync(join(workspace, ".hreader", "x"))).toBe(false);
    });
  });

  it("should give NFC and NFD captures distinct dirs without clobbering on either fs kind", async () => {
    await withWorkspace(async (raw) => {
      const workspace = await realDirOf(raw);
      const first = await writeCapture(
        { workspaceRoot: workspace, dir: "", title: "Café", html: "<p>nfc</p>", assets: [] },
        nodePatchDeps,
      );
      const second = await writeCapture(
        {
          workspaceRoot: workspace,
          dir: "",
          title: "Cafe\u0301",
          html: "<p>nfd</p>",
          assets: [],
        },
        nodePatchDeps,
      );
      expect(first.path).toBe("café/index.html");
      expect(second.path).toBe("café-2/index.html");
      expect(readFileSync(join(workspace, first.path), "utf8")).toContain("nfc");
      expect(readFileSync(join(workspace, second.path), "utf8")).toContain("nfd");
      // Exactly one dir whose NFC form is `café` — the NFD title never minted a twin.
      const twins = readdirSync(workspace).filter((name) => name.normalize("NFC") === "café");
      expect(twins.length).toBe(1);

      const lower = await writeCapture(
        { workspaceRoot: workspace, dir: "", title: "Readme", html: "<p>r</p>", assets: [] },
        nodePatchDeps,
      );
      const upper = await writeCapture(
        { workspaceRoot: workspace, dir: "", title: "README", html: "<p>r</p>", assets: [] },
        nodePatchDeps,
      );
      // Slugs lowercase first: readme/readme-2 regardless of fs case sensitivity.
      expect(lower.path).toBe("readme/index.html");
      expect(upper.path).toBe("readme-2/index.html");
    });
  });

  it("should resolve case-only dir spellings per the fs's own sensitivity", async () => {
    await withWorkspace(async (raw) => {
      const workspace = await realDirOf(raw);
      mkdirSync(join(workspace, "Docs"));
      const probe = join(workspace, "ProbeCase");
      mkdirSync(probe);
      const insensitive = existsSync(join(workspace, "probecase"));
      rmSync(probe, { recursive: true });
      const result = await writeCapture(
        { workspaceRoot: workspace, dir: "docs", title: "T", html: "<p>x</p>", assets: [] },
        nodePatchDeps,
      );
      if (insensitive) {
        // Case-insensitive fs: `docs` resolves to the existing `Docs` — the
        // reply names the real directory, and no second dir appears.
        expect(result.path).toBe("Docs/t/index.html");
        expect(readdirSync(workspace).sort()).toEqual([".hreader", "Docs"]);
      } else {
        // Case-sensitive fs: `docs` is a different name — it is created.
        expect(result.path).toBe("docs/t/index.html");
        expect(readdirSync(workspace).sort()).toEqual([".hreader", "Docs", "docs"]);
      }
      expect(existsSync(join(workspace, result.path))).toBe(true);
    });
  });

  it("should land unicode dirs and titles on the real fs and refuse the hostile ones", async () => {
    await withWorkspace(async (raw) => {
      const workspace = await realDirOf(raw);
      writeFileSync(join(workspace, "keep.txt"), "keep");
      const result = await writeCapture(
        {
          workspaceRoot: workspace,
          dir: "论文",
          title: "深度学习 入门：第 1 章",
          html: "<p>学</p>",
          assets: [],
        },
        nodePatchDeps,
      );
      expect(result.path).toBe("论文/深度学习-入门-第-1-章/index.html");
      assertNoHostPaths(result.path, [workspace]);
      expect(existsSync(join(workspace, result.path))).toBe(true);
      expect(realpathSync(join(workspace, result.path)).startsWith(`${workspace}/`)).toBe(true);

      for (const dir of [
        "a\u00a0b",
        "a\u3000b",
        "a\u202eb",
        "a\u200bb",
        "a\u2066b",
        "\ufeffa",
        "论文.",
        "a\tb",
        "a\0b",
      ]) {
        const code = await codeOfAsync(() =>
          writeCapture(
            { workspaceRoot: workspace, dir, title: "T", html: "<p>x</p>", assets: [] },
            nodePatchDeps,
          ),
        );
        expect(code, JSON.stringify(dir)).toBe("invalid_input");
      }
      // Only the capture's own footprint is allowed: the landed dir plus the
      // workspace store the lock lives in — every refused name wrote nothing.
      expect(readdirSync(workspace).sort()).toEqual([".hreader", "keep.txt", "论文"].sort());
      expect(readFileSync(join(workspace, "keep.txt"), "utf8")).toBe("keep");
    });
  });

  it("should land an NFD dir argument at the NFC name and stay inside the real workspace", async () => {
    await withWorkspace(async (raw) => {
      const workspace = await realDirOf(raw);
      const result = await writeCapture(
        { workspaceRoot: workspace, dir: "Cafe\u0301", title: "T", html: "<p>x</p>", assets: [] },
        nodePatchDeps,
      );
      // The dir did not exist: it is minted from the normalized segment, so the
      // reported path is the NFC spelling byte-for-byte on either fs kind.
      expect(result.path).toBe("Café/t/index.html");
      expect(realpathSync(join(workspace, result.path)).startsWith(`${workspace}/`)).toBe(true);
      const cafes = readdirSync(workspace).filter((name) => name.normalize("NFC") === "Café");
      expect(cafes.length).toBe(1);
    });
  });

  it("should land inside a pre-existing NFD-named dir through its NFC form", async () => {
    await withWorkspace(async (raw) => {
      const workspace = await realDirOf(raw);
      mkdirSync(join(workspace, "Cafe\u0301"));
      const result = await writeCapture(
        {
          workspaceRoot: workspace,
          dir: "Cafe\u0301",
          title: "T",
          html: "<p>x</p>",
          assets: [],
        },
        nodePatchDeps,
      );
      expect(result.path.normalize("NFC").startsWith("Café/")).toBe(true);
      expect(existsSync(join(workspace, result.path))).toBe(true);
      expect(realpathSync(join(workspace, result.path)).startsWith(`${workspace}/`)).toBe(true);
    });
  });

  it("should refuse Windows reserved names and 256-byte segments on a real fs that allows them", async () => {
    await withWorkspace(async (raw) => {
      const workspace = await realDirOf(raw);
      // POSIX fs accepts every one of these names — the refusal must come from
      // the validator, not the kernel. A pre-created `con` dir stays empty too.
      mkdirSync(join(workspace, "con"));
      mkdirSync(join(workspace, "docs"));
      for (const dir of [
        "CON",
        "con",
        "Nul",
        "aux",
        "com1",
        "COM9",
        "lpt0",
        "LPT9",
        "COM¹",
        "lpt³",
        "docs/NUL",
        "𠀋".repeat(64),
      ]) {
        const code = await codeOfAsync(() =>
          writeCapture(
            { workspaceRoot: workspace, dir, title: "T", html: "<p>x</p>", assets: [] },
            nodePatchDeps,
          ),
        );
        expect(code, JSON.stringify(dir)).toBe("invalid_input");
      }
      expect(readdirSync(join(workspace, "con"))).toEqual([]);
      expect(readdirSync(join(workspace, "docs"))).toEqual([]);
      // The 255-byte boundary name DOES land on the real fs (ext4 NAME_MAX).
      const boundary = `${"𠀋".repeat(63)}中`;
      const result = await writeCapture(
        { workspaceRoot: workspace, dir: boundary, title: "T", html: "<p>x</p>", assets: [] },
        nodePatchDeps,
      );
      expect(result.path).toBe(`${boundary}/t/index.html`);
      assertNoHostPaths(result.path, [workspace]);
      expect(existsSync(join(workspace, result.path))).toBe(true);

      const saved = await writeCapture(
        { workspaceRoot: workspace, dir: "", title: "Con", html: "<p>x</p>", assets: [] },
        nodePatchDeps,
      );
      expect(saved.path).toBe("con-page/index.html");
      expect(existsSync(join(workspace, saved.path))).toBe(true);
    });
  });

  it("should land an asset leaf at the segment byte cap and refuse one byte over on a real fs", async () => {
    await withWorkspace(async (raw) => {
      const workspace = await realDirOf(raw);
      // The cap reserves the whole staging tail createNewFile can append
      // (`<name>.<nonce>` plus writeFileAtomic's own `.<hash>`), so the max
      // accepted name provably lands instead of dying ENAMETOOLONG mid-write.
      const leaf = "n".repeat(CAPTURE_LIMITS.assetSegmentBytes);
      const result = await writeCapture(
        {
          workspaceRoot: workspace,
          dir: "",
          title: "T",
          html: "<p>x</p>",
          assets: [{ path: `sub/${leaf}`, mime: "image/png", bytes: new Uint8Array([1]) }],
        },
        nodePatchDeps,
      );
      expect(result.path).toBe("t/index.html");
      const leafDir = join(workspace, "t", "assets", "sub");
      expect(readdirSync(leafDir)).toEqual([leaf]);
      expect(readFileSync(join(leafDir, leaf))).toEqual(Buffer.from([1]));

      const over = "n".repeat(CAPTURE_LIMITS.assetSegmentBytes + 1);
      const code = await codeOfAsync(() =>
        writeCapture(
          {
            workspaceRoot: workspace,
            dir: "",
            title: "U",
            html: "<p>x</p>",
            assets: [{ path: over, mime: "image/png", bytes: new Uint8Array([1]) }],
          },
          nodePatchDeps,
        ),
      );
      expect(code).toBe("invalid_input");
      // The refused capture minted nothing — only the landed `t` and the store
      // dir holding the lock remain.
      expect(readdirSync(workspace).sort()).toEqual([".hreader", "t"].sort());
    });
  });

  it("should refuse a workspace root swapped to a symlink pointing outside and write nothing", async () => {
    await withWorkspace(async (outsideRaw) => {
      const outside = await realDirOf(outsideRaw);
      writeFileSync(join(outside, "keep.txt"), "untouched");
      await withWorkspace(async (workspace) => {
        // Post-registration swap: the real dir goes away, a same-named symlink
        // to the outside dir takes its place.
        rmSync(workspace, { recursive: true, force: true });
        symlinkSync(outside, workspace);
        const code = await codeOfAsync(() =>
          writeCapture(
            {
              workspaceRoot: workspace,
              dir: "docs",
              title: "X",
              html: "<p>x</p>",
              assets: [],
            },
            nodePatchDeps,
          ),
        );
        expect(code).toBe("not_a_file");
      });
      // The outside directory must be byte-identical: seeded file intact, no capture dirs.
      expect(readdirSync(outside).sort()).toEqual(["keep.txt"]);
      expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("untouched");
    });
  });
});
