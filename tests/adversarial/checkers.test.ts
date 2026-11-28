// Self-tests for the shared checkers, mutation-style: a planted violation must be caught
// and a clean input must pass — otherwise a checker could silently stop judging anything.
// The DOM cases run against a tiny structural fake so the corpus stays dependency-free;
// happy-dom and real DOM nodes satisfy the same DomNodeLike shape in feature suites.

import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  assertNoElementsFromData,
  CheckerInternalError,
  DEFAULT_MAX_CHILDREN_READ,
  DEFAULT_MAX_VISITED_NODES,
  type DomContainerLike,
  type DomNodeLike,
  ViolationError,
  type WalkLimits,
} from "./no-elements-from-data.ts";
import { assertNoHostPaths } from "./no-host-paths.ts";
import {
  byAttribute,
  byTag,
  diffStructure,
  type DiffStructureOptions,
  type DiffStructureStats,
  type StructureDiff,
} from "./structure-diff.ts";
import { nestedTagHtml } from "./html-malformed.ts";
import { XSS_PAYLOADS } from "./xss.ts";

const kinds = (diffs: readonly StructureDiff[]): StructureDiff["kind"][] =>
  diffs.map((diff) => diff.kind);

describe("assertNoHostPaths", () => {
  it("should pass clean output", () => {
    expect(() => {
      assertNoHostPaths("patched doc.html (+3 bytes, +0 ids)");
    }).not.toThrow();
    expect(() => {
      assertNoHostPaths("");
    }).not.toThrow();
  });

  it.each(["/Users/x/doc.html", "/private/tmp/x", "/tmp/x", "/var/folders/x", "/home/u/x"])(
    "should fail when output contains %s",
    (root) => {
      expect(() => {
        assertNoHostPaths(`wrote 12 bytes to ${root}`);
      }).toThrow(/host path leaked/u);
    },
  );

  it("should fail on a Windows drive path", () => {
    expect(() => {
      assertNoHostPaths("saved to C:\\Users\\x\\doc.html");
    }).toThrow(/host path leaked/u);
  });

  // Every shape the checker already caught must stay caught — the boundary rule
  // below is only allowed to reject false positives, never true ones.
  it.each([
    "/Users/x",
    "file:///Users/x",
    "\\/Users\\/x",
    'wrote to "/tmp/a" at the end',
    "log tail: /private/var",
    "wrote /tmp/a",
    "see /var/folders/abc",
    "/home/u",
    "receipt ends at /var",
    "saved to C:\\Users\\x",
    "saved to c:/users/x",
    "saved to D:/work/f",
  ])("should still flag the previously-caught shape %s", (output) => {
    expect(() => {
      assertNoHostPaths(output);
    }).toThrow(/host path leaked/u);
  });

  it.each([
    "out/tmp/x.html",
    "docs/home/p.html",
    "src/private/k.pem",
    "assets/var/x.css",
    "lists/Users/all",
  ])("should not flag a host root embedded inside a relative path: %s", (output) => {
    expect(() => {
      assertNoHostPaths(output);
    }).not.toThrow();
  });

  // Host roots are case-insensitive like the macOS filesystem they name.
  it.each(["/users/x", "/TMP/x", "/Private/var/y", "/HOME/u", "/Var/folders/x"])(
    "should flag a host root regardless of case: %s",
    (output) => {
      expect(() => {
        assertNoHostPaths(output);
      }).toThrow(/host path leaked/u);
    },
  );

  // Every real spelling of a file: URL that ends in a host path counts.
  it.each([
    "FILE:///Users/x",
    "File:///tmp/a",
    "file://localhost/Users/x",
    "file://host/Users/x",
    "file:////Users/x",
    "file://./Users/x",
    "file:/Users/x",
    "url=file:\\\\/\\\\/localhost\\\\/Users\\\\/x",
    "file:%2F%2Flocalhost%2FUsers%2Fx",
    "%66ile:///%55sers/x",
  ])("should flag a host root behind a file: URL prefix: %s", (output) => {
    expect(() => {
      assertNoHostPaths(output);
    }).toThrow(/host path leaked/u);
  });

  it("should not treat a non-file scheme prefix as a file URL", () => {
    expect(() => {
      assertNoHostPaths("profile:///Users/x is not a file URL");
    }).not.toThrow();
    expect(() => {
      assertNoHostPaths("myfile:///Users/x is not a file URL");
    }).not.toThrow();
  });

  it("should not treat whitespace inside the scheme as a file URL", () => {
    // `fi le:` and `file :` do not resolve as file: URLs — like `https://host`,
    // they are somebody else's scheme and stay unchecked here.
    expect(() => {
      assertNoHostPaths("fi le:///Users/x");
    }).not.toThrow();
    expect(() => {
      assertNoHostPaths("file :///tmp/a");
    }).not.toThrow();
  });

  // NUL and `*` are delimiters — they were caught before and must stay caught.
  it.each(["x\u0000/Users/x", "*/Users/x", "glob *\u0000/tmp/a"])(
    "should flag a host root after a NUL or star delimiter: %s",
    (output) => {
      expect(() => {
        assertNoHostPaths(output);
      }).toThrow(/host path leaked/u);
    },
  );

  it.each(["wrote %2FUsers%2Fx", "file:%2F%2F%2FUsers", "path=%2fvar%2ffolders%2fx"])(
    "should decode percent-encoded host paths: %s",
    (output) => {
      expect(() => {
        assertNoHostPaths(output);
      }).toThrow(/host path leaked/u);
    },
  );

  it("should survive malformed percent escapes and still flag real roots", () => {
    expect(() => {
      assertNoHostPaths("100% covered, no %zz escapes");
    }).not.toThrow();
    expect(() => {
      assertNoHostPaths("50% done, wrote /tmp/a");
    }).toThrow(/host path leaked/u);
  });

  it.each([
    "\\\\server\\share",
    "to //server/share please",
    "x = \\\\server\\share",
    '{"p": "\\\\\\\\server\\\\share"}',
    '{"p": "\\/\\/server\\/share"}',
  ])("should flag a UNC share prefix: %s", (output) => {
    expect(() => {
      assertNoHostPaths(output);
    }).toThrow(/host path leaked/u);
  });

  it("should not treat a URL scheme's // as a UNC share", () => {
    expect(() => {
      assertNoHostPaths("https://server/share");
    }).not.toThrow();
    expect(() => {
      assertNoHostPaths("see https://host.example/tmp/a in docs");
    }).not.toThrow();
  });

  it("should fail on an extra root and pass when the extra root is absent", () => {
    expect(() => {
      assertNoHostPaths("receipt for sub/b.html", ["/repo/ws"]);
    }).not.toThrow();
    expect(() => {
      assertNoHostPaths("receipt for /repo/ws/sub/b.html", ["/repo/ws"]);
    }).toThrow(/host path leaked/u);
  });

  it("should ignore empty extra roots instead of flagging everything", () => {
    expect(() => {
      assertNoHostPaths("any output", [""]);
    }).not.toThrow();
  });
});

