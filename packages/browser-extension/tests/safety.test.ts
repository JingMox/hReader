// The fail-closed output audit: every forbidden shape below is one the
// serializer never emits, so their presence in final bytes means a rewrite
// bug or hostile input — the capture must refuse before the host is ever asked.

import { describe, expect, it, vi } from "vitest";

import type { ExtensionApi } from "../src/api.ts";
import { capturePage } from "../src/runtime.ts";
import { unsafeOutputReason } from "../src/safety.ts";

const PAGE_URL = "https://a.example/dir/page.html";

describe("unsafeOutputReason", () => {
  it("should accept ordinary capture output", () => {
    expect(
      unsafeOutputReason(
        `<!doctype html><html><head><title>t</title><style>a{background:url("assets/x.png")}</style></head><body><img src="assets/x.png"><a href="https://a.example/">x</a></body></html>`,
      ),
    ).toBeUndefined();
  });

  it("should refuse a script element", () => {
    expect(unsafeOutputReason(`<p>x</p><script>alert(1)</script>`)).toContain("script");
  });

  it("should refuse a script element inside template contents", () => {
    expect(unsafeOutputReason(`<template><script>alert(1)</script></template>`)).toContain(
      "script",
    );
  });

  it("should refuse on* handler attributes", () => {
    expect(unsafeOutputReason(`<img src="x" onmouseover="alert(1)">`)).toContain("onmouseover");
    expect(unsafeOutputReason(`<body onload="x">`)).toContain("onload");
  });

  it("should refuse dangerous schemes in url-bearing attributes", () => {
    expect(unsafeOutputReason(`<a href="javascript:alert(1)">x</a>`)).toContain("href");
    expect(unsafeOutputReason(`<a href="vbscript:x">x</a>`)).toContain("href");
    expect(unsafeOutputReason(`<img src="data:text/html,<b>x</b>">`)).toContain("src");
    expect(unsafeOutputReason(`<a href=" j a v a script:alert(1)">x</a>`)).toContain("href");
  });

  it("should refuse a dangerous url inside a srcset candidate list", () => {
    expect(unsafeOutputReason(`<img srcset="a.png 1x, javascript:alert(1) 2x">`)).toContain(
      "srcset",
    );
  });

  it("should refuse a meta refresh", () => {
    expect(unsafeOutputReason(`<meta http-equiv="refresh" content="0;url=x">`)).toContain(
      "refresh",
    );
    expect(unsafeOutputReason(`<meta http-equiv=" Refresh ">`)).toContain("refresh");
  });

  it("should refuse a literal </style inside style text", () => {
    expect(unsafeOutputReason(`<style>a{x:y}</style><script>x</script>`)).toContain("script");
    // Foreign-content CDATA is not rawtext — a style inside <svg> can carry a
    // literal `</style` that survives the re-parse as text.
    expect(unsafeOutputReason(`<svg><style><![CDATA[a</style]]></style></svg>`)).toContain(
      "</style",
    );
    // A foreign style whose children include non-text nodes has nothing to
    // flag either — comments contribute no text.
    expect(unsafeOutputReason(`<svg><style>a<!--x-->b</style></svg>`)).toBeUndefined();
    // The CSS-escaped form is inert — a `<\/` byte sequence never opens markup.
    expect(unsafeOutputReason(`<style>a{content:"<\\/style>"}</style>`)).toBeUndefined();
  });

  it("should accept a srcset whose candidates are all safe", () => {
    expect(
      unsafeOutputReason(`<img srcset="https://a.example/a.png 1x, https://a.example/b.png 2x, ">`),
    ).toBeUndefined();
  });
});

describe("capturePage · unsafe_output refusal", () => {
  const apiOf = (over: Partial<ExtensionApi> = {}): ExtensionApi => ({
    sendNativeMessage: () => Promise.reject(new Error("unimplemented")),
    executeScript: () => Promise.reject(new Error("unimplemented")),
    containsPermissions: () => Promise.resolve(false),
    requestPermissions: () => Promise.resolve(false),
    storageGet: () => Promise.resolve({}),
    storageSet: () => Promise.resolve(),
    queryActiveTab: () => Promise.resolve([]),
    sendRuntimeMessage: () => Promise.reject(new Error("unimplemented")),
    onRuntimeMessage: () => undefined,
    ...over,
  });

  const fetch = () => Promise.reject(new Error("unimplemented fetch"));

  it("should refuse with unsafe_output and never call the host when final html is hostile", async () => {
    // An <a href> is a url-bearing attribute anchors are never fetched through,
    // so a data:text/html url survives to the final bytes — exactly what the
    // audit exists to catch.
    const sendNativeMessage = vi.fn(() => Promise.resolve({ ok: true }));
    const api = apiOf({
      sendNativeMessage,
      executeScript: () =>
        Promise.resolve({
          html: `<a href="data:text/html,<b>x</b>">x</a>`,
          title: "T",
          url: PAGE_URL,
          canvases: [],
        }),
    });
    const r = await capturePage(api, { fetch }, { tabId: 1, dir: "web", title: "T" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("unsafe_output");
    expect(sendNativeMessage).not.toHaveBeenCalled();
  });

  it("should refuse crafted input html carrying a script element the worker never saw", async () => {
    // The worker rewrites on the parsed tree but does not remove scripts —
    // the serializer does. A hostile or buggy serialize result carrying one
    // must still be stopped, and the audit, not the rewrite, is what stops it.
    const sendNativeMessage = vi.fn(() => Promise.resolve({ ok: true }));
    const api = apiOf({
      sendNativeMessage,
      executeScript: () =>
        Promise.resolve({
          html: `<div onclick="x">ok</div><script>alert(1)</script>`,
          title: "T",
          url: PAGE_URL,
          canvases: [],
        }),
    });
    const r = await capturePage(api, { fetch }, { tabId: 1, dir: "web", title: "T" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("unsafe_output");
    expect(sendNativeMessage).not.toHaveBeenCalled();
  });
});
