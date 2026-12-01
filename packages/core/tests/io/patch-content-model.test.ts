// This layer: `applyPatch`'s content-model checks on the **in-process** side — a wrongly
// chosen target (inline element), and a fragment that does not fit the container (an
// inline-content-only container meets a block-level fragment).
//
// The CLI-side symptom cases (exit code, disk bytes, path echo) live in
// `packages/cli/tests/content-model-conflict.test.ts`; here we only guarantee the
// judgement logic itself really runs, without repeating black-box assertions.

import { describe, expect, it } from "vitest";

import type { HtmlElementNode } from "../../src/html/constants";
import { HrError } from "../../src/hr-error";
import { assertFragmentFits } from "../../src/ops/patch-node/content";
import { applyPatch } from "../../src/ops/patch-node";

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof HrError) return error.code;
    throw error;
  }
  throw new Error("was not rejected");
};

const containerDoc = (tag: string): string =>
  `<article data-hr-id="hr-a"><${tag} data-hr-id="hr-x">t</${tag}></article>`;

describe("applyPatch · the target must be a block-level element", () => {
  const INLINE_TARGET_DOC =
    '<article data-hr-id="hr-a"><p><b data-hr-id="hr-b">强调</b></p></article>';

  it("should reject a replace whose target is an inline element with invalid_input", () => {
    const code = codeOf(() =>
      applyPatch(INLINE_TARGET_DOC, {
        targetId: "hr-b",
        action: "replace",
        html: "<div>块</div>",
      }),
    );

    // The code is `invalid_input` (not `content_model_conflict`): whether the parent `<p>`
    // can hold a `<div>` never even gets judged — the target is the inline `<b>`, and
    // patch's smallest unit of change is a block.
    expect(code).toBe("invalid_input");
  });
});

describe("applyPatch · inline-content-only containers", () => {
  it("should reject a paragraph appended into a paragraph and name both tags", () => {
    const run = (): unknown =>
      applyPatch(containerDoc("p"), { targetId: "hr-x", action: "append", html: "<p>子</p>" });

    expect(codeOf(run)).toBe("content_model_conflict");
    // The message must let the user act on it: name the container, name the fragment,
    // then give a next step.
    expect(() => run()).toThrow(/<p> 是段落（只装行内内容）.装不下子节点 <p>/u);
    expect(() => run()).toThrow(/article\/section\/div/u);
  });

  it("should reject inside a pre and describe it as a preformatted block", () => {
    const run = (): unknown =>
      applyPatch(containerDoc("pre"), { targetId: "hr-x", action: "append", html: "<p>子</p>" });

    expect(codeOf(run)).toBe("content_model_conflict");
    expect(() => run()).toThrow(/预排版块/u);
  });

  it("should reject inside a heading and describe it as a heading", () => {
    const run = (): unknown =>
      applyPatch(containerDoc("h1"), { targetId: "hr-x", action: "append", html: "<p>子</p>" });

    expect(codeOf(run)).toBe("content_model_conflict");
    expect(() => run()).toThrow(/标题（只装行内内容）/u);
  });

  it("should accept an inline fragment appended into a paragraph", () => {
    const outcome = applyPatch(containerDoc("p"), {
      targetId: "hr-x",
      action: "append",
      html: "<b>行内</b>",
    });

    expect(outcome.changed).toBe(true);
    expect(outcome.html).toContain("<b>行内</b>");
  });
});

describe("assertFragmentFits · the fallback container name", () => {
  it("should describe a legend as a generic inline-content container", () => {
    // `legend` is also "inline-content only" in the spec but is not in `BLOCK_TAGS`, so
    // patch can never select it; the message can only give the fallback phrasing (no
    // concrete tag named), or the fallback branch becomes dead code.
    const error = fitsErrorOf("legend", "div");

    expect(error.code).toBe("content_model_conflict");
    expect(error.message).toContain("行内内容容器");
  });
});

describe("applyPatch · replace looks at the direct parent", () => {
  const ARTICLE_DOC = '<article data-hr-id="hr-a"><p data-hr-id="hr-p">正文</p></article>';

  it("should allow replacing a paragraph with a div when the article can hold it", () => {
    const outcome = applyPatch(ARTICLE_DOC, {
      targetId: "hr-p",
      action: "replace",
      html: "<div>块</div>",
    });

    // The parent is `<article>`: being able to hold a block makes it a legal change;
    // the ancestor chain is not checked.
    expect(outcome.changed).toBe(true);
    // `replace`'s new root inherits the target id (`hr-p`) — the tag changes, the anchor
    // does not.
    expect(outcome.html).toBe(
      '<article data-hr-id="hr-a"><div data-hr-id="hr-p">块</div></article>',
    );
  });
});