describe("diffStructure", () => {
  const BEFORE =
    "<!doctype html><html><body><article>" +
    '<h2 data-hr-id="hr-b">t</h2><p data-hr-id="hr-c">one</p><p data-hr-id="hr-d">two</p>' +
    "</article></body></html>";

  it("should report no differences between identical documents", () => {
    expect(diffStructure(BEFORE, BEFORE)).toEqual([]);
  });

  it("should flag a text change in an element outside the edited subtree", () => {
    const after = BEFORE.replace(">two</p>", ">TWO</p>");
    const diffs = diffStructure(BEFORE, after);
    expect(kinds(diffs)).toEqual(["own-text"]);
    expect(diffs[0]?.path).toBe("html/body/article/p");
    expect(diffs[0]?.before).toBe("two");
    expect(diffs[0]?.after).toBe("TWO");
  });

  it("should flag an attribute change outside the edited subtree", () => {
    const after = BEFORE.replace('data-hr-id="hr-d"', 'data-hr-id="hr-d" class="c"');
    const diffs = diffStructure(BEFORE, after);
    expect(kinds(diffs)).toEqual(["attributes"]);
  });

  it("should flag a tag change outside the edited subtree", () => {
    const after = BEFORE.replace("<h2", "<h3").replace("</h2>", "</h3>");
    expect(kinds(diffStructure(BEFORE, after))).toEqual(["tag"]);
  });

  it("should flag a removed and an added element", () => {
    const removed = BEFORE.replace('<p data-hr-id="hr-d">two</p>', "");
    expect(kinds(diffStructure(BEFORE, removed))).toContain("missing-after");
    const added = BEFORE.replace("</article>", "<footer>f</footer></article>");
    expect(kinds(diffStructure(BEFORE, added))).toContain("extra-after");
  });

  it("should flag an ancestor-chain change while other elements stay aligned", () => {
    const after = BEFORE.replace("<h2", "<header><h2").replace("</h2>", "</h2></header>");
    const diffs = diffStructure(BEFORE, after);
    expect(kinds(diffs)).toContain("ancestors");
    expect(kinds(diffs)).toContain("extra-after");
  });

  it("should ignore changes confined to the edited subtree", () => {
    const after = BEFORE.replace(
      '<p data-hr-id="hr-c">one</p>',
      '<section data-hr-id="hr-c"><p>n1</p><p>n2</p></section>',
    );
    const edited = byAttribute("data-hr-id", "hr-c");
    expect(diffStructure(BEFORE, after, edited)).toEqual([]);
  });

  it("should still flag an outside change when the edited subtree also changed", () => {
    const after = BEFORE.replace(
      '<p data-hr-id="hr-c">one</p>',
      '<section data-hr-id="hr-c">new</section>',
    ).replace(">two</p>", ">TWO</p>");
    const diffs = diffStructure(BEFORE, after, byAttribute("data-hr-id", "hr-c"));
    expect(kinds(diffs)).toEqual(["own-text"]);
  });

  it("should locate the edited element by tag as well", () => {
    const before = "<body><article>x</article><p>s</p></body>";
    const after = "<body><article>y</article><p>s</p></body>";
    expect(diffStructure(before, after, byTag("article"))).toEqual([]);
  });

  it("should compare elements inside <noscript> (scripting-off parse)", () => {
    const before = "<body><noscript><p>x</p></noscript></body>";
    const after = "<body><noscript><div>x</div></noscript></body>";
    expect(kinds(diffStructure(before, after))).toEqual(["tag"]);
  });

  it("should see through <template> content boundaries", () => {
    const before = "<body><template><p>x</p></template></body>";
    const after = "<body><template><p>y</p></template></body>";
    expect(kinds(diffStructure(before, after))).toEqual(["own-text"]);
  });

  it("should flag a comment change outside the edited subtree", () => {
    const before = "<body><p>a</p><!-- c1 --></body>";
    const after = "<body><p>a</p><!-- c2 --></body>";
    const diffs = diffStructure(before, after);
    expect(kinds(diffs)).toEqual(["own-text"]);
    expect(diffs[0]?.path).toBe("html/body/#comment");
    expect(diffs[0]?.before).toBe(" c1 ");
    expect(diffs[0]?.after).toBe(" c2 ");
  });

  it("should flag an inserted and a removed comment", () => {
    const bare = "<body><p>a</p></body>";
    const commented = "<body><p>a</p><!-- note --></body>";
    expect(kinds(diffStructure(bare, commented))).toContain("extra-after");
    expect(kinds(diffStructure(commented, bare))).toContain("missing-after");
  });

  it("should flag a dropped doctype and a swapped public id", () => {
    const withDoctype = "<!DOCTYPE html><html><body><p>a</p></body></html>";
    const withoutDoctype = "<html><body><p>a</p></body></html>";
    expect(kinds(diffStructure(withDoctype, withoutDoctype))).toContain("missing-after");

    const publicA =
      '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd"><p>a</p>';
    const publicB =
      '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd"><p>a</p>';
    expect(kinds(diffStructure(publicA, publicB))).toContain("attributes");
  });

  it("should flag an inserted bogus comment", () => {
    const bare = "<body><p>a</p></body>";
    const bogus = "<body><p>a</p><?x></body>";
    expect(kinds(diffStructure(bare, bogus))).toContain("extra-after");
  });

  it("should throw when the locator matches more than one element", () => {
    const before = "<section>x</section><section>y</section>";
    const after = "<section>x</section><section>TAMPERED</section>";
    expect(() => {
      diffStructure(before, after, byTag("section"));
    }).toThrow(/matched 2 elements/u);
  });

  it("should keep allowing zero locator matches (insert or delete)", () => {
    const before = "<body><article>x</article></body>";
    const after = '<body><article>x</article><section id="new">y</section></body>';
    // Zero matches in `before`, one in `after`: the inserted subtree is the edit
    // itself, so the aligned lists stay identical and diffs are empty. Asserting
    // WHERE the element landed is the caller's job (documented in the JSDoc).
    expect(diffStructure(before, after, byAttribute("id", "new"))).toEqual([]);
  });

  it("should report a move of the edited element to a new sibling index", () => {
    const before =
      "<body><article>" +
      '<p data-hr-id="c">one</p><p data-hr-id="d">two</p>' +
      "</article></body>";
    const after =
      "<body><article>" +
      '<p data-hr-id="d">two</p><p data-hr-id="c">one</p>' +
      "</article></body>";
    const diffs = diffStructure(before, after, byAttribute("data-hr-id", "c"));
    expect(kinds(diffs)).toEqual(["moved"]);
    // Positions are full child-index paths from the document down, counting
    // every node kind: html=0, body=1 (head is 0), article=0, then the <p>.
    expect(diffs[0]?.before).toBe("0/1/0/0");
    expect(diffs[0]?.after).toBe("0/1/0/1");
  });

  it("should report a move of the edited element to a different parent", () => {
    const before = '<body><article><p data-hr-id="c">x</p></article><footer></footer></body>';
    const after = '<body><article></article><footer><p data-hr-id="c">x</p></footer></body>';
    const diffs = diffStructure(before, after, byAttribute("data-hr-id", "c"));
    expect(kinds(diffs)).toEqual(["moved"]);
    expect(diffs[0]?.before).toBe("0/1/0/0");
    expect(diffs[0]?.after).toBe("0/1/1/0");
  });

  it("should report a move between two parents with the same tag chain", () => {
    // Both divs share the interned ancestor chain — position must come from the
    // child-index path, not the tag chain.
    const before = "<body><div id=a><p/></div><div id=b></div></body>";
    const after = "<body><div id=a></div><div id=b><p/></div></body>";
    const diffs = diffStructure(before, after, byTag("p"));
    expect(kinds(diffs)).toEqual(["moved"]);
    expect(diffs[0]?.before).toBe("0/1/0/0");
    expect(diffs[0]?.after).toBe("0/1/1/0");
  });

  it("should report a move between same-tag siblings at different depths", () => {
    const before = "<body><div><p/></div><div><div></div></div></body>";
    const after = "<body><div></div><div><div><p/></div></div></body>";
    const diffs = diffStructure(before, after, byTag("p"));
    expect(kinds(diffs)).toEqual(["moved"]);
    expect(diffs[0]?.before).toBe("0/1/0/0");
    expect(diffs[0]?.after).toBe("0/1/1/0/0");
  });

  it("should report a move to a cousin with the same tag chain and sibling index", () => {
    const before = "<body><div><span><p/></span></div><div><span></span></div></body>";
    const after = "<body><div><span></span></div><div><span><p/></span></div></body>";
    const diffs = diffStructure(before, after, byTag("p"));
    expect(kinds(diffs)).toEqual(["moved"]);
    expect(diffs[0]?.before).toBe("0/1/0/0/0");
    expect(diffs[0]?.after).toBe("0/1/1/0/0");
  });

  it("should suppress the move report when allowMove is set", () => {
    const before =
      "<body><article>" +
      '<p data-hr-id="c">one</p><p data-hr-id="d">two</p>' +
      "</article></body>";
    const after =
      "<body><article>" +
      '<p data-hr-id="d">two</p><p data-hr-id="c">one</p>' +
      "</article></body>";
    const options: DiffStructureOptions = { allowMove: true };
    expect(diffStructure(before, after, byAttribute("data-hr-id", "c"), options)).toEqual([]);
  });

  it("should flag a text/comment reorder inside one element", () => {
    const before = "<body><p>x<!--c--></p></body>";
    const after = "<body><p><!--c-->x</p></body>";
    expect(kinds(diffStructure(before, after))).toEqual(["child-order"]);
  });

  it("should flag a comment/element reorder inside one element", () => {
    const before = "<body><p><!--c--><b>i</b></p></body>";
    const after = "<body><p><b>i</b><!--c--></p></body>";
    expect(kinds(diffStructure(before, after))).toContain("child-order");
  });

  it("should flag two text runs swapped around a comment", () => {
    const before = "<body><p>x<!--c-->y</p></body>";
    const after = "<body><p>y<!--c-->x</p></body>";
    expect(kinds(diffStructure(before, after))).toContain("own-text");
  });

  it("should flag text mass shifted across a comment boundary", () => {
    // Concatenated own-text is "axy" in both; the ordered text-node list differs.
    const before = "<body><p>ax<!--c-->y</p></body>";
    const after = "<body><p>a<!--c-->xy</p></body>";
    const diffs = diffStructure(before, after);
    expect(kinds(diffs)).toEqual(["own-text"]);
    expect(diffs[0]?.before).toBe('["ax","y"]');
    expect(diffs[0]?.after).toBe('["a","xy"]');
  });

  it("should not flag a tag swap as a child-order change (order is kind-level)", () => {
    const before = "<body><p><b>1</b><i>2</i></p></body>";
    const after = "<body><p><i>2</i><b>1</b></p></body>";
    // Kind order is E,E in both — the swap still shows as aligned tag diffs.
    expect(kinds(diffStructure(before, after))).not.toContain("child-order");
    expect(kinds(diffStructure(before, after))).toContain("tag");
  });

  it("should not count the edited element in its parent's child order", () => {
    const before = "<body><article><p>x</p></article><footer></footer></body>";
    const after = "<body><article></article><footer><p>x</p></footer></body>";
    // The <p> moved — but if it is the located edit, the parent's order signal
    // must skip it, so the only report is `moved`.
    const diffs = diffStructure(before, after, byTag("p"));
    expect(kinds(diffs)).toEqual(["moved"]);
  });

  it("should not crash on a wide flat document (children are never spread into a call)", () => {
    const html = `<body>${"<b>x</b>".repeat(200_000)}</body>`;
    const stats: DiffStructureStats = { nodesVisited: 0, chainsCreated: 0, chainStringsBuilt: 0 };
    expect(diffStructure(html, html, undefined, { stats })).toEqual([]);
    expect(stats.nodesVisited).toBeGreaterThan(200_000);
    // 200k sibling <b> elements share ONE interned ancestor chain.
    expect(stats.chainsCreated).toBeLessThan(20);
    // Identical documents report no diffs, so no ancestor string is ever built.
    expect(stats.chainStringsBuilt).toBe(0);
  });

  it("should not copy ancestor chains per node on a deep document", () => {
    const deep = nestedTagHtml("div", 20_000);
    const stats: DiffStructureStats = { nodesVisited: 0, chainsCreated: 0, chainStringsBuilt: 0 };
    expect(diffStructure(deep, deep, undefined, { stats })).toEqual([]);
    expect(stats.nodesVisited).toBeGreaterThanOrEqual(20_000);
    // Each level interns at most one chain object — never an O(depth) copy per node.
    expect(stats.chainsCreated).toBeLessThanOrEqual(stats.nodesVisited);
    expect(stats.chainStringsBuilt).toBe(0);
  });

  it("should throw CheckerInternalError on a node wider than the children bound", () => {
    // Exactly at the bound passes; one more child crosses it. Injected small
    // limits prove the same boundary as the 5,000,000 production default.
    const limits = { maxChildren: 1_000 };
    const at = `<body>${"<b>x</b>".repeat(1_000)}</body>`;
    const over = `<body>${"<b>x</b>".repeat(1_001)}</body>`;
    expect(diffStructure(at, at, undefined, { limits })).toEqual([]);
    const call = (): StructureDiff[] => diffStructure(over, over, undefined, { limits });
    expect(call).toThrowError(CheckerInternalError);
    expect(call).toThrowError("a node lists 1001 children — above the 1000 bound");
  });

  it("should throw CheckerInternalError past the visited-node bound", () => {
    // html, head and body account for 3 visited nodes and each <b>x</b> adds an
    // element plus a text node — so the two documents land exactly on and just
    // over the cap while every node stays under the children bound.
    const limits = { maxVisited: 1_000 };
    const at = `<body>${"<b>x</b>".repeat(498)}<!--c--></body>`;
    const over = `<body>${"<b>x</b>".repeat(499)}</body>`;
    expect(diffStructure(at, at, undefined, { limits })).toEqual([]);
    const call = (): StructureDiff[] => diffStructure(over, over, undefined, { limits });
    expect(call).toThrowError(CheckerInternalError);
    expect(call).toThrowError("diffStructure visited more than 1000 nodes — refusing to continue");
  });
});

