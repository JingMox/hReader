// This layer: writeCapture — the happy landing, slug claims, hostile `dir`/`assets` refusals,
// limits, mid-write failure rollback, and the doc-meta write. Everything runs on the fake fs;
// the two concurrency cases also stay there (the lock's stale-steal needs a dead pid, so the
// same-process race exercises the real wait-retry path, never the steal path).

import { join } from "node:path";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  CAPTURE_LIMITS,
  type CaptureAsset,
  type WriteCaptureInput,
} from "../../src/capture/contracts";
import { isCaptureDirSegment } from "../../src/capture/dir-segment";
import { HrError } from "../../src/hr-error";
import { encodeUtf8 } from "../../src/io/bytes";
import { writeCapture } from "../../src/capture/write";
import { isInside } from "../../src/io/paths";
import { parseHtml } from "../../src/html/parse";
import type { HtmlElementNode, HtmlNode } from "../../src/html/constants";
import { HOSTILE_FILENAMES, HOSTILE_PATHS } from "../../../../tests/adversarial/paths.ts";
import { codeOfAsync, systemError } from "../io/harness";
import {
  assetOf,
  bytesOf,
  leftoversOf,
  metaDocsOf,
  pathsOf,
  rigOf,
  treeSnapshotOf,
  WS,
  type CaptureRig,
} from "./harness";

const run = (rig: CaptureRig, over: Partial<WriteCaptureInput> = {}) =>
  writeCapture(
    {
      workspaceRoot: WS,
      dir: "docs",
      title: "My Page",
      html: "<!doctype html><p>hi</p>",
      assets: [],
      ...over,
    },
    rig.deps,
  );

const elementsOf = (root: HtmlNode): readonly HtmlElementNode[] => {
  const out: HtmlElementNode[] = [];
  const stack: HtmlNode[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.kind === "element") out.push(node);
    if (node.kind === "element" || node.kind === "document") stack.push(...node.children);
  }
  return out;
};

describe("writeCapture · happy path", () => {
  it("should land assets first, index.html last, and write doc meta", async () => {
    const rig = rigOf();
    const result = await run(rig, {
      title: "My Page!",
      sourceUrl: "https://example.com/article?x=1",
      html: '<p onclick="x">hi<script>boot()</script></p>',
      assets: [
        assetOf("a.css"),
        assetOf("img/logo.png", "\x89PNG"),
        assetOf("sub/deep/font.woff2"),
      ],
    });

    expect(result.path).toBe("docs/my-page/index.html");
    const index = `${WS}/docs/my-page/index.html`;
    for (const path of [
      index,
      `${WS}/docs/my-page/assets/a.css`,
      `${WS}/docs/my-page/assets/img/logo.png`,
      `${WS}/docs/my-page/assets/sub/deep/font.woff2`,
    ]) {
      expect(rig.fake.state.files.has(path), path).toBe(true);
    }
    // index.html's exclusive create is the publish step: every write it lands
    // (tmp + link + unlink) must come after every assets/ write in the fs log.
    const log = rig.fake.state.log;
    const lastAssetWrite = Math.max(
      ...log.flatMap((entry, i) => (entry.includes("/assets/") ? [i] : [])),
    );
    const firstIndexWrite = log.findIndex((entry) => entry.includes("index.html"));
    expect(firstIndexWrite).toBeGreaterThan(lastAssetWrite);

    const stored = rig.fake.textAt(index);
    expect(stored).not.toContain("<script");
    expect(stored).not.toContain("onclick");
    const tags = elementsOf(parseHtml(stored).root).map((el) => el.tag);
    expect(tags).not.toContain("script");

    const docs = metaDocsOf(rig.fake)?.get("docs/my-page/index.html");
    expect(docs?.["sourceUrl"]).toBe("https://example.com/article?x=1");
    expect(docs?.["createdBy"]).toBe("clipper");
    expect(typeof docs?.["savedAt"]).toBe("string");
  });

  it("should land at the workspace root for '' and '.' dirs", async () => {
    const rig = rigOf();
    for (const dir of ["", "."]) {
      const result = await run(rig, { dir, title: "Root" });
      expect(result.path.startsWith("root-") || result.path === "root/index.html").toBe(true);
      expect(result.path).not.toContain("/root/");
    }
  });

  it("should create the missing dir chain and keep weird-but-legal asset names", async () => {
    const rig = rigOf();
    const result = await run(rig, {
      dir: "a b/c-d_e",
      title: "T",
      assets: [assetOf("sub dir/weird name!.png")],
    });
    expect(result.path).toBe("a b/c-d_e/t/index.html");
    expect(rig.fake.state.files.has(`${WS}/a b/c-d_e/t/assets/sub dir/weird name!.png`)).toBe(true);
  });

  it("should dedupe slugs across sequential captures without overwriting", async () => {
    const rig = rigOf();
    const first = await run(rig, { title: "Same" });
    const second = await run(rig, { title: "Same" });
    const third = await run(rig, { title: "Same" });
    expect(first.path).toBe("docs/same/index.html");
    expect(second.path).toBe("docs/same-2/index.html");
    expect(third.path).toBe("docs/same-3/index.html");
    expect(rig.fake.state.files.has(`${WS}/docs/same/index.html`)).toBe(true);
    expect(rig.fake.state.files.has(`${WS}/docs/same-2/index.html`)).toBe(true);
    expect(rig.fake.state.files.has(`${WS}/docs/same-3/index.html`)).toBe(true);
  });

  it("should land a reserved-name title as <name>-page and dedupe its repeats", async () => {
    const rig = rigOf();
    const first = await run(rig, { title: "Con" });
    const second = await run(rig, { title: "Con" });
    const third = await run(rig, { title: "CON" });
    expect(first.path).toBe("docs/con-page/index.html");
    expect(second.path).toBe("docs/con-page-2/index.html");
    expect(third.path).toBe("docs/con-page-3/index.html");
    expect(rig.fake.state.files.has(`${WS}/docs/con-page/index.html`)).toBe(true);
    expect(rig.fake.state.files.has(`${WS}/docs/con-page-2/index.html`)).toBe(true);
    expect(rig.fake.state.files.has(`${WS}/docs/con-page-3/index.html`)).toBe(true);
  });

  it("should skip doc meta when sourceUrl is absent or not a clean http(s) URL", async () => {
    const rig = rigOf();
    await run(rig, { title: "No Url", dir: "a" });
    expect(metaDocsOf(rig.fake)).toBeUndefined();
    for (const sourceUrl of ["javascript:alert(1)", "ftp://x/y", "http://u:pw@x/y"]) {
      await run(rig, { title: "Bad Url", dir: "b", sourceUrl });
    }
    expect(metaDocsOf(rig.fake)).toBeUndefined();
    expect(rig.fake.state.files.has(`${WS}/b/bad-url/index.html`)).toBe(true);
  });
});

