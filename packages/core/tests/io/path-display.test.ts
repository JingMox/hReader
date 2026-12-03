// This layer: unit coverage for the presentation-boundary helpers — `workspaceRelativeOf`'s
// inside/outside judgment, `errorPathsOf`'s cause-chain walk, and `substituteErrorPaths`'s
// ordering / dedupe / participation rules. The end-to-end surfaces (CLI stderr, MCP tool
// text) pin the same rule from the outside in their own packages.

import { describe, expect, it } from "vitest";

import { HrError } from "../../src/hr-error";
import {
  PATH_HIDDEN,
  errorPathsOf,
  substituteErrorPaths,
  workspaceRelativeOf,
} from "../../src/io/path-display";

describe("workspaceRelativeOf", () => {
  it("should render a strictly-inside path as POSIX relative", () => {
    expect(workspaceRelativeOf("/ws/docs/a.html", ["/ws"])).toBe("docs/a.html");
  });

  it("should judge against every root and prefer the one the path is inside", () => {
    expect(workspaceRelativeOf("/private/ws/a.html", ["/ws", "/private/ws"])).toBe("a.html");
  });

  it("should return undefined for a path equal to a root", () => {
    expect(workspaceRelativeOf("/ws", ["/ws"])).toBeUndefined();
  });

  it("should return undefined for an outside path", () => {
    expect(workspaceRelativeOf("/elsewhere/a.html", ["/ws"])).toBeUndefined();
  });

  it("should return undefined for a non-absolute resolved spelling", () => {
    expect(workspaceRelativeOf("C:\\ws\\a.html", ["/ws"])).toBeUndefined();
    expect(workspaceRelativeOf("a.html", ["/ws"])).toBeUndefined();
  });
});

describe("errorPathsOf", () => {
  it("should collect paths across the HrError cause chain", () => {
    const inner = new HrError("io_failure", "inner /x", { paths: ["/x"] });
    const outer = new HrError("io_failure", "outer /y", { cause: inner, paths: ["/y"] });

    expect(errorPathsOf(outer)).toEqual([{ resolved: "/y" }, { resolved: "/x" }]);
  });

  it("should stop at a cyclic cause", () => {
    const error = new HrError("io_failure", "cycle", { paths: ["/x"] });
    Object.defineProperty(error, "cause", { value: error });
    expect(errorPathsOf(error)).toEqual([{ resolved: "/x" }]);
  });

  it("should return an empty list when the error declares no paths", () => {
    expect(errorPathsOf(new HrError("io_failure", "corrupt"))).toEqual([]);
  });

  it("should return an empty list for non-HrError input", () => {
    expect(errorPathsOf(new Error("x"))).toEqual([]);
    expect(errorPathsOf("x")).toEqual([]);
  });
});