// A minimal structural fake — the same shape happy-dom and real DOM nodes satisfy.
const text = (value: string): DomNodeLike => ({
  nodeType: 3,
  nodeValue: value,
  childNodes: [],
});

const el = (
  tag: string,
  children: DomNodeLike[],
  attrs: Record<string, string> = {},
): DomNodeLike => ({
  nodeType: 1,
  tagName: tag.toUpperCase(),
  getAttribute: (name: string) => attrs[name] ?? null,
  attributes: Object.entries(attrs).map(([name, value]) => ({ name, value })),
  childNodes: children,
});

const root = (children: DomNodeLike[]): DomContainerLike => ({ childNodes: children });

// parse5's default tree adapter carries no numeric nodeType — map it onto DomNodeLike.
// Iterative on purpose: a recursive walk overflows the call stack on the 20k-deep
// corpus entries.
const p5Children = (
  node: DefaultTreeAdapterTypes.Node,
): readonly DefaultTreeAdapterTypes.Node[] => {
  if ("content" in node) return node.content.childNodes;
  if ("childNodes" in node) return node.childNodes;
  return [];
};

const domOf = (rootNode: DefaultTreeAdapterTypes.Node): DomNodeLike => {
  type MutableDom = DomNodeLike & { childNodes: DomNodeLike[] };
  const wrapped = new Map<DefaultTreeAdapterTypes.Node, MutableDom>();
  const order: DefaultTreeAdapterTypes.Node[] = [];
  const stack: DefaultTreeAdapterTypes.Node[] = [rootNode];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) break;
    order.push(node);
    const kids = p5Children(node);
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      const kid = kids[i];
      if (kid !== undefined) stack.push(kid);
    }
  }
  for (const node of order) {
    const wrap: MutableDom =
      "tagName" in node
        ? { nodeType: 1, tagName: node.tagName, attrs: node.attrs, childNodes: [] }
        : "value" in node
          ? { nodeType: 3, nodeValue: node.value, childNodes: [] }
          : { nodeType: 8, childNodes: [] };
    wrapped.set(node, wrap);
  }
  for (const node of order) {
    const parent = wrapped.get(node);
    for (const child of p5Children(node)) {
      const wrappedChild = wrapped.get(child);
      if (parent !== undefined && wrappedChild !== undefined) parent.childNodes.push(wrappedChild);
    }
  }
  const result = wrapped.get(rootNode);
  if (result === undefined) throw new Error("unreachable: the root was never wrapped");
  return result;
};