describe("writeCapture · unicode dirs", () => {
  const accepted = [
    "论文",
    "论文/2026",
    "Café",
    "Ελληνικά",
    "日本語 メモ",
    "한국어",
    "a-b_c 1",
    "a/b/c/d/e/f/g/h",
    "中".repeat(CAPTURE_LIMITS.dirSegmentCodePoints),
    `${"n".repeat(59)}/${"m".repeat(60)}/${"o".repeat(60)}/${"p".repeat(58)}`,
    // Reserved-name lookalikes are plain names: the refusal is exact-match only.
    "CONSOLE",
    "con 1",
    "nul-x",
    "COM10",
    "lpt",
    "com",
    // 63x4 + 3 = 255 bytes, 64 code points: exactly at the byte cap.
    `${"𠀋".repeat(CAPTURE_LIMITS.dirSegmentCodePoints - 1)}中`,
  ] as const;

  it.each(accepted)("should land a capture under dir %j", async (dir) => {
    const rig = rigOf();
    const result = await run(rig, { dir });
    expect(result.path).toBe(`${dir}/my-page/index.html`);
    expect(rig.fake.state.files.has(join(WS, dir, "my-page", "index.html"))).toBe(true);
  });

  it("should normalize an NFD dir argument and land at the NFC name", async () => {
    const rig = rigOf();
    const result = await run(rig, { dir: "Cafe\u0301" });
    expect(result.path).toBe("Café/my-page/index.html");
    expect(rig.fake.state.dirs.has(`${WS}/Café`)).toBe(true);
  });

  it("should give NFC and NFD titles distinct slug dirs without clobbering", async () => {
    const rig = rigOf();
    const nfc = await run(rig, { title: "Café" });
    const nfd = await run(rig, { title: "Cafe\u0301" });
    expect(nfc.path).toBe("docs/café/index.html");
    expect(nfd.path).toBe("docs/café-2/index.html");
    expect(rig.fake.textAt(`${WS}/docs/café/index.html`)).toContain("<p>hi</p>");
    expect(rig.fake.state.files.has(`${WS}/docs/café-2/index.html`)).toBe(true);
  });

  it("should accept hostile-looking object keys as plain dir names and titles", async () => {
    const rig = rigOf();
    const expected = new Map([
      ["__proto__", "proto"],
      ["constructor", "constructor"],
      ["prototype", "prototype"],
      ["hasOwnProperty", "hasownproperty"],
    ]);
    for (const [name, slug] of expected) {
      const result = await run(rig, {
        dir: name,
        title: name,
        sourceUrl: "https://example.com/x",
      });
      expect(result.path).toBe(`${name}/${slug}/index.html`);
      expect(rig.fake.state.files.has(`${WS}/${name}/${slug}/index.html`)).toBe(true);
    }
    const docs = metaDocsOf(rig.fake);
    expect(docs?.get("__proto__/proto/index.html")?.["sourceUrl"]).toBe("https://example.com/x");
    expect(docs?.get("constructor/constructor/index.html")?.["sourceUrl"]).toBe(
      "https://example.com/x",
    );
  });

  it("should land strictly inside the workspace real path for any accepted dir", async () => {
    const letterPool = ["a", "中", "é", "_", "-", "0", " ", "́"];
    const segmentArb = fc
      .array(fc.constantFrom(...letterPool), { minLength: 1, maxLength: 8 })
      .map((chars) => chars.join("").normalize("NFC"))
      .filter((segment) => isCaptureDirSegment(segment));
    const dirArb = fc
      .array(segmentArb, { minLength: 0, maxLength: 3 })
      .map((segments) => segments.join("/"));
    const viaArb = fc.constantFrom("direct", "alias", "escape");
    await fc.assert(
      fc.asyncProperty(fc.record({ dir: dirArb, via: viaArb }), async ({ dir, via }) => {
        const rig = rigOf();
        rig.fake.state.dirs.add("/outside");
        rig.fake.state.dirs.add(`${WS}/real`);
        rig.fake.state.links.set(`${WS}/alias`, `${WS}/real`);
        rig.fake.state.links.set(`${WS}/escape`, "/outside");
        const arg = (via === "direct" ? [dir] : [via, dir]).filter((part) => part !== "").join("/");
        if (via === "escape") {
          const before = treeSnapshotOf(rig.fake);
          expect(await codeOfAsync(() => run(rig, { dir: arg }))).toBe("path_outside_workspace");
          expect(treeSnapshotOf(rig.fake)).toEqual(before);
          return;
        }
        const result = await run(rig, { dir: arg });
        const landed = await rig.fake.port.realpath(join(WS, result.path));
        expect(isInside(WS, landed), `dir ${JSON.stringify(arg)} -> ${result.path}`).toBe(true);
      }),
      { numRuns: 60 },
    );
  });
});

