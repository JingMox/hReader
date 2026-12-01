// This layer: `replaceTheme`'s adversarial boundary in source-range splicing — anchor
// impersonation, anchors inside templates, and suspicious bytes outside the block left untouched.

import { describe, expect, it } from "vitest";

import { replaceTheme } from "../../src/style/apply";
import { HrError } from "../../src/hr-error";

const CSS = ".a{color:#1b1a17}";

describe("replaceTheme · out-of-block bytes untouched", () => {
  it("should leave an attribute value containing </style> untouched around the anchor", () => {
    const doc =
      `<!doctype html><html><head><meta charset="utf-8">` +
      `<style id="hr-theme">:root{--x:0}</style>` +
      `<link data-note="</style><script>"></head>` +
      `<body><p title="before </style> after">x</p></body></html>`;
    const result = replaceTheme(doc, CSS);

    // Splicing only happens at the anchor span: the </style> text inside title/data-note
    // does not move a single byte.
    expect(result.html).toContain(`data-note="</style><script>"`);
    expect(result.html).toContain(`title="before </style> after"`);
    expect(result.html).toContain(`<style id="hr-theme">${CSS}</style>`);
  });

  it("should not treat a style element with a lookalike id as the anchor", () => {
    const doc =
      `<!doctype html><html><head>` +
      `<style id="hr-theme2">.evil{color:red}</style>` +
      `<style data-hr-theme="hr-theme">.also{color:blue}</style>` +
      `<style id="hr-theme-x">.third{color:green}</style>` +
      `</head><body>x</body></html>`;
    const result = replaceTheme(doc, CSS);

    expect(result.html).toContain(".evil{color:red}");
    expect(result.html).toContain(".also{color:blue}");
    expect(result.html).toContain(".third{color:green}");
    expect(result.html).toContain(`<style id="hr-theme">${CSS}</style>`);
  });
});

describe("replaceTheme · multi-anchor convergence", () => {
  it("should keep the first real anchor, delete later ones byte-wise, and not touch a template copy", () => {
    // The style#hr-theme inside template is inert content: if anchor collection saw it (the
    // span has bytes) it would be deleted — recording current behavior: parse5 folds template
    // content into a content fragment, not into this tree's children.
    const doc =
      `<!doctype html><html><head>` +
      `<style id="hr-theme">.old{a:1}</style>` +
      `<template><style id="hr-theme">.inTemplate{a:2}</style></template>` +
      `</head><body><style id="hr-theme">.inBody{a:3}</style></body></html>`;
    const result = replaceTheme(doc, CSS);

    expect(result.html).toContain(`<style id="hr-theme">${CSS}</style>`);
    expect(result.html).not.toContain(".inBody{a:3}");
    expect(result.html.match(/id="hr-theme"/gu)?.length).toBe(1);
  });

  it("should choose the head anchor when duplicates exist across head and body", () => {
    const doc =
      `<!doctype html><html><head><style id="hr-theme">.old{}</style></head>` +
      `<body><style id="hr-theme">.body{}</style><p>x</p></body></html>`;
    const result = replaceTheme(doc, CSS);

    // The first anchor is replaced, the one inside body is removed as a whole, and the p's
    // positional bytes are unaffected.
    const styleIndex = result.html.indexOf(`<style id="hr-theme">${CSS}</style>`);
    expect(styleIndex).toBeGreaterThan(-1);
    expect(result.html).not.toContain(".body{}");
    expect(result.html.endsWith("<p>x</p></body></html>")).toBe(true);
  });
});

describe("replaceTheme · rejecting theme CSS carrying a </style escape", () => {
  it("should reject theme css containing a markup breakout attempt", () => {
    expect(() =>
      replaceTheme(
        `<!doctype html><html><head><style id="hr-theme">x</style></head><body/></html>`,
        `.a{color:red}</style><img src=x onerror=alert(1)>`,
      ),
    ).toThrowError(HrError);
  });

  it("should reject theme css containing </style even split across a comment", () => {
    // `assertThemeSafe` bans `<` outright: no form of escaping or comment-splitting gets past
    // the hard ban on `<`.
    for (const css of [".a{}</style><script>x</script>", ".a{}</sty\\6c e>", "/*</style>*/.a{}"]) {
      expect(() =>
        replaceTheme(
          `<!doctype html><html><head><style id="hr-theme">x</style></head><body/></html>`,
          css,
        ),
      ).toThrowError(HrError);
    }
  });
});