/** Parses `html` as a fragment and wraps it in the structural shape the checker walks. */
const fragmentOf = (html: string): DomContainerLike => ({
  childNodes: parseFragment(html).childNodes.map(domOf),
});

/** Every text node under the container, in document order — iterative like the checker. */
const textsIn = (container: DomContainerLike): string[] => {
  const out: string[] = [];
  const stack = [...container.childNodes].reverse();
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) break;
    if (node.nodeType === 3) out.push(node.nodeValue ?? "");
    if (node.childNodes !== undefined) {
      const kids = [...node.childNodes];
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        const kid = kids[i];
        if (kid !== undefined) stack.push(kid);
      }
    }
  }
  return out;
};

describe("assertNoElementsFromData", () => {
  it("should pass when the container holds only safe elements and the expected texts", () => {
    const container = root([el("p", [text("hello "), el("b", [text("world")])])]);
    expect(() => {
      assertNoElementsFromData(container, ["hello ", "world"]);
    }).not.toThrow();
  });

  it.each([
    "img",
    "script",
    "svg",
    "iframe",
    "object",
    "embed",
    "form",
    "style",
    "link",
    "meta",
    "base",
    "math",
    "annotation-xml",
    "video",
    "audio",
    "source",
    "details",
    "marquee",
    "noscript",
  ])("should fail when a <%s> element appears in the rendered data", (tag) => {
    const container = root([el("p", [text("safe")]), el(tag, [text("payload")])]);
    expect(() => {
      assertNoElementsFromData(container, ["safe", "payload"]);
    }).toThrow(new RegExp(`dangerous <${tag}>`, "u"));
  });

  it("should fail on a deeply nested dangerous element, not just a top-level one", () => {
    const container = root([el("div", [el("div", [el("div", [el("img", [])])])])]);
    expect(() => {
      assertNoElementsFromData(container, []);
    }).toThrow(/dangerous <img>/u);
  });

  it.each([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    " javascript:alert(1)",
    "java\tscript:x",
    "vbscript:x",
    "data:text/html,<b>x</b>",
    "javascript&#58;x",
    "&#106;avascript:x",
    "javascript&#x3a;x",
    "java&Tab;script:x",
    "data&colon;text/html,x",
  ])("should fail when <a> carries the dangerous-scheme href %s", (href) => {
    const container = root([el("a", [text("click")], { href })]);
    expect(() => {
      assertNoElementsFromData(container, ["click"]);
    }).toThrow(/dangerous-scheme href/u);
  });

  it.each([
    ["formaction", "javascript:alert(1)"],
    ["src", "data:text/html,<b>x</b>"],
    ["src", "vbscript:x"],
    ["action", "javascript:x"],
    ["xlink:href", "javascript:alert(1)"],
  ])("should fail on the %s attribute carrying %s", (name, value) => {
    const container = root([el("button", [text("go")], { [name]: value })]);
    expect(() => {
      assertNoElementsFromData(container, ["go"]);
    }).toThrow(new RegExp(`dangerous-scheme ${name}`, "u"));
  });

  it("should fail on a srcdoc attribute", () => {
    const container = root([el("div", [text("x")], { srcdoc: "<script>alert(1)</script>" })]);
    expect(() => {
      assertNoElementsFromData(container, ["x"]);
    }).toThrow(/srcdoc/u);
  });

  it.each(["onmouseover", "onclick", "ontoggle", "OnError", "ONLOAD"])(
    "should fail on a benign element carrying the handler attribute %s",
    (name) => {
      const container = root([el("b", [text("safe")], { [name]: "x" })]);
      expect(() => {
        assertNoElementsFromData(container, ["safe"]);
      }).toThrow(/handler attribute/u);
    },
  );

  it("should fail on the reviewer's handler-attribute probes through real parses", () => {
    expect(() => {
      assertNoElementsFromData(fragmentOf("<b onmouseover=x>t</b>"), ["t"]);
    }).toThrow(/handler attribute/u);
    expect(() => {
      assertNoElementsFromData(fragmentOf("<p onclick=x>t</p>"), ["t"]);
    }).toThrow(/handler attribute/u);
    expect(() => {
      assertNoElementsFromData(fragmentOf("<details open ontoggle=alert(1)>x</details>"), []);
    }).toThrow(/data rendered as/u);
    expect(() => {
      assertNoElementsFromData(fragmentOf("<video><source onerror=alert(1)></video>"), []);
    }).toThrow(/data rendered as/u);
  });

  it("should pass an <a> with a benign href", () => {
    const container = root([el("a", [text("link")], { href: "https://example.com/" })]);
    expect(() => {
      assertNoElementsFromData(container, ["link"]);
    }).not.toThrow();
  });

  it("should fail when the rendered text differs from the expected data", () => {
    const container = root([el("p", [text("tampered")])]);
    expect(() => {
      assertNoElementsFromData(container, ["expected"]);
    }).toThrow(/mismatch/u);
  });

  it("should fail when a text node is missing or extra", () => {
    const container = root([el("p", [text("a"), text("b")])]);
    expect(() => {
      assertNoElementsFromData(container, ["a"]);
    }).toThrow(/count/u);
    expect(() => {
      assertNoElementsFromData(container, ["a", "b", "c"]);
    }).toThrow(/count/u);
  });

  it("should count whitespace-only text nodes like any other", () => {
    const container = root([text(" "), el("p", [text("x")])]);
    expect(() => {
      assertNoElementsFromData(container, [" ", "x"]);
    }).not.toThrow();
    expect(() => {
      assertNoElementsFromData(container, ["x"]);
    }).toThrow(/count/u);
  });

  it("should not crash on an element with hundreds of thousands of children", () => {
    const children = Array.from({ length: 500_000 }, () => el("b", [text("x")]));
    const container = root([el("div", children)]);
    expect(() => {
      assertNoElementsFromData(
        container,
        children.map(() => "x"),
      );
    }).not.toThrow();
  });

  it("should flag a doubled attr prefix (name='xlink:href', prefix='xlink')", () => {
    const node: DomNodeLike = {
      nodeType: 1,
      tagName: "A",
      attributes: [{ name: "xlink:href", value: "javascript:alert(1)", prefix: "xlink" }],
      childNodes: [text("x")],
    };
    expect(() => {
      assertNoElementsFromData(root([node]), ["x"]);
    }).toThrow(/dangerous-scheme/u);
  });

  it("should throw CheckerInternalError when an element hides its attribute list", () => {
    // A container exposing only getAttribute cannot be checked for on* handlers —
    // silence would pass payloads like <b onmouseover=x>.
    const node: DomNodeLike = {
      nodeType: 1,
      tagName: "B",
      getAttribute: () => null,
      childNodes: [text("x")],
    };
    expect(() => {
      assertNoElementsFromData(root([node]), ["x"]);
    }).toThrow(CheckerInternalError);
  });

  it("should rethrow internal crashes as CheckerInternalError, never as a violation", () => {
    // A structurally broken container (childNodes that is not iterable) must surface
    // as an internal error — a generic throw could be mistaken for a caught violation.
    const broken: DomNodeLike = {
      nodeType: 1,
      tagName: "DIV",
      attributes: [],
      childNodes: 42 as unknown as DomNodeLike[],
    };
    let caught: unknown;
    try {
      assertNoElementsFromData(root([broken]), []);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CheckerInternalError);
    expect((caught as Error).message).not.toMatch(/data rendered as/u);
  });

  it("should throw CheckerInternalError on a self-referencing childNodes", () => {
    const a: DomNodeLike = { nodeType: 1, tagName: "B", attributes: [], childNodes: [] };
    (a as { childNodes: unknown }).childNodes = [a];
    expect(() => {
      assertNoElementsFromData(root([a]), []);
    }).toThrow(CheckerInternalError);
  });

  it("should throw CheckerInternalError on a two-node childNodes cycle", () => {
    const a: DomNodeLike = { nodeType: 1, tagName: "B", attributes: [], childNodes: [] };
    const b: DomNodeLike = { nodeType: 1, tagName: "I", attributes: [], childNodes: [] };
    (a as { childNodes: unknown }).childNodes = [b];
    (b as { childNodes: unknown }).childNodes = [a];
    expect(() => {
      assertNoElementsFromData(root([a]), []);
    }).toThrow(CheckerInternalError);
  });

  it("should throw CheckerInternalError on a node aliased under two parents", () => {
    // A DAG, not a cycle — the same node object listed by two parents is
    // revisited, and the revisit guard must reject it like a cycle.
    const shared = el("b", [text("x")]);
    const container = root([el("div", [shared]), el("div", [shared])]);
    const call = (): void => {
      assertNoElementsFromData(container, []);
    };
    expect(call).toThrowError(CheckerInternalError);
    expect(call).toThrowError("container revisited a node — childNodes is cyclic or aliased");
  });

  it("should throw CheckerInternalError on an infinite childNodes generator", () => {
    // An unbounded source is stopped by the children bound, not by exhaustion:
    // the generator must be read exactly maxChildren + 1 times, counted
    // structurally. Injected small limits prove the same boundary as the
    // 5,000,000 production default.
    const limits = { maxChildren: 1_000 };
    let reads = 0;
    const forever: DomNodeLike = {
      nodeType: 1,
      tagName: "DIV",
      attributes: [],
      childNodes: {
        [Symbol.iterator]: function* () {
          for (;;) {
            reads += 1;
            yield el("b", [text("x")]);
          }
        },
      },
    };
    let caught: unknown;
    try {
      assertNoElementsFromData(root([forever]), [], limits);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CheckerInternalError);
    expect((caught as Error).message).toBe(
      "a <div> node lists more than 1000 children — refusing to continue",
    );
    expect(reads).toBe(1_001);
  });

  it("should throw CheckerInternalError on a container wider than the node cap", () => {
    // Exactly at the bound passes; one extra child trips it — structural, no clock.
    const limits = { maxChildren: 1_000 };
    const containerOf = (count: number): DomContainerLike => ({
      childNodes: (function* () {
        for (let i = 0; i < count; i += 1) yield el("b", [text("x")]);
      })(),
    });
    expect(() => {
      assertNoElementsFromData(
        containerOf(1_000),
        Array.from({ length: 1_000 }, () => "x"),
        limits,
      );
    }).not.toThrow();
    const call = (): void => {
      assertNoElementsFromData(containerOf(1_001), [], limits);
    };
    expect(call).toThrowError(CheckerInternalError);
    expect(call).toThrowError("the container lists more than 1000 children — refusing to continue");
  });

  it("should throw CheckerInternalError past the visited-node cap", () => {
    // Every node's child count stays under the children bound — only the
    // visited cap can stop the walk. 10 divs × 99 children visits exactly the
    // 1,000-node bound (passes); 10 × 100 visits 1,010 and trips it.
    const limits = { maxVisited: 1_000 };
    const wide = (childrenPerDiv: number): DomContainerLike => ({
      childNodes: (function* () {
        for (let i = 0; i < 10; i += 1) {
          yield {
            nodeType: 1,
            tagName: "DIV",
            attributes: [],
            childNodes: (function* () {
              for (let j = 0; j < childrenPerDiv; j += 1) yield el("b", []);
            })(),
          };
        }
      })(),
    });
    expect(() => {
      assertNoElementsFromData(wide(99), [], limits);
    }).not.toThrow();
    const call = (): void => {
      assertNoElementsFromData(wide(100), [], limits);
    };
    expect(call).toThrowError(CheckerInternalError);
    expect(call).toThrowError("container exceeds 1000 visited nodes — refusing to continue");
  });
});