/** Minimal element node for calling the check directly: only the tag matters here; the parser is not involved. */
const elementOf = (tag: string): HtmlElementNode => ({
  kind: "element",
  tag,
  attrs: [],
  children: [],
});

const fitsErrorOf = (containerTag: string, fragmentTag: string): HrError => {
  try {
    assertFragmentFits(elementOf(containerTag), elementOf(fragmentTag));
  } catch (error: unknown) {
    if (error instanceof HrError) return error;
    throw error;
  }
  throw new Error(`<${containerTag}> accepted <${fragmentTag}>: should have been rejected`);
};

/**
 * These container tags are not `BLOCK_TAGS` (`packages/core/src/html/constants.ts`), so
 * patch can never select them and `applyPatch` never reaches the checks below — calling
 * `assertFragmentFits` directly keeps this table itself under test: whoever changes the
 * table must update this file too.
 */
const FORBIDDEN_SUBTREE_CASES: readonly { readonly container: string; readonly child: string }[] = [
  { container: "li", child: "li" },
  { container: "table", child: "tr" },
  { container: "table", child: "td" },
  { container: "dd", child: "dt" },
  { container: "dt", child: "dd" },
  { container: "a", child: "a" },
  { container: "button", child: "button" },
  { container: "form", child: "form" },
  { container: "option", child: "option" },
];

describe("assertFragmentFits · combinations the parser would reshape", () => {
  it.each(FORBIDDEN_SUBTREE_CASES)(
    "should reject <$child> inside <$container> because parsing would change the tree",
    ({ container, child }) => {
      const error = fitsErrorOf(container, child);

      // The rejection reason is "the written-out bytes parse back to a different tree",
      // so the code is a content-model conflict, not a syntax error.
      expect(error.code).toBe("content_model_conflict");
      expect(error.message).toContain("会改结构");
      expect(error.message).toContain("<" + container + ">");
      expect(error.message).toContain("<" + child + ">");
    },
  );

  it("should still accept a paragraph inside a list because it does not change the tree", () => {
    // Content-model boundary: `<ul><p>` is merely model-noncompliant — the parser does
    // not reorder it, so it is neither registered nor rejected.
    expect(() => {
      assertFragmentFits(elementOf("ul"), elementOf("p"));
    }).not.toThrow();
  });
});

describe("assertFragmentFits · select holds only option/optgroup", () => {
  it("should reject a div inside a select", () => {
    const error = fitsErrorOf("select", "div");

    expect(error.code).toBe("content_model_conflict");
    expect(error.message).toContain("<option>");
    expect(error.message).toContain("<optgroup>");
  });

  it.each(["option", "optgroup"])("should accept a %s inside a select", (child) => {
    expect(() => {
      assertFragmentFits(elementOf("select"), elementOf(child));
    }).not.toThrow();
  });
});

describe("assertFragmentFits · structural containers hold only fixed child kinds (②)", () => {
  it("should reject a paragraph inside a table and explain foster parenting", () => {
    const error = fitsErrorOf("table", "p");

    expect(error.code).toBe("content_model_conflict");
    expect(error.message).toContain("目标 <table> 只装");
    // `<table>`'s message carries one extra sentence over other containers: the content is
    // moved in front of the table — the kind whose symptom the user cannot see.
    expect(error.message).toContain("foster-parent");
  });

  it("should give the plain next step for a non-table structural container", () => {
    const error = fitsErrorOf("select", "div");

    expect(error.message).toContain("要加内容请 append");
    expect(error.message).not.toContain("foster-parent");
  });
});

describe("assertFragmentFits · table-structure elements only inside table context (③)", () => {
  it("should reject a row whose container is not a table part", () => {
    const error = fitsErrorOf("section", "tr");

    expect(error.code).toBe("content_model_conflict");
    expect(error.message).toContain("表格结构元素 <tr>");
    // The message must give a next step: which container can take it.
    expect(error.message).toContain("<table>/<tbody>/<tr>");
  });

  it.each([
    { container: "tbody", child: "tr" },
    { container: "thead", child: "tr" },
    { container: "tfoot", child: "tr" },
    { container: "tr", child: "td" },
    { container: "tr", child: "th" },
  ])("should accept a <$child> inside <$container>", ({ container, child }) => {
    expect(() => {
      assertFragmentFits(elementOf(container), elementOf(child));
    }).not.toThrow();
  });
});

