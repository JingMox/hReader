// This layer: `fragment-tokens.ts` token counting edge grammar — raw-text release rules,
// wrapper-ancestor open/close depth, per-tag drop accounting, the wrapper path for
// stray detection, and the exact wording of the three rejection messages. The happy
// paths and shape rejections live in fragment-tokens.test.ts. Each case re-imports the
// module fresh so the assertions stand on the module's own definitions (mirrors what
// mutation runs cover).

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { HtmlElementNode, HtmlNode } from "../src/html/constants";

const loadTokens = () => import("../src/ops/patch-node/fragment-tokens");
type TokensModule = Awaited<ReturnType<typeof loadTokens>>;

let tokens: TokensModule;
beforeEach(async () => {
  vi.resetModules();
  tokens = await loadTokens();
});

const element = (tag: string, children: readonly HtmlNode[] = []): HtmlElementNode => ({
  kind: "element",
  tag,
  attrs: [],
  children,
});

const documentOf = (children: readonly HtmlNode[]): HtmlNode => ({ kind: "document", children });

const codeOf = (run: () => void): string | undefined => {
  try {
    run();
  } catch (error: unknown) {
    return Reflect.get(Object(error), "code") as string | undefined;
  }
  return undefined;
};

const messageOf = (run: () => void): string | undefined => {
  try {
    run();
  } catch (error: unknown) {
    return String(Reflect.get(Object(error), "message"));
  }
  return undefined;
};

describe("scanTokens · raw-text containers release only on their own end tag", () => {
  it("should count a start tag that follows the container's own end tag", () => {
    const result = tokens.scanTokens("<textarea>x</textarea><div></div>", []);

    expect(result.startTags).toEqual(["textarea", "div"]);
  });

  it("should keep ignoring tags inside the container until its own end tag", () => {
    // A stray end tag inside the textarea does not release it: `<div>` here is still
    // literal text, not markup.
    const result = tokens.scanTokens("<textarea></em><div></textarea>", []);

    expect(result.startTags).toEqual(["textarea"]);
  });

  it("should not let an ancestor end tag inside a raw-text container count as a close", () => {
    const result = tokens.scanTokens("<textarea></table></textarea>", ["table"]);

    expect(result.closedAncestor).toBeUndefined();
  });

  it.each([
    "iframe",
    "noembed",
    "noframes",
    "plaintext",
    "script",
    "style",
    "textarea",
    "title",
    "xmp",
  ])("should treat <%s> contents as literal text, not as tags", (tag) => {
    const result = tokens.scanTokens(`<${tag}><b>x</b></${tag}>`, []);

    expect(result.startTags).toEqual([tag]);
  });
});

describe("scanTokens · wrapper-ancestor open/close depth", () => {
  it("should not report a closed ancestor for a balanced wrapper pair", () => {
    const result = tokens.scanTokens("<table><tr>x</tr></table>", ["table"]);

    expect(result.closedAncestor).toBeUndefined();
  });

  it("should report the ancestor when a second end tag outruns the opens", () => {
    const result = tokens.scanTokens("<table>x</table></table>", ["table"]);

    expect(result.closedAncestor).toBe("table");
  });
});

describe("assertNoAncestorClosed · message wording", () => {
  it("should name the closed tag, the wrapper chain and the inner ancestors", () => {
    const scanned = tokens.scanTokens("<td>x</td></table>", ["table", "tbody", "tr"]);

    const message = messageOf(() => {
      tokens.assertNoAncestorClosed(scanned, ["table", "tbody", "tr"]);
    });

    expect(message).toContain("片段闭合了外层的 <table>");
    expect(message).toContain("<tbody>");
    expect(message).toContain("</table>");
  });

  it("should omit the inner-ancestors note for a single-element wrapper", () => {
    const scanned = tokens.scanTokens("<td>x</td></table>", ["table"]);

    const message = messageOf(() => {
      tokens.assertNoAncestorClosed(scanned, ["table"]);
    });

    expect(message).toContain("片段闭合了外层的 <table>");
    expect(message).not.toContain("连带包装祖先");
  });
});