// The cap self-tests above inject small limits; the shipped defaults must stay
// exactly 5,000,000 — asserted on the exported constants, not on a 5M-node input.
describe("walk caps", () => {
  it("should keep the production defaults at 5,000,000", () => {
    expect(DEFAULT_MAX_VISITED_NODES).toBe(5_000_000);
    expect(DEFAULT_MAX_CHILDREN_READ).toBe(5_000_000);
  });

  // A bound may only shrink: anything that would disable (0, Infinity, NaN) or
  // widen (> default) the cap — or that is not an integer at all — throws
  // CheckerInternalError at entry, before a single node is read.
  const hostileLimits = [
    ["zero", 0, "0"],
    ["negative", -7, "-7"],
    ["non-integer", 1.5, "1.5"],
    ["NaN", Number.NaN, "NaN"],
    ["Infinity", Number.POSITIVE_INFINITY, "Infinity"],
    ["-Infinity", Number.NEGATIVE_INFINITY, "-Infinity"],
    ["a string", "3", '"3"'],
    ["a boolean", true, "true"],
    ["null", null, "null"],
    ["above the default", 5_000_001, "5000001"],
  ] as const;

  const safeContainer = (): DomContainerLike => root([el("b", [text("x")])]);
  const safeDoc = "<body><p>x</p></body>";

  /** Builds a limits object holding a hostile value — bypasses the type, like a JS caller would. */
  const limitsOf = (field: "maxVisited" | "maxChildren", value: unknown): WalkLimits => ({
    [field]: value as number,
  });

  it.each(hostileLimits)(
    "should reject assertNoElementsFromData limits { maxVisited: %s }",
    (_label, value, shown) => {
      const call = (): void => {
        assertNoElementsFromData(safeContainer(), ["x"], limitsOf("maxVisited", value));
      };
      expect(call).toThrowError(CheckerInternalError);
      expect(call).toThrowError(
        `limits.maxVisited must be an integer between 1 and 5000000 — got ${shown}`,
      );
    },
  );

  it.each(hostileLimits)(
    "should reject assertNoElementsFromData limits { maxChildren: %s }",
    (_label, value, shown) => {
      const call = (): void => {
        assertNoElementsFromData(safeContainer(), ["x"], limitsOf("maxChildren", value));
      };
      expect(call).toThrowError(CheckerInternalError);
      expect(call).toThrowError(
        `limits.maxChildren must be an integer between 1 and 5000000 — got ${shown}`,
      );
    },
  );

  it.each(hostileLimits)(
    "should reject diffStructure limits { maxVisited: %s }",
    (_label, value, shown) => {
      const options = { limits: limitsOf("maxVisited", value) };
      const call = (): StructureDiff[] => diffStructure(safeDoc, safeDoc, undefined, options);
      expect(call).toThrowError(CheckerInternalError);
      expect(call).toThrowError(
        `limits.maxVisited must be an integer between 1 and 5000000 — got ${shown}`,
      );
    },
  );

  it.each(hostileLimits)(
    "should reject diffStructure limits { maxChildren: %s }",
    (_label, value, shown) => {
      const options = { limits: limitsOf("maxChildren", value) };
      const call = (): StructureDiff[] => diffStructure(safeDoc, safeDoc, undefined, options);
      expect(call).toThrowError(CheckerInternalError);
      expect(call).toThrowError(
        `limits.maxChildren must be an integer between 1 and 5000000 — got ${shown}`,
      );
    },
  );

  // A limits object whose property READ itself fails — a hostile getter or a
  // Proxy get trap — must surface as CheckerInternalError too, never a raw
  // escape, and before a single node is walked.
  const unreadableLimits: [
    label: string,
    make: (field: "maxVisited" | "maxChildren") => WalkLimits,
  ][] = [
    [
      "a throwing getter",
      (field): WalkLimits => {
        const limits: WalkLimits = {};
        Object.defineProperty(limits, field, {
          get() {
            throw new Error("boom");
          },
        });
        return limits;
      },
    ],
    [
      "a Proxy with a throwing get trap",
      (): WalkLimits => {
        const target: WalkLimits = {};
        return new Proxy(target, {
          get() {
            throw new Error("boom");
          },
        });
      },
    ],
  ];

  const unreadableCases = unreadableLimits.flatMap(([label, make]) =>
    (["maxVisited", "maxChildren"] as const).map((field) => [label, field, make] as const),
  );

  it.each(unreadableCases)(
    "should wrap %s on assertNoElementsFromData limits.%s as CheckerInternalError",
    (_label, field, makeLimits) => {
      // Zero childNodes iterations — the read failure must precede the walk.
      let reads = 0;
      const counting: DomContainerLike = {
        childNodes: {
          [Symbol.iterator]: () => {
            reads += 1;
            return [][Symbol.iterator]();
          },
        },
      };
      const call = (): void => {
        assertNoElementsFromData(counting, [], makeLimits(field));
      };
      expect(call).toThrowError(CheckerInternalError);
      expect(call).toThrowError("limits could not be read: boom");
      expect(reads).toBe(0);
    },
  );

  it.each(unreadableCases)(
    "should wrap %s on diffStructure limits.%s as CheckerInternalError",
    (_label, field, makeLimits) => {
      // Zero locator calls — the read failure must precede the walk.
      let walked = 0;
      const locator = (): boolean => {
        walked += 1;
        return false;
      };
      const call = (): StructureDiff[] =>
        diffStructure(safeDoc, safeDoc, locator, { limits: makeLimits(field) });
      expect(call).toThrowError(CheckerInternalError);
      expect(call).toThrowError("limits could not be read: boom");
      expect(walked).toBe(0);
    },
  );

  it.each(["maxVisited", "maxChildren"] as const)(
    "should accept limits.%s equal to the default and reject default + 1",
    (field) => {
      const defaults = {
        maxVisited: DEFAULT_MAX_VISITED_NODES,
        maxChildren: DEFAULT_MAX_CHILDREN_READ,
      };
      const at: WalkLimits = { [field]: defaults[field] };
      const over: WalkLimits = { [field]: defaults[field] + 1 };
      expect(() => {
        assertNoElementsFromData(safeContainer(), ["x"], at);
      }).not.toThrow();
      expect(() => {
        assertNoElementsFromData(safeContainer(), ["x"], over);
      }).toThrowError(CheckerInternalError);
      expect(diffStructure(safeDoc, safeDoc, undefined, { limits: at })).toEqual([]);
      expect(() => {
        diffStructure(safeDoc, safeDoc, undefined, { limits: over });
      }).toThrowError(CheckerInternalError);
    },
  );

  it("should treat an omitted limits object like the defaults", () => {
    expect(() => {
      assertNoElementsFromData(safeContainer(), ["x"], {});
    }).not.toThrow();
    expect(diffStructure(safeDoc, safeDoc, undefined, { limits: {} })).toEqual([]);
  });
});