describe("assertFragmentFits · containers whose content is treated as raw text", () => {
  it.each(["script", "style", "textarea", "title"])(
    "should reject a <b> inside <%s> because it comes back as text",
    (container) => {
      const error = fitsErrorOf(container, "b");

      expect(error.code).toBe("content_model_conflict");
      expect(error.message).toContain("字面文本");
    },
  );
});

describe("assertFragmentFits · non-element fragments", () => {
  it("should skip the judgement when the fragment is not an element", () => {
    // Fragment-root legality is `parseFragment`'s job; a text node here is only skipped,
    // not reported a second time.
    expect(() => {
      assertFragmentFits(elementOf("p"), { kind: "text", value: "纯文本" });
    }).not.toThrow();
  });
});

// Full PHRASING_TAGS membership: drop any member from the table and the corresponding tag
// inside <p> gets wrongly rejected.
const PHRASING_TAGS = [
  "a",
  "abbr",
  "audio",
  "b",
  "bdi",
  "bdo",
  "br",
  "button",
  "canvas",
  "cite",
  "code",
  "data",
  "datalist",
  "del",
  "dfn",
  "em",
  "i",
  "img",
  "input",
  "ins",
  "kbd",
  "label",
  "map",
  "mark",
  "math",
  "meter",
  "object",
  "output",
  "picture",
  "progress",
  "q",
  "ruby",
  "s",
  "samp",
  "select",
  "slot",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "svg",
  "template",
  "textarea",
  "time",
  "u",
  "var",
  "video",
  "wbr",
] as const;

const INLINE_ONLY_CONTAINERS = ["p", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "legend"] as const;

describe("assertFragmentFits · inline-content-only containers (⑤)", () => {
  it.each(INLINE_ONLY_CONTAINERS)(
    "should reject a block-level div inside <%s> as phrasing-only",
    (container) => {
      const error = fitsErrorOf(container, "div");

      expect(error.code).toBe("content_model_conflict");
      expect(error.message).toContain("行内内容");
    },
  );

  it.each(PHRASING_TAGS)("should accept phrasing <%s> inside a paragraph", (child) => {
    expect(() => {
      assertFragmentFits(elementOf("p"), elementOf(child));
    }).not.toThrow();
  });

  it.each([
    { container: "p", word: "段落（只装行内内容）" },
    { container: "pre", word: "预排版块（只装行内内容）" },
    { container: "h3", word: "标题（只装行内内容）" },
    { container: "h6", word: "标题（只装行内内容）" },
  ])("should name <$container> as $word in the rejection message", ({ container, word }) => {
    expect(fitsErrorOf(container, "div").message).toContain(word);
  });
});

describe("assertFragmentFits · complete table-structure tag membership", () => {
  it.each(["caption", "col", "colgroup", "thead", "tbody", "tfoot", "tr", "td", "th"])(
    "should reject table structure <%s> inside a non-table container",
    (child) => {
      const error = fitsErrorOf("section", child);

      expect(error.code).toBe("content_model_conflict");
      expect(error.message).toContain("表格结构元素");
    },
  );

  it.each([
    { container: "table", child: "caption" },
    { container: "table", child: "colgroup" },
  ])("should accept a <$child> inside <$container>", ({ container, child }) => {
    expect(() => {
      assertFragmentFits(elementOf(container), elementOf(child));
    }).not.toThrow();
  });
});

describe("assertFragmentFits · structural container member coverage", () => {
  it.each(["dt", "dd", "div"])("should accept a %s inside a dl", (child) => {
    expect(() => {
      assertFragmentFits(elementOf("dl"), elementOf(child));
    }).not.toThrow();
  });

  it.each(["thead", "tbody", "tfoot", "tr"])(
    "should reject a div inside <%s> and explain the allowed children",
    (container) => {
      const error = fitsErrorOf(container, "div");

      expect(error.code).toBe("content_model_conflict");
      expect(error.message).toContain("只装");
      expect(error.message).toContain("append");
    },
  );
});

describe("assertFragmentFits · complete tree-changing combinations", () => {
  it.each([
    { container: "table", child: "th" },
    { container: "dd", child: "dd" },
    { container: "dt", child: "dt" },
    { container: "label", child: "label" },
  ])(
    "should reject <$child> inside <$container> because parsing would change the tree",
    ({ container, child }) => {
      const error = fitsErrorOf(container, child);

      expect(error.code).toBe("content_model_conflict");
      expect(error.message).toContain("会改结构");
      // The second half of the message is pinned too: state that "the re-parsed tree"
      // differs + give the append next step.
      expect(error.message).toContain("解析回来的树");
      expect(error.message).toContain("append");
    },
  );

  it("should explain that a raw-text container returns children as plain text", () => {
    expect(fitsErrorOf("script", "b").message).toContain("只是一段文本");
  });
});