describe("assertTokensSurvived · wrapper elements do not satisfy fragment tokens", () => {
  it("should report a fragment tag that only exists as the wrapper itself", () => {
    // The tree's single <table> is the wrapper built by `inContext`; the fragment's own
    // `<table>` token vanished in parsing, so it must count as dropped — not as covered.
    const root = documentOf([
      element("html", [
        element("body", [element("table", [element("tbody", [element("tr", [element("td")])])])]),
      ]),
    ]);

    const code = codeOf(() => {
      tokens.assertTokensSurvived({ startTags: ["table"], closedAncestor: undefined }, root, [
        "table",
      ]);
    });

    expect(code).toBe("invalid_input");
  });

  it("should let two fragment tags ride on one real element only once", () => {
    const root = documentOf([element("div")]);

    const message = messageOf(() => {
      tokens.assertTokensSurvived(
        { startTags: ["div", "div"], closedAncestor: undefined },
        root,
        [],
      );
    });

    expect(message).toContain("1 个元素在解析时被丢弃（<div>）");
  });

  it.each(["body", "colgroup", "head", "html", "tbody"])(
    "should not count a missing parser-implied <%s> as dropped",
    (tag) => {
      const root = documentOf([element("div")]);

      const code = codeOf(() => {
        tokens.assertTokensSurvived({ startTags: [tag], closedAncestor: undefined }, root, []);
      });

      expect(code).toBeUndefined();
    },
  );
});

describe("assertNothingEscaped · wrapper path and stray wording", () => {
  it("should treat every node on the root-to-context path as a wrapper, not a stray", () => {
    // div/table sit between the document and the tbody context: counting them as strays
    // would reject a perfectly contained fragment.
    const tr = element("tr", [element("td", [{ kind: "text", value: "x" }])]);
    const tbody = element("tbody", [tr]);
    const table = element("table", [tbody]);
    const div = element("div", [table]);
    const root = documentOf([element("html", [element("body", [div])])]);

    expect(() => {
      tokens.assertNothingEscaped(root, [tbody]);
    }).not.toThrow();
  });

  it("should name the escaped element tags in the rejection message", () => {
    const tbody = element("tbody", [element("tr", [element("td")])]);
    const table = element("table", [tbody]);
    const stray = element("p");
    const root = documentOf([element("html", [element("body", [table, stray])])]);

    const message = messageOf(() => {
      tokens.assertNothingEscaped(root, [tbody]);
    });

    expect(message).toContain("<p>");
    expect(message).toContain("1 个节点被解析器移到了包装容器之外");
  });

  it("should label escaped text as 文本, not as a tag", () => {
    const tbody = element("tbody", [element("tr", [element("td")])]);
    const table = element("table", [tbody]);
    const strayText = { kind: "text", value: "loose" } as const;
    const root = documentOf([element("html", [element("body", [table, strayText])])]);

    const message = messageOf(() => {
      tokens.assertNothingEscaped(root, [tbody]);
    });

    expect(message).toContain("文本");
  });
});

describe("contentNodesOf / singleElementOf · root-list judgment", () => {
  it("should descend through document and shell levels to the content", () => {
    const leaf = element("p");
    const root = documentOf([
      element("html", [element("head"), element("body", [leaf])]),
      { kind: "comment", value: "outer" } as unknown as HtmlNode,
    ]);

    const candidates = tokens.contentNodesOf(root);

    // <html>/<head>/<body> are shells — they keep descending — but the top-level comment
    // is already a root-level content node.
    expect(candidates).toContain(leaf);
    expect(candidates).toHaveLength(2);
  });

  it("should reject an empty root list with the count message", () => {
    const message = messageOf(() => tokens.singleElementOf([]));

    expect(message).toContain("实际 0 个根级内容节点");
  });
});
