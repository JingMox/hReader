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
    const inner = new HrError("io_failure", "内层 /x", { paths: ["/x"] });
    const outer = new HrError("io_failure", "外层 /y", { cause: inner, paths: ["/y"] });

    expect(errorPathsOf(outer)).toEqual([{ resolved: "/y" }, { resolved: "/x" }]);
  });

  it("should stop at a cyclic cause", () => {
    const error = new HrError("io_failure", "环", { paths: ["/x"] });
    Object.defineProperty(error, "cause", { value: error });
    expect(errorPathsOf(error)).toEqual([{ resolved: "/x" }]);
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
});