// The same discipline holds one level up: caller-supplied OPTION objects are
// snapshotted once at entry inside a single guard — a hostile getter or Proxy
// surfaces as CheckerInternalError, never a raw escape, before any walk runs.
describe("checker entry guards", () => {
  const doc = "<body><p>x</p></body>";

  const optionsWithGetter = (field: string): DiffStructureOptions => {
    const options: DiffStructureOptions = {};
    Object.defineProperty(options, field, {
      get() {
        throw new Error("boom");
      },
    });
    return options;
  };

  const unreadableOptions: [label: string, make: () => DiffStructureOptions][] = [
    [
      "a throwing-get Proxy as options",
      () => {
        const target: DiffStructureOptions = {};
        return new Proxy(target, {
          get() {
            throw new Error("boom");
          },
        });
      },
    ],
    ["a throwing getter on options.limits", () => optionsWithGetter("limits")],
    ["a throwing getter on options.stats", () => optionsWithGetter("stats")],
    ["a throwing getter on options.allowMove", () => optionsWithGetter("allowMove")],
  ];

  it.each(unreadableOptions)(
    "should wrap %s on diffStructure as CheckerInternalError before any walk",
    (_label, make) => {
      let walked = 0;
      const locator = (): boolean => {
        walked += 1;
        return false;
      };
      const call = (): StructureDiff[] => diffStructure(doc, doc, locator, make());
      expect(call).toThrowError(CheckerInternalError);
      expect(call).toThrowError("options could not be read: boom");
      expect(walked).toBe(0);
    },
  );

  it("should reject a non-boolean options.allowMove", () => {
    const options: DiffStructureOptions = {};
    Reflect.set(options, "allowMove", "yes");
    let walked = 0;
    const locator = (): boolean => {
      walked += 1;
      return false;
    };
    const call = (): StructureDiff[] => diffStructure(doc, doc, locator, options);
    expect(call).toThrowError(CheckerInternalError);
    expect(call).toThrowError('options.allowMove must be a boolean — got "yes"');
    expect(walked).toBe(0);
  });

  it("should reject a non-object options.stats", () => {
    const options: DiffStructureOptions = {};
    Reflect.set(options, "stats", "x");
    let walked = 0;
    const locator = (): boolean => {
      walked += 1;
      return false;
    };
    const call = (): StructureDiff[] => diffStructure(doc, doc, locator, options);
    expect(call).toThrowError(CheckerInternalError);
    expect(call).toThrowError('options.stats must be an object — got "x"');
    expect(walked).toBe(0);
  });

  it.each([
    [
      "a frozen stats object",
      (): DiffStructureStats =>
        Object.freeze({ nodesVisited: 0, chainsCreated: 0, chainStringsBuilt: 0 }),
    ],
    [
      "a stats Proxy that throws on set",
      (): DiffStructureStats =>
        new Proxy(
          { nodesVisited: 0, chainsCreated: 0, chainStringsBuilt: 0 },
          {
            set() {
              throw new Error("boom");
            },
          },
        ),
    ],
  ])("should wrap the stats write-back on %s as CheckerInternalError", (_label, makeStats) => {
    // The write-back happens at the END, after both collects — the walks
    // legitimately ran, so the locator WAS called; only the raw escape is
    // what must not happen.
    let walked = 0;
    const locator = (): boolean => {
      walked += 1;
      return false;
    };
    const call = (): StructureDiff[] => diffStructure(doc, doc, locator, { stats: makeStats() });
    expect(call).toThrowError(CheckerInternalError);
    expect(call).toThrowError("options.stats could not be written");
    expect(walked).toBeGreaterThan(0);
  });

  it("should read options.allowMove exactly once, at entry (no TOCTOU re-read)", () => {
    // A getter that throws on its SECOND read proves the field is snapshotted
    // once: the late read the old code did after the walks no longer exists.
    let reads = 0;
    let walked = 0;
    const options: DiffStructureOptions = {};
    Object.defineProperty(options, "allowMove", {
      get() {
        reads += 1;
        if (reads > 1) throw new Error("boom");
        return false;
      },
    });
    const locator = (): boolean => {
      walked += 1;
      return false;
    };
    expect(() => {
      diffStructure(doc, doc, locator, options);
    }).not.toThrow();
    expect(reads).toBe(1);
    expect(walked).toBeGreaterThan(0);
  });

  it("should let a throwing edited locator propagate as the caller's own error", () => {
    // The locator is the caller's own function — its failure is not a checker
    // defect, so it is deliberately NOT wrapped in CheckerInternalError, and the
    // ORIGINAL object comes back (boxed internally, unboxed at the boundary).
    const callerBug = new Error("caller bug");
    let caught: unknown;
    try {
      diffStructure(doc, doc, () => {
        throw callerBug;
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(callerBug);
    expect(caught).not.toBeInstanceOf(CheckerInternalError);
  });

  it("should wrap a hostile expectedTexts read as CheckerInternalError", () => {
    // expectedTexts is read inside walkContainer's crash wrapper — a Proxy
    // whose `length` get throws surfaces as the internal crash, not a raw Error.
    const hostileTexts = new Proxy([] as string[], {
      get() {
        throw new Error("boom");
      },
    });
    const call = (): void => {
      assertNoElementsFromData(root([el("b", [text("x")])]), hostileTexts);
    };
    expect(call).toThrowError(CheckerInternalError);
    expect(call).toThrowError("assertNoElementsFromData failed internally");
  });
});

// The guarantee is structural, not per-read: each public checker runs inside
// ONE outermost guard. Deliberate judgments (ViolationError) and internal
// diagnostics (CheckerInternalError) rethrow unchanged; a boxed caller error
// unboxes untouched; anything else — a bug, a hostile value, an engine
// exception — becomes CheckerInternalError. No caught or caller-supplied value
// is ever stringified outside a never-throwing renderer.
describe("no raw error escapes a checker", () => {
  const doc = "<body><p>x</p></body>";
  const container = (): DomContainerLike => root([el("b", [text("x")])]);

  // A value no stringification survives — every interpolation of a rejected or
  // caught value must degrade to <unprintable> instead of rethrowing.
  const unprintableValues: [label: string, make: () => unknown][] = [
    [
      "a hostile toString",
      () => ({
        toString() {
          throw new Error("hostile toString");
        },
      }),
    ],
    [
      "a hostile Symbol.toPrimitive",
      () => ({
        [Symbol.toPrimitive]() {
          throw new Error("hostile toPrimitive");
        },
      }),
    ],
    [
      "hostile toString AND valueOf",
      () => ({
        toString() {
          throw new Error("hostile toString");
        },
        valueOf() {
          throw new Error("hostile valueOf");
        },
      }),
    ],
  ];

  it.each(unprintableValues)(
    "should wrap %s used as a limits bound — both checkers",
    (_label, make) => {
      for (const field of ["maxVisited", "maxChildren"] as const) {
        const limits = { [field]: make() as number };
        const callDom = (): void => {
          assertNoElementsFromData(container(), ["x"], limits);
        };
        expect(callDom).toThrowError(CheckerInternalError);
        expect(callDom).toThrowError(
          `limits.${field} must be an integer between 1 and 5000000 — got <unprintable>`,
        );
        const callDiff = (): StructureDiff[] => diffStructure(doc, doc, undefined, { limits });
        expect(callDiff).toThrowError(CheckerInternalError);
        expect(callDiff).toThrowError(
          `limits.${field} must be an integer between 1 and 5000000 — got <unprintable>`,
        );
      }
    },
  );

  it.each(unprintableValues)("should wrap %s used as options.allowMove", (_label, make) => {
    const options: DiffStructureOptions = {};
    Reflect.set(options, "allowMove", make());
    const call = (): StructureDiff[] => diffStructure(doc, doc, undefined, options);
    expect(call).toThrowError(CheckerInternalError);
    expect(call).toThrowError("options.allowMove must be a boolean — got <unprintable>");
  });

  it.each(unprintableValues)(
    "should accept %s used as options.stats — it is never stringified",
    (_label, make) => {
      // An unprintable object is still a valid stats target: counters write
      // onto it plainly and the run completes.
      const options: DiffStructureOptions = {};
      Reflect.set(options, "stats", make());
      expect(() => {
        diffStructure(doc, doc, undefined, options);
      }).not.toThrow();
    },
  );

  it.each(unprintableValues)(
    "should ignore %s used as the limits object itself — only its fields are read",
    (_label, make) => {
      const limits = make() as WalkLimits;
      expect(() => {
        assertNoElementsFromData(container(), ["x"], limits);
      }).not.toThrow();
      expect(diffStructure(doc, doc, undefined, { limits })).toEqual([]);
    },
  );

  const hostileThrown = (): unknown => ({
    toString() {
      throw new Error("unprintable thrown value");
    },
  });

  it.each(["maxVisited", "maxChildren"] as const)(
    "should wrap a limits.%s getter throwing a hostile non-Error — both checkers",
    (field) => {
      const limits: WalkLimits = {};
      Object.defineProperty(limits, field, {
        get() {
          throw hostileThrown();
        },
      });
      const callDom = (): void => {
        assertNoElementsFromData(container(), ["x"], limits);
      };
      expect(callDom).toThrowError(CheckerInternalError);
      expect(callDom).toThrowError("limits could not be read: <unprintable>");
      const callDiff = (): StructureDiff[] => diffStructure(doc, doc, undefined, { limits });
      expect(callDiff).toThrowError(CheckerInternalError);
      expect(callDiff).toThrowError("limits could not be read: <unprintable>");
    },
  );

  it("should wrap an options getter throwing a hostile non-Error", () => {
    const options: DiffStructureOptions = {};
    Object.defineProperty(options, "allowMove", {
      get() {
        throw hostileThrown();
      },
    });
    const call = (): StructureDiff[] => diffStructure(doc, doc, undefined, options);
    expect(call).toThrowError(CheckerInternalError);
    expect(call).toThrowError("options could not be read: <unprintable>");
  });

  it("should wrap a thrown Error whose message getter throws", () => {
    const hostileError = new Error("hidden");
    Object.defineProperty(hostileError, "message", {
      get() {
        throw new Error("hostile message getter");
      },
    });
    const limits: WalkLimits = {};
    Object.defineProperty(limits, "maxVisited", {
      get() {
        throw hostileError;
      },
    });
    const callDom = (): void => {
      assertNoElementsFromData(container(), ["x"], limits);
    };
    expect(callDom).toThrowError(CheckerInternalError);
    expect(callDom).toThrowError("limits could not be read: <unprintable>");
    const options: DiffStructureOptions = {};
    Object.defineProperty(options, "stats", {
      get() {
        throw hostileError;
      },
    });
    const callDiff = (): StructureDiff[] => diffStructure(doc, doc, undefined, options);
    expect(callDiff).toThrowError(CheckerInternalError);
    expect(callDiff).toThrowError("options could not be read: <unprintable>");
  });

  it("should reject an array as options.stats", () => {
    const options: DiffStructureOptions = {};
    Reflect.set(options, "stats", [1, 2]);
    const call = (): StructureDiff[] => diffStructure(doc, doc, undefined, options);
    expect(call).toThrowError(CheckerInternalError);
    expect(call).toThrowError("options.stats must be an object — got an array");
  });

  it.each([
    [
      "a Proxy extra array with a throwing get",
      () =>
        new Proxy([] as string[], {
          get() {
            throw new Error("boom");
          },
        }),
    ],
    ["a non-iterable extra", () => 42 as unknown as readonly string[]],
  ])("should wrap %s on assertNoHostPaths as CheckerInternalError", (_label, makeExtra) => {
    const call = (): void => {
      assertNoHostPaths("clean output", makeExtra());
    };
    expect(call).toThrowError(CheckerInternalError);
    expect(call).toThrowError("assertNoHostPaths failed internally");
  });

  it("should never leak a raw error for arbitrary hostile inputs (property)", () => {
    const callerBug = new Error("caller sentinel");
    // Hostile values are built INSIDE the predicate from a kind index — putting
    // a trap-throwing Proxy in an arbitrary would let fast-check's clone probe
    // touch the traps before the checker ever sees the value.
    const makeHostile = (kind: number): unknown => {
      switch (kind) {
        case 0:
          return {
            toString() {
              throw new Error("hostile toString");
            },
          };
        case 1:
          return {
            [Symbol.toPrimitive]() {
              throw new Error("hostile toPrimitive");
            },
          };
        case 2:
          return {
            valueOf() {
              throw new Error("hostile valueOf");
            },
          };
        case 3:
          return new Proxy(
            {},
            {
              get() {
                throw new Error("hostile get");
              },
            },
          );
        case 4:
          return new Proxy(
            {},
            {
              get() {
                throw new Error("hostile get");
              },
              set() {
                throw new Error("hostile set");
              },
              getPrototypeOf() {
                throw new Error("hostile getPrototypeOf");
              },
            },
          );
        default:
          return new Proxy(
            {},
            {
              has() {
                throw new Error("hostile has");
              },
              ownKeys() {
                throw new Error("hostile ownKeys");
              },
              getOwnPropertyDescriptor() {
                throw new Error("hostile getOwnPropertyDescriptor");
              },
            },
          );
      }
    };
    // Every value the checkers can receive is a "slot": either an ordinary
    // arbitrary value or the kind index of a hostile object — resolved inside
    // the predicate so no Proxy ever sits in a generated structure.
    interface Slot {
      h: boolean;
      v: unknown;
    }
    const slot: fc.Arbitrary<Slot> = fc.oneof(
      fc.anything().map((v): Slot => ({ h: false, v })),
      fc.integer({ min: 0, max: 5 }).map((kind): Slot => ({ h: true, v: kind })),
    );
    const isSlot = (spec: unknown): spec is Slot =>
      typeof spec === "object" && spec !== null && "h" in spec && "v" in spec;
    const unwrap = (s: Slot): unknown => (s.h ? makeHostile(s.v as number) : s.v);
    const resolve = (spec: unknown): unknown => {
      if (isSlot(spec)) return unwrap(spec);
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(spec as Record<string, unknown>)) {
        out[key] = resolve(inner);
      }
      return out;
    };
    const limitsRecord = fc.record({ maxVisited: slot, maxChildren: slot }, { requiredKeys: [] });
    const limitsSpec = fc.oneof(slot, limitsRecord);
    const optionsSpec = fc.oneof(
      slot,
      fc.record({ limits: limitsSpec, stats: slot, allowMove: slot }, { requiredKeys: [] }),
    );
    const locatorKind = fc.constantFrom("none", "safe", "throwing", "ambiguous");
    const dangerous = fc.boolean();

    // A thrown value is allowed to be exactly one of: the caller's own error
    // (passed through untouched), a deliberate judgment (ViolationError), or an
    // internal diagnostic (CheckerInternalError). Anything else is a leak.
    const classify = (caught: unknown): string => {
      if (caught === callerBug) return "caller";
      try {
        if (caught instanceof CheckerInternalError) return "internal";
        if (caught instanceof ViolationError) return "violation";
      } catch {
        return "unclassifiable";
      }
      return "raw";
    };
    const ALLOWED = ["return", "caller", "internal", "violation"];
    const outcomeOf = (run: () => void): string => {
      try {
        run();
        return "return";
      } catch (error) {
        return classify(error);
      }
    };

    fc.assert(
      fc.property(
        limitsSpec,
        optionsSpec,
        slot,
        slot,
        locatorKind,
        dangerous,
        (limitsSpecValue, optionsSpecValue, outputSpec, extraSpec, locator, useDangerous) => {
          const limits = resolve(limitsSpecValue) as WalkLimits;
          const options = resolve(optionsSpecValue) as DiffStructureOptions;
          const output = resolve(outputSpec) as string;
          const extra = resolve(extraSpec) as readonly string[];
          const assertOutcome = (outcome: string): void => {
            expect(ALLOWED).toContain(outcome);
          };
          assertOutcome(
            outcomeOf(() => {
              assertNoElementsFromData(
                useDangerous ? root([el("img", [])]) : container(),
                ["x"],
                limits,
              );
            }),
          );
          const edited =
            locator === "none"
              ? undefined
              : locator === "safe"
                ? () => false
                : locator === "throwing"
                  ? (): boolean => {
                      throw callerBug;
                    }
                  : byTag("p");
          assertOutcome(
            outcomeOf(() => {
              diffStructure(
                doc,
                locator === "ambiguous" ? "<body><p>a</p><p>b</p></body>" : doc,
                edited,
                options,
              );
            }),
          );
          assertOutcome(
            outcomeOf(() => {
              assertNoHostPaths(output, extra);
            }),
          );
        },
      ),
      { numRuns: 1_000, seed: 202_611_28 },
    );
  });
});

// The corpus itself is the regression matrix: every payload that parses to markup
// must be rejected, and every entry marked inert must genuinely parse inert.
describe("XSS_PAYLOADS under assertNoElementsFromData", () => {
  it.each(XSS_PAYLOADS.map((entry) => [entry.id, entry] as const))(
    "should judge %s exactly as marked",
    (_id, entry) => {
      const container = fragmentOf(entry.payload);
      if (entry.inertReason === undefined) {
        expect(() => {
          assertNoElementsFromData(container, []);
        }).toThrow(/data rendered as/u);
      } else {
        // An inert marking must be honest: the checker accepts when the texts match.
        expect(() => {
          assertNoElementsFromData(container, textsIn(container));
        }).not.toThrow();
      }
    },
  );
});