describe("writeCapture · hostile dir", () => {
  const cases = [
    ...HOSTILE_PATHS,
    ...HOSTILE_FILENAMES,
    { id: "extra-dotdot", path: "a/../../x", why: "mid-path traversal" },
    { id: "extra-dotdot-mid", path: "a/../b", why: "one-level traversal inside the path" },
    { id: "extra-hreader-bare", path: ".hreader", why: "the store dir itself" },
    { id: "extra-dot-in-name", path: "a.b", why: "a dot inside a segment" },
    { id: "extra-trailing-slash", path: "a/", why: "trailing separator leaves an empty segment" },
    {
      id: "extra-long-total-241",
      path: `${"n".repeat(59)}/${"m".repeat(60)}/${"o".repeat(60)}/${"p".repeat(59)}`,
      why: "total one code point over the 240 cap, every segment legal",
    },
    { id: "extra-abs", path: "/abs", why: "leading separator" },
    { id: "extra-nul", path: "x\0y", why: "NUL byte" },
    { id: "extra-backslash", path: "a\\b", why: "backslash separator" },
    { id: "extra-double-slash", path: "a//b", why: "empty segment" },
    { id: "extra-trailing-dot", path: "d..d", why: "dots inside a segment" },
    { id: "extra-segments", path: "a/b/c/d/e/f/g/h/i", why: "deeper than the 8-segment cap" },
    { id: "extra-long-seg", path: "n".repeat(65), why: "segment over the 64-code-point cap" },
    {
      id: "extra-reserved-con-lower",
      path: "con",
      why: "lowercase spelling of the reserved console device",
    },
    { id: "extra-reserved-aux", path: "aux", why: "Windows AUX device" },
    { id: "extra-reserved-com0", path: "COM0", why: "first COM alias, uppercase" },
    { id: "extra-reserved-com9", path: "COM9", why: "last COM alias, uppercase" },
    { id: "extra-reserved-lpt0", path: "lpt0", why: "first LPT alias, lowercase" },
    {
      id: "extra-long-total",
      path: `${"n".repeat(60)}/${"m".repeat(60)}/${"o".repeat(60)}/${"p".repeat(65)}`,
      why: "total over the 240-code-point cap",
    },
  ] as const;

  it.each(cases)("should refuse dir %s and leave the tree byte-identical", async ({ path }) => {
    const rig = rigOf();
    const before = treeSnapshotOf(rig.fake);
    expect(await codeOfAsync(() => run(rig, { dir: path }))).toBe("invalid_input");
    expect(treeSnapshotOf(rig.fake)).toEqual(before);
  });

  it("should refuse a symlinked dir pointing outside the workspace", async () => {
    const rig = rigOf();
    rig.fake.state.dirs.add("/outside");
    rig.fake.state.links.set(`${WS}/escape`, "/outside");
    const before = pathsOf(rig.fake);
    expect(await codeOfAsync(() => run(rig, { dir: "escape" }))).toBe("path_outside_workspace");
    expect(leftoversOf(rig.fake, before)).toEqual([]);
  });

  it("should refuse a symlinked dir resolving into .hreader", async () => {
    const rig = rigOf();
    rig.fake.state.dirs.add(`${WS}/.hreader`);
    rig.fake.state.dirs.add(`${WS}/.hreader/meta`);
    rig.fake.state.links.set(`${WS}/sneak`, `${WS}/.hreader`);
    rig.fake.state.links.set(`${WS}/sneak2`, `${WS}/.hreader/meta`);
    for (const dir of ["sneak", "sneak2"]) {
      const before = pathsOf(rig.fake);
      expect(await codeOfAsync(() => run(rig, { dir }))).toBe("path_outside_workspace");
      expect(leftoversOf(rig.fake, before)).toEqual([]);
    }
  });
});

