// This layer owns `hasExecutableContent` — element-level (script/iframe/SMIL) and
// attribute-level (on*/pseudo-protocols/srcdoc/meta refresh) detection.

import { describe, expect, it } from "vitest";

import { hasExecutableContent, parseHtml } from "@hreader/core";

const hasExec = (html: string): boolean => hasExecutableContent(parseHtml(html).root);

describe("hasExecutableContent · element level", () => {
  it.each(["script", "iframe", "object", "embed", "applet", "set", "foreignObject"])(
    "should report executable when the doc contains <%s>",
    (tag) => {
      expect(hasExec(`<div><${tag}>x</${tag}></div>`)).toBe(true);
    },
  );

  it("should report executable for a script in head, not only in body", () => {
    expect(hasExec("<html><head><script>go()</script></head><body><p>x</p></body></html>")).toBe(
      true,
    );
  });
});

describe("hasExecutableContent · attribute level", () => {
  it("should report executable for on* event attributes", () => {
    expect(hasExec('<p onclick="go()">x</p>')).toBe(true);
    expect(hasExec('<svg onload="go()"></svg>')).toBe(true);
  });

  it.each([
    '<a href="javascript:go()">x</a>',
    '<a href="java\tscript:go()">x</a>',
    '<img src="data:text/html;base64,AAAA">',
    '<svg><a xlink:href="vbscript:go()">x</a></svg>',
  ])("should report executable for dangerous URL %s", (html) => {
    expect(hasExec(html)).toBe(true);
  });

  it("should report executable for an iframe srcdoc payload", () => {
    expect(hasExec('<div srcdoc="<script>go()</script>">x</div>')).toBe(true);
  });

  it("should report executable for a meta refresh to a script URL", () => {
    expect(hasExec('<meta http-equiv="refresh" content="0; url=javascript:go()"><p>x</p>')).toBe(
      true,
    );
  });

  it("should not treat a content attribute on non-meta elements as executable", () => {
    // The meta-refresh check anchors on <meta>: a content attribute on an ordinary element is just an ordinary attribute.
    expect(hasExec('<p content="0; url=javascript:go()">x</p>')).toBe(false);
    expect(hasExec('<div content="javascript:go()">x</div>')).toBe(false);
  });
});

describe("hasExecutableContent · clean document", () => {
  it("should report non-executable for plain content and safe links", () => {
    expect(
      hasExec(
        '<article data-hr-id="a"><p data-hr-id="b">x</p><a href="https://e.t">y</a></article>',
      ),
    ).toBe(false);
  });

  it("should report non-executable for style/link/base containers (not script-capable)", () => {
    expect(hasExec("<head><style>p{color:red}</style><link href='x'><base href='/'>")).toBe(false);
  });

  it("should report non-executable for a benign meta refresh", () => {
    expect(hasExec('<meta http-equiv="refresh" content="0; url=https://e.t/"><p>x</p>')).toBe(
      false,
    );
  });

  it("should report non-executable for a meta content attribute without refresh", () => {
    expect(hasExec('<meta name="x" content="javascript:go()"><p>x</p>')).toBe(false);
    expect(hasExec('<meta http-equiv="content-type" content="javascript:go()"><p>x</p>')).toBe(
      false,
    );
  });

  it("should not treat a refresh meta's other attributes as a script payload", () => {
    expect(hasExec('<meta http-equiv="refresh" name="javascript:go()"><p>x</p>')).toBe(false);
    expect(hasExec('<div http-equiv="refresh" content="javascript:go()">x</div>')).toBe(false);
  });

  it("should report non-executable for a meta without http-equiv", () => {
    expect(hasExec('<meta charset="utf-8"><p>x</p>')).toBe(false);
  });
});
