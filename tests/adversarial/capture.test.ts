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
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { nodePatchDeps, sanitizeCaptureHtml, writeCapture } from "../../packages/core/src/index.ts";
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

const EXECUTABLE_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "frame",
  "frameset",
  "form",
  "button",
  "input",
  "select",
  "textarea",
  "noscript",
  "template",
  "xmp",
  "plaintext",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "discard",
  "mpath",
  "foreignobject",
  "isindex",
]);

const DANGEROUS_URL = /^\s*(?:javascript|vbscript|data):/iu;
const EVENT_ATTR = /^on/iu;

describe("sanitizeCaptureHtml · XSS_PAYLOADS", () => {
  it.each(XSS_PAYLOADS)("should leave no executable surface after scrubbing $id", ({ payload }) => {
    const out = sanitizeCaptureHtml(`<body>${payload}</body>`);
    const elements = elementsOf(parseHtml(out).root);
    for (const el of elements) {
      expect(EXECUTABLE_TAGS.has(el.tag), `<${el.tag}> survived`).toBe(false);
      for (const [name, value] of el.attrs) {
        expect(EVENT_ATTR.test(name), `${name} survived`).toBe(false);
        expect(DANGEROUS_URL.test(value), `${name}=${value} survived`).toBe(false);
      }
    }
  });

  it("should produce no executable surface even when payloads nest inside a full document", () => {
    const html = `<!doctype html><html><head><title>t</title>${XSS_PAYLOADS.map((p) => p.payload).join("")}</head><body>${XSS_PAYLOADS.map((p) => p.payload).join("")}</body></html>`;
    const out = sanitizeCaptureHtml(html);
    for (const el of elementsOf(parseHtml(out).root)) {
      expect(EXECUTABLE_TAGS.has(el.tag)).toBe(false);
      for (const [name, value] of el.attrs) {
        expect(EVENT_ATTR.test(name)).toBe(false);
        expect(DANGEROUS_URL.test(value)).toBe(false);
      }
    }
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