describe("writeCapture · hostile asset paths", () => {
  const badPaths = [
    "../x",
    "/x",
    "assets/../../x",
    "a\0b",
    "a\\b",
    "a//b",
    "./x",
    "a/./x",
    "a/../x",
    "x".repeat(CAPTURE_LIMITS.assetPathBytes + 1),
  ] as const;

  it.each(badPaths)("should refuse asset path %j and write nothing", async (path) => {
    const rig = rigOf();
    const before = pathsOf(rig.fake);
    expect(
      await codeOfAsync(() => run(rig, { assets: [assetOf("ok.png"), { ...assetOf(path) }] })),
    ).toBe("invalid_input");
    expect(leftoversOf(rig.fake, before)).toEqual([]);
  });

  // Asset names are far more permissive than dir segments — spaces, dots,
  // unicode controls all land verbatim under `assets/`. What they may not do
  // is collide or break on a Windows checkout: no device-name stems (the part
  // before the first `.`, with trailing spaces and dots trimmed, matched
  // case-insensitively on every platform), no Windows-illegal characters
  // (`<>:"|?*`, C0 controls, DEL — a `:` names an alternate data stream) and
  // no trailing `.`/` `, which Windows strips so two spellings name one file.
  const accepted = [
    "icon.png",
    "console.js",
    "com10.png",
    "nullish.css",
    "conx",
    "x.con",
    "a name.png",
    "sub/icon.png",
    // Only trailing spaces are stripped — an internal one stays legal.
    "a b.png",
    "a-b_c(1).png",
    "图.png",
    "é.png",
    // CONIN/CONOUT without the $ are plain names, not device aliases.
    "conin.png",
    "conout.js",
  ] as const;

  it.each(accepted)("should land asset path %j inside assets/", async (path) => {
    const rig = rigOf();
    const result = await run(rig, { assets: [assetOf(path)] });
    expect(result.path).toBe("docs/my-page/index.html");
    expect(rig.fake.state.files.has(join(WS, "docs/my-page/assets", path))).toBe(true);
  });

  // The shared corpus runs through the same check: entries a POSIX asset name
  // may legitimately keep stay whitelisted (they land strictly inside
  // `assets/`); everything else must come back `invalid_input` with zero
  // writes — new corpus entries refuse by default until whitelisted here.
  const containedCorpusPaths = new Set([
    "pct-dotdot",
    "pct-dotdot-slash",
    "pct-slash",
    "mixed-encoding",
    "leading-space",
    "dotfile",
    "hreader-meta",
    "nbsp-in-name",
    "ideographic-space",
    "zwj-in-name",
    "zwsp-in-name",
    "rlo-in-name",
    "lri-in-name",
    "bom-prefix",
    "double-space",
    "cjk-leading-space",
  ]);

  it.each(HOSTILE_PATHS)(
    "should refuse corpus asset path $id or land it inside assets/",
    async ({ id, path }) => {
      const rig = rigOf();
      const before = pathsOf(rig.fake);
      if (containedCorpusPaths.has(id)) {
        const result = await run(rig, { assets: [assetOf(path)] });
        expect(result.path).toBe("docs/my-page/index.html");
        expect(rig.fake.state.files.has(join(WS, "docs/my-page/assets", path))).toBe(true);
      } else {
        expect(await codeOfAsync(() => run(rig, { assets: [assetOf(path)] }))).toBe(
          "invalid_input",
        );
        expect(leftoversOf(rig.fake, before)).toEqual([]);
      }
    },
  );

  // The property's independent judge: the SAME Windows spec the writer
  // implements, written from scratch — reserved stems (trimmed of trailing
  // spaces and dots before the first `.`), the seven illegal characters, the
  // C0 controls and DEL, and a trailing `.`/` ` — ANDed with the POSIX gates
  // the writer already had (no NUL/backslash/leading `/`, no empty/`.`/`..`
  // segment, the path byte cap, the per-segment byte cap under NAME_MAX).
  const JUDGE_RESERVED = new Set([
    "con",
    "prn",
    "aux",
    "nul",
    "conin$",
    "conout$",
    "com0",
    "com1",
    "com2",
    "com3",
    "com4",
    "com5",
    "com6",
    "com7",
    "com8",
    "com9",
    "lpt0",
    "lpt1",
    "lpt2",
    "lpt3",
    "lpt4",
    "lpt5",
    "lpt6",
    "lpt7",
    "lpt8",
    "lpt9",
    "com¹",
    "com²",
    "com³",
    "lpt¹",
    "lpt²",
    "lpt³",
  ]);
  /* eslint-disable-next-line no-control-regex -- the judge deliberately matches C0/DEL. */
  const JUDGE_ILLEGAL = /[<>:"|?*\u0000-\u001f\u007f]/u;
  const judgeAssetOk = (path: string): boolean => {
    if (path.includes("\0") || path.includes("\\") || path.startsWith("/")) return false;
    if (encodeUtf8(path).length > CAPTURE_LIMITS.assetPathBytes) return false;
    for (const segment of path.split("/")) {
      if (segment === "" || segment === "." || segment === "..") return false;
      if (encodeUtf8(segment).length > CAPTURE_LIMITS.assetSegmentBytes) return false;
      if (JUDGE_ILLEGAL.test(segment)) return false;
      const stemEnd = segment.indexOf(".");
      const stem = (stemEnd === -1 ? segment : segment.slice(0, stemEnd)).replace(/[. ]+$/u, "");
      if (JUDGE_RESERVED.has(stem.toLowerCase())) return false;
      if (segment.endsWith(".") || segment.endsWith(" ")) return false;
    }
    return true;
  };

  it("should accept a random asset path iff the independent Windows judge accepts it", async () => {
    const piece = fc.constantFrom(
      "a",
      "b",
      "con",
      "CON",
      "nul",
      "aux",
      "prn",
      "com1",
      "lpt9",
      "com¹",
      "conin$",
      "CONOUT$",
      "conin",
      "conout",
      ".",
      "..",
      " ",
      "  ",
      ".png",
      ".css",
      ". ",
      " .",
      "txt",
      "图",
      "é",
      "_",
      "-",
      "(",
      ")",
      "%",
      "name",
      ":",
      "<",
      ">",
      '"',
      "|",
      "?",
      "*",
      "\t",
      "\x1f",
      "\x7f",
      "\n",
      "\\",
      "\0",
      "/",
      "console",
      "com10",
    );
    const pathArb = fc
      .array(piece, { minLength: 1, maxLength: 6 })
      .map((pieces) => pieces.join(""));
    await fc.assert(
      fc.asyncProperty(pathArb, async (path) => {
        const rig = rigOf();
        const verdict = await codeOfAsync(() => run(rig, { assets: [assetOf(path)] }));
        expect(verdict === "no_throw", JSON.stringify(path)).toBe(judgeAssetOk(path));
        if (judgeAssetOk(path)) {
          expect(rig.fake.state.files.has(join(WS, "docs/my-page/assets", path))).toBe(true);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("should refuse a duplicated asset path before any write", async () => {
    const rig = rigOf();
    const before = pathsOf(rig.fake);
    expect(
      await codeOfAsync(() => run(rig, { assets: [assetOf("a.png"), assetOf("a.png")] })),
    ).toBe("invalid_input");
    expect(leftoversOf(rig.fake, before)).toEqual([]);
  });

  it("should accept an asset path at exactly the 512-byte cap", async () => {
    const rig = rigOf();
    // Short segments only: the total-path cap is the one under test — a single
    // 510-byte segment would trip the per-segment cap instead.
    const path = `${"a/".repeat(CAPTURE_LIMITS.assetPathBytes / 2 - 1)}fg`;
    expect(encodeUtf8(path).length).toBe(CAPTURE_LIMITS.assetPathBytes);
    const result = await run(rig, { assets: [assetOf(path)] });
    expect(rig.fake.state.files.has(join(WS, "docs/my-page/assets", path))).toBe(true);
    expect(result.path).toBe("docs/my-page/index.html");
  });
});

describe("writeCapture · asset segment byte cap", () => {
  const cap = CAPTURE_LIMITS.assetSegmentBytes;

  it("should land a leaf segment at exactly the byte cap", async () => {
    const rig = rigOf();
    const leaf = "n".repeat(cap);
    const result = await run(rig, { assets: [assetOf(`sub/${leaf}`)] });
    expect(result.path).toBe("docs/my-page/index.html");
    expect(rig.fake.state.files.has(`${WS}/docs/my-page/assets/sub/${leaf}`)).toBe(true);
  });

  it("should refuse a leaf segment one byte over the cap and write nothing", async () => {
    const rig = rigOf();
    const before = pathsOf(rig.fake);
    const leaf = "n".repeat(cap + 1);
    expect(await codeOfAsync(() => run(rig, { assets: [assetOf(leaf)] }))).toBe("invalid_input");
    expect(leftoversOf(rig.fake, before)).toEqual([]);
  });

  it("should refuse an over-cap segment used as a directory component", async () => {
    const rig = rigOf();
    const before = pathsOf(rig.fake);
    const dir = "d".repeat(cap + 1);
    expect(await codeOfAsync(() => run(rig, { assets: [assetOf(`${dir}/f.png`)] }))).toBe(
      "invalid_input",
    );
    expect(leftoversOf(rig.fake, before)).toEqual([]);
  });

  it("should judge a multi-byte segment by UTF-8 bytes, not code points", async () => {
    const rig = rigOf();
    // The CJK char costs 3 UTF-8 bytes: cap-3 ASCII + it lands at the cap
    // exactly while cap-2 + it — still under the cap in code points — crosses
    // the cap in bytes.
    const fitting = `${"n".repeat(cap - 3)}中`;
    await run(rig, { assets: [assetOf(`a/${fitting}`)] });
    expect(rig.fake.state.files.has(`${WS}/docs/my-page/assets/a/${fitting}`)).toBe(true);
    const over = `${"n".repeat(cap - 2)}中`;
    const before = pathsOf(rig.fake);
    expect(await codeOfAsync(() => run(rig, { assets: [assetOf(`b/${over}`)] }))).toBe(
      "invalid_input",
    );
    expect(leftoversOf(rig.fake, before)).toEqual([]);
  });

  it("should refuse an astral segment whose UTF-8 form straddles the cap", async () => {
    const rig = rigOf();
    // The astral char costs 4 UTF-8 bytes: cap-3 ASCII + it = cap+1 on disk.
    const over = `${"n".repeat(cap - 3)}𠀋`;
    const before = pathsOf(rig.fake);
    expect(await codeOfAsync(() => run(rig, { assets: [assetOf(over)] }))).toBe("invalid_input");
    expect(leftoversOf(rig.fake, before)).toEqual([]);
    const fitting = `${"n".repeat(cap - 4)}𠀋`;
    await run(rig, { assets: [assetOf(fitting)] });
    expect(rig.fake.state.files.has(`${WS}/docs/my-page/assets/${fitting}`)).toBe(true);
  });

  it("should keep the refusal message identical for an over-cap segment", async () => {
    const rig = rigOf();
    const over = "n".repeat(cap + 1);
    let error: unknown;
    try {
      await run(rig, { assets: [assetOf(over)] });
    } catch (caught: unknown) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("资源路径不合法");
    expect(message).toContain(String(CAPTURE_LIMITS.assetPathBytes));
  });

  it("should make the fake fs refuse minting over-NAME_MAX names like the real kernel", async () => {
    const rig = rigOf();
    const long = "x".repeat(300);
    rig.fake.state.dirs.add(`${WS}/ok.d`);
    rig.fake.state.files.set(`${WS}/ok`, bytesOf("x"));
    const link = rig.fake.port.link;
    if (link === undefined) throw new Error("the fake fs always provides link");
    for (const call of [
      () => rig.fake.port.mkdir(`${WS}/${long}`),
      () => rig.fake.port.mkdir(`${WS}/ok.d/${long}`),
      () => rig.fake.port.writeFile(`${WS}/${long}`, bytesOf("x")),
      () => rig.fake.port.writeFileAtomic(`${WS}/${long}`, bytesOf("x")),
      () => rig.fake.port.open(`${WS}/${long}`),
      () => link(`${WS}/ok`, `${WS}/${long}`),
      () => rig.fake.port.rename(`${WS}/ok`, `${WS}/${long}`),
    ]) {
      expect(await codeOfAsync(call)).toBe("ENAMETOOLONG");
    }
    // A middle component over the cap refuses too — the kernel checks each.
    expect(await codeOfAsync(() => rig.fake.port.mkdir(`${WS}/${long}/x`))).toBe("ENAMETOOLONG");
    // Boundary: a 255-byte component is exactly NAME_MAX and lands.
    const edge = "e".repeat(255);
    await rig.fake.port.writeFile(`${WS}/${edge}`, bytesOf("x"));
    expect(rig.fake.state.files.has(`${WS}/${edge}`)).toBe(true);
  });

  it("should let lookup and removal ops serve over-long names the model already holds", async () => {
    const rig = rigOf();
    // A foreign fs can store a name this kernel could never mint (NTFS's 255
    // UTF-16 units can exceed 255 UTF-8 bytes): seeded state stands in for it,
    // and tools listing the workspace must still see such entries.
    const long = "x".repeat(300);
    rig.fake.state.dirs.add(`${WS}/${long}`);
    rig.fake.state.dirs.add(`${WS}/${long}/in`);
    rig.fake.state.files.set(`${WS}/${long}/f`, bytesOf("x"));
    const stat = await rig.fake.port.lstat(`${WS}/${long}`);
    expect(stat.isFile()).toBe(false);
    expect(stat.isSymbolicLink()).toBe(false);
    expect([...(await rig.fake.port.readdir(`${WS}/${long}`))].sort()).toEqual(["f", "in"]);
    expect(await rig.fake.port.realpath(`${WS}/${long}`)).toBe(`${WS}/${long}`);
    expect(new TextDecoder().decode(await rig.fake.port.readFile(`${WS}/${long}/f`))).toBe("x");
    await rig.fake.port.unlink(`${WS}/${long}/f`);
    await rig.fake.port.rmdir(`${WS}/${long}/in`);
    await rig.fake.port.rmdir(`${WS}/${long}`);
    expect(rig.fake.state.dirs.has(`${WS}/${long}`)).toBe(false);
  });
});

describe("writeCapture · refusal boundary metadata", () => {
  const refusalOf = async (call: () => Promise<unknown>): Promise<HrError> => {
    try {
      await call();
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(HrError);
      return error as HrError;
    }
    throw new Error("expected writeCapture to refuse");
  };

  it("should attach the refused asset path to every invalid_input refusal", async () => {
    const rig = rigOf();
    const dup = await refusalOf(() => run(rig, { assets: [assetOf("a.png"), assetOf("a.png")] }));
    expect(dup.code).toBe("invalid_input");
    expect(dup.paths).toEqual([{ resolved: "a.png", embedded: '"a.png"' }]);
    const over = "n".repeat(CAPTURE_LIMITS.assetSegmentBytes + 1);
    const tooLong = await refusalOf(() => run(rig, { assets: [assetOf(over)] }));
    expect(tooLong.code).toBe("invalid_input");
    // The boundary echoes at most 80 code points — `embedded` is the cut form.
    expect(tooLong.paths).toEqual([
      { resolved: over, embedded: JSON.stringify(`${"n".repeat(80)}…`) },
    ]);
  });

  it("should attach the refused dir or root to dir and root refusals", async () => {
    const rig = rigOf();
    const badDir = await refusalOf(() => run(rig, { dir: "a.b" }));
    expect(badDir.code).toBe("invalid_input");
    expect(badDir.paths).toEqual([{ resolved: "a.b", embedded: '"a.b"' }]);
    const relative = await refusalOf(() => run(rig, { workspaceRoot: "rel" }));
    expect(relative.code).toBe("invalid_input");
    expect(relative.paths).toEqual([{ resolved: "rel", embedded: '"rel"' }]);
    const linked = rigOf();
    linked.fake.state.links.set(WS, "/elsewhere");
    const notDir = await refusalOf(() => run(linked, {}));
    expect(notDir.code).toBe("not_a_file");
    expect(notDir.paths).toEqual([{ resolved: WS }]);
  });

  it("should attach the typed dir to outside-workspace refusals", async () => {
    const rig = rigOf();
    rig.fake.state.dirs.add("/outside");
    rig.fake.state.dirs.add(`${WS}/.hreader`);
    rig.fake.state.links.set(`${WS}/escape`, "/outside");
    rig.fake.state.links.set(`${WS}/sneak`, `${WS}/.hreader`);
    for (const dir of ["escape", "sneak"]) {
      const err = await refusalOf(() => run(rig, { dir }));
      expect(err.code).toBe("path_outside_workspace");
      expect(err.paths).toEqual([{ resolved: dir, embedded: JSON.stringify(dir) }]);
    }
  });
});

describe("writeCapture · limits", () => {
  it("should refuse more than 2000 assets before any write", async () => {
    const rig = rigOf();
    const before = pathsOf(rig.fake);
    const assets: CaptureAsset[] = Array.from({ length: CAPTURE_LIMITS.assets + 1 }, (_, i) =>
      assetOf(`a/${String(i)}.bin`),
    );
    expect(await codeOfAsync(() => run(rig, { assets }))).toBe("too_large");
    expect(leftoversOf(rig.fake, before)).toEqual([]);
  });

  it("should refuse html+asset bytes above 50MB before any write", async () => {
    const rig = rigOf();
    const before = pathsOf(rig.fake);
    const assets: CaptureAsset[] = [
      {
        path: "big.bin",
        mime: "application/octet-stream",
        bytes: new Uint8Array(CAPTURE_LIMITS.totalBytes),
      },
    ];
    expect(await codeOfAsync(() => run(rig, { assets }))).toBe("too_large");
    expect(leftoversOf(rig.fake, before)).toEqual([]);
  });
});

describe("writeCapture · failure midway", () => {
  it("should roll back earlier assets and the slug dir when the 2nd asset write fails", async () => {
    const rig = rigOf();
    rig.fake.fail("link", systemError("EIO"), (path) => path.includes("b.bin"));
    const before = pathsOf(rig.fake);
    expect(
      await codeOfAsync(() =>
        run(rig, { assets: [assetOf("a.bin"), assetOf("b.bin"), assetOf("c.bin")] }),
      ),
    ).toBe("io_failure");
    expect(rig.fake.state.dirs.has(`${WS}/docs/my-page`)).toBe(false);
    expect(
      [...rig.fake.state.files.keys()].filter((path) => path.startsWith(`${WS}/docs`)),
    ).toEqual([]);
    expect(metaDocsOf(rig.fake)).toBeUndefined();
    for (const path of before) {
      expect(rig.fake.state.files.has(path) || rig.fake.state.dirs.has(path)).toBe(true);
    }
  });

  it("should roll back assets and dirs when the index.html create fails", async () => {
    const rig = rigOf();
    rig.fake.fail("link", systemError("EIO"), (path) => path.includes("index.html"));
    expect(await codeOfAsync(() => run(rig, { assets: [assetOf("a.bin")] }))).toBe("io_failure");
    expect(rig.fake.state.dirs.has(`${WS}/docs/my-page`)).toBe(false);
  });

  it("should roll back a partially created dir chain when a mid-chain mkdir fails", async () => {
    const rig = rigOf();
    rig.fake.fail("mkdir", systemError("EIO"), (path) => path === `${WS}/new/deep`);
    expect(await codeOfAsync(() => run(rig, { dir: "new/deep/dir" }))).toBe("io_failure");
    expect(rig.fake.state.dirs.has(`${WS}/new`)).toBe(false);
  });

  it("should roll back the whole capture when the meta write fails", async () => {
    const rig = rigOf();
    rig.fake.fail("writeFileAtomic", systemError("EIO"), (path) => path.endsWith("meta.json"));
    expect(await codeOfAsync(() => run(rig, { sourceUrl: "https://example.com/x" }))).toBe(
      "io_failure",
    );
    expect(rig.fake.state.dirs.has(`${WS}/docs/my-page`)).toBe(false);
  });

  it("should leave pre-existing files untouched on rollback", async () => {
    const rig = rigOf({ [`${WS}/docs/keep.txt`]: "keep" });
    rig.fake.state.dirs.add(`${WS}/docs`);
    rig.fake.fail("link", systemError("EIO"), (path) => path.includes("index.html"));
    expect(await codeOfAsync(() => run(rig, {}))).toBe("io_failure");
    expect(rig.fake.textAt(`${WS}/docs/keep.txt`)).toBe("keep");
  });
});

describe("writeCapture · workspace + slug edges", () => {
  it("should refuse a relative or NUL-carrying workspaceRoot", async () => {
    const rig = rigOf();
    expect(await codeOfAsync(() => run(rig, { workspaceRoot: "rel/ws" }))).toBe("invalid_input");
    expect(await codeOfAsync(() => run(rig, { workspaceRoot: "/w\0s" }))).toBe("invalid_request");
  });

  it("should map a missing workspace to not_a_file and a realpath fault to io_failure", async () => {
    const rig = rigOf();
    expect(await codeOfAsync(() => run(rig, { workspaceRoot: "/nope" }))).toBe("not_a_file");
    rig.fake.fail("realpath", systemError("EIO"));
    expect(await codeOfAsync(() => run(rig, {}))).toBe("io_failure");
  });

  it("should treat a file on the dir chain as io_failure (real fs raises ENOTDIR on mkdir)", async () => {
    const rig = rigOf();
    rig.fake.fail("mkdir", systemError("ENOTDIR"), (path) => path === `${WS}/docs`);
    expect(await codeOfAsync(() => run(rig, { dir: "docs" }))).toBe("io_failure");
  });

  it("should exhaust slug attempts into file_exists when every candidate is occupied", async () => {
    const rig = rigOf();
    rig.fake.state.dirs.add(`${WS}/docs`);
    for (let i = 1; i <= CAPTURE_LIMITS.slugAttempts; i += 1) {
      rig.fake.state.dirs.add(`${WS}/docs/page${i === 1 ? "" : `-${String(i)}`}`);
    }
    expect(await codeOfAsync(() => run(rig, { title: "" }))).toBe("file_exists");
  });

  it("should propagate a non-missing lstat fault while checking a slug candidate", async () => {
    const rig = rigOf();
    rig.fake.state.dirs.add(`${WS}/docs`);
    rig.fake.fail("lstat", systemError("EIO"), (path) => path === `${WS}/docs/my-page`);
    expect(await codeOfAsync(() => run(rig, {}))).toBe("io_failure");
  });

  it("should propagate a non-ENOENT lstat fault while walking the missing-dir chain", async () => {
    const rig = rigOf();
    rig.fake.fail("lstat", systemError("EIO"), (path) => path === `${WS}/new`);
    expect(await codeOfAsync(() => run(rig, { dir: "new" }))).toBe("io_failure");
  });

  it("should treat an ENOTDIR lstat as a missing segment and keep walking", async () => {
    const rig = rigOf();
    rig.fake.fail("lstat", systemError("ENOTDIR"), (path) => path === `${WS}/new`);
    const result = await run(rig, { dir: "new" });
    expect(result.path).toBe("new/my-page/index.html");
  });

  it("should refuse when the missing-dir walk climbs past the workspace root to /", async () => {
    const rig = rigOf();
    // The matched ENOENT hides WS from the walk; "/" itself misses on the fake too,
    // so the chain ends only when dirname stops changing — and creating "/" is refused.
    // Armed inside the walk (the root check's own lstat must pass first).
    rig.fake.once(
      "lstat",
      (path) => path === `${WS}/new`,
      () => {
        rig.fake.fail("lstat", systemError("ENOENT"), (path) => path === WS);
      },
    );
    expect(await codeOfAsync(() => run(rig, { dir: "new" }))).toBe("path_outside_workspace");
  });
});

describe("writeCapture · workspace root integrity", () => {
  it("should refuse a symlinked workspace root without following it", async () => {
    const rig = rigOf();
    rig.fake.state.dirs.delete(WS);
    rig.fake.state.dirs.add("/outside");
    rig.fake.state.links.set(WS, "/outside");
    const before = pathsOf(rig.fake);
    expect(await codeOfAsync(() => run(rig))).toBe("not_a_file");
    expect(leftoversOf(rig.fake, before)).toEqual([]);
  });

  it("should refuse a workspace root that is a plain file", async () => {
    const rig = rigOf();
    rig.fake.state.dirs.delete(WS);
    rig.fake.state.files.set(WS, bytesOf("x"));
    expect(await codeOfAsync(() => run(rig))).toBe("not_a_file");
  });

  it("should refuse a workspace root swapped to a symlink under the lock", async () => {
    const rig = rigOf();
    rig.fake.state.dirs.add("/outside");
    // The swap lands between resolveDir's pre-lock check and the re-check under
    // the lock — the hook fires while the lock acquire reads its .lock payload.
    rig.fake.once(
      "readFile",
      (path) => path.endsWith(".lock"),
      () => {
        rig.fake.state.dirs.delete(WS);
        rig.fake.state.links.set(WS, "/outside");
      },
    );
    expect(await codeOfAsync(() => run(rig))).toBe("not_a_file");
    expect(rig.fake.state.dirs.has("/outside/docs")).toBe(false);
  });

  it("should refuse a workspace root whose realpath changes under the lock", async () => {
    const rig = rigOf();
    const root = "/top/ws";
    rig.fake.state.dirs.add("/top");
    rig.fake.state.dirs.add(root);
    rig.fake.state.dirs.add("/b");
    rig.fake.state.dirs.add("/b/ws");
    // Ancestor swap: /top becomes a link to /b, so /top/ws now resolves to /b/ws.
    rig.fake.once(
      "readFile",
      (path) => path.endsWith(".lock"),
      () => {
        rig.fake.state.dirs.delete("/top");
        rig.fake.state.links.set("/top", "/b");
      },
    );
    expect(await codeOfAsync(() => run(rig, { workspaceRoot: root }))).toBe("not_a_file");
    expect(rig.fake.state.dirs.has("/b/ws/docs")).toBe(false);
  });

  it("should refuse a workspace root deleted under the lock", async () => {
    const rig = rigOf();
    rig.fake.once(
      "readFile",
      (path) => path.endsWith(".lock"),
      () => {
        rig.fake.state.dirs.delete(WS);
      },
    );
    expect(await codeOfAsync(() => run(rig))).toBe("not_a_file");
  });

  it("should map a realpath fault under the lock to io_failure", async () => {
    const rig = rigOf();
    rig.fake.once(
      "readFile",
      (path) => path.endsWith(".lock"),
      () => {
        rig.fake.fail("realpath", systemError("EIO"), (path) => path === WS);
      },
    );
    expect(await codeOfAsync(() => run(rig))).toBe("io_failure");
  });
});

describe("writeCapture · echoed inputs are bounded", () => {
  /* eslint-disable-next-line no-control-regex -- the assertion pattern deliberately matches controls. */
  const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

  it("should bound a refused dir echo to 80 code points and strip control chars", async () => {
    const rig = rigOf();
    const dir = `${"x".repeat(200)}\u001b[2J\u0007`;
    let message = "";
    try {
      await run(rig, { dir });
    } catch (error: unknown) {
      message = (error as Error).message;
    }
    expect(message).toContain("…");
    expect(message).not.toContain("\u001b");
    expect(message).not.toContain("\u0007");
    expect(message).toContain("x".repeat(80));
    expect(message).not.toContain("x".repeat(81));
    expect(CONTROL_CHARS.test(message)).toBe(false);
  });

  it("should strip control chars in a refused asset-path echo", async () => {
    const rig = rigOf();
    let message = "";
    try {
      await run(rig, { assets: [assetOf(`../evil\u202e\u001b.png`)] });
    } catch (error: unknown) {
      message = (error as Error).message;
    }
    expect(message).toContain("../evil");
    expect(CONTROL_CHARS.test(message)).toBe(false);
  });

  it("should strip control chars in a duplicated asset-path echo", async () => {
    const rig = rigOf();
    let message = "";
    try {
      await run(rig, { assets: [assetOf(`a\u202e.png`), assetOf(`a\u202e.png`)] });
    } catch (error: unknown) {
      message = (error as Error).message;
    }
    expect(message).toContain("资源路径重复");
    expect(CONTROL_CHARS.test(message)).toBe(false);
  });
});