describe("substituteErrorPaths", () => {
  const hide = (): string => PATH_HIDDEN;

  it("should replace the longest embedded path first so a parent cannot shadow a nested one", () => {
    const text = substituteErrorPaths(
      "a=/ws/docs b=/ws",
      [{ resolved: "/ws" }, { resolved: "/ws/docs" }],
      (resolved) => `<${resolved}>`,
    );
    expect(text).toBe("a=</ws/docs> b=</ws>");
  });

  it("should substitute an embedded spelling judged by its own resolved path", () => {
    const text = substituteErrorPaths(
      "目标不在工作区内：escape/hosts",
      [{ resolved: "/outside/hosts", embedded: "escape/hosts" }],
      hide,
    );
    expect(text).toBe(`目标不在工作区内：${PATH_HIDDEN}`);
  });

  it("should keep relative resolved spellings verbatim", () => {
    const text = substituteErrorPaths(
      "文件不存在：docs/a.html",
      [{ resolved: "docs/a.html" }],
      hide,
    );
    expect(text).toBe("文件不存在：docs/a.html");
  });

  it("should treat Windows-absolute and UNC spellings as substitutable", () => {
    const text = substituteErrorPaths(
      "目标不在工作区内：C:\\tmp\\x.html 以及 \\\\server\\x.html",
      [{ resolved: "C:\\tmp\\x.html" }, { resolved: "\\\\server\\x.html" }],
      hide,
    );
    expect(text).toBe(`目标不在工作区内：${PATH_HIDDEN} 以及 ${PATH_HIDDEN}`);
  });

  it("should skip an empty embedded spelling", () => {
    const text = substituteErrorPaths("文本", [{ resolved: "/ws", embedded: "" }], hide);
    expect(text).toBe("文本");
  });

  it("should substitute a path spelled with a trailing separator", () => {
    const text = substituteErrorPaths("dir=/w/ x=/w/ y", [{ resolved: "/w" }], (r) => `<${r}>`);
    expect(text).toBe("dir=</w> x=</w> y");
  });

  it("should substitute a declared path at the very end of the message", () => {
    const text = substituteErrorPaths("文件不存在：/w", [{ resolved: "/w" }], (r) => `<${r}>`);
    expect(text).toBe("文件不存在：</w>");
  });

  it("should not let an empty embedded spelling consume a separator run", () => {
    // With the "" guard defeated an empty spelling startsWith-matches everywhere; the separator
    // consumption would then splice its display into a run that is not a path at all.
    const text = substituteErrorPaths("a // b", [{ resolved: "/w", embedded: "" }], hide);
    expect(text).toBe("a // b");
  });

  it("should prefer the longest embedded spelling even when it contains a boundary character", () => {
    // Declared embeddeds may contain boundary characters (a directory name with a space); the
    // longest-first order decides between `/a` and `/a b` — declaration order alone must not.
    const text = substituteErrorPaths(
      "/a b",
      [{ resolved: "/a" }, { resolved: "/a b" }],
      (resolved) => `<${resolved}>`,
    );
    expect(text).toBe("</a b>");
  });

  it("should fall through to a shorter embedded when a longer one fails its boundary", () => {
    const text = substituteErrorPaths(
      "/a bx",
      [{ resolved: "/a b" }, { resolved: "/a" }],
      (resolved) => `<${resolved}>`,
    );
    expect(text).toBe("</a> bx");
  });

  it("should substitute a repeated embedded spelling only once", () => {
    const text = substituteErrorPaths(
      "a 然后 a",
      [
        { resolved: "/first", embedded: "a" },
        { resolved: "/second", embedded: "a" },
      ],
      (resolved) => `<${resolved}>`,
    );
    // The first declaration wins the embedded spelling; one pass rewrites every occurrence of it.
    expect(text).toBe("</first> 然后 </first>");
  });

  it("should not splice a declared path into a longer undeclared one", () => {
    const text = substituteErrorPaths(
      "root=/w stray=/w2/doc",
      [{ resolved: "/w" }],
      (resolved) => `<${resolved}>`,
    );
    expect(text).toBe("root=</w> stray=/w2/doc");
  });

  it("should not splice a declared path that is a directory prefix of an undeclared one", () => {
    const text = substituteErrorPaths(
      "root=/w stray=/w/doc",
      [{ resolved: "/w" }],
      (resolved) => `<${resolved}>`,
    );
    expect(text).toBe("root=</w> stray=/w/doc");
  });

  it("should not splice a declared path into the middle of a longer name either", () => {
    const text = substituteErrorPaths("doc=a/w 与 b=/w/x", [{ resolved: "/w" }], (r) => `<${r}>`);
    expect(text).toBe("doc=a/w 与 b=/w/x");
  });

  it("should still replace at message punctuation boundaries", () => {
    const text = substituteErrorPaths(
      "目标不存在：/w，再看 /w）",
      [{ resolved: "/w" }],
      (resolved) => `<${resolved}>`,
    );
    expect(text).toBe("目标不存在：</w>，再看 </w>）");
  });

  it("should match the embedded spelling across Unicode normalization forms", () => {
    const nfd = "/ws/café"; // macOS fs answers decomposed (NFD); argv/configs are NFC.
    const nfc = "/ws/café";
    expect(nfd).not.toBe(nfc);
    expect(
      substituteErrorPaths(`读取失败：${nfc}`, [{ resolved: nfd }], (resolved) => `<${resolved}>`),
    ).toBe(`读取失败：<${nfd}>`);
    expect(
      substituteErrorPaths(`读取失败：${nfd}`, [{ resolved: nfc }], (resolved) => `<${resolved}>`),
    ).toBe(`读取失败：<${nfc}>`);
  });
});
