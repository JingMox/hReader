// The injected entry runs against the page's `document`; in Node it is tested
// by stubbing the global then importing the module — the result lands on
// globalThis for the executeScript completion path.

import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("serialize-entry", () => {
  // The entry module runs its side effect once per module instance: every test
  // must start from a fresh registry, or a shuffled order that imports it
  // first in another test leaves this test reading a cached, already-run module.
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(globalThis, "__hreaderSerializeResult");
  });

  it("should serialize the ambient document onto globalThis", async () => {
    const win = new Window({ url: "https://a.example/" });
    win.document.write(`<title>T</title><body><img src="i.png"></body>`);
    vi.stubGlobal("document", win.document);
    await import("../src/serialize-entry.ts");
    const result = (globalThis as { __hreaderSerializeResult?: unknown })
      .__hreaderSerializeResult as { title?: string; html?: string; canvases?: unknown };
    expect(result.title).toBe("T");
    expect(result.html).toContain("<img");
    expect(result.html).toContain('src="https://a.example/i.png"');
    // The wire shape keeps the canvases table as [id, dataUrl] pairs — JSON-safe.
    expect(result.canvases).toEqual([]);
  });

  it("should emit generated canvas ids as [id, dataUrl] pairs in document order", async () => {
    const win = new Window({ url: "https://a.example/" });
    win.document.write(`<title>T</title><body><canvas></canvas><canvas></canvas></body>`);
    const [c0, c1] = win.document.querySelectorAll("canvas");
    if (c0 === undefined || c1 === undefined) {
      throw new Error("test setup: expected two canvas elements");
    }
    Reflect.set(c0, "toDataURL", () => "data:image/png;base64,AAAA");
    Reflect.set(c1, "toDataURL", () => "data:image/png;base64,BBBB");
    vi.stubGlobal("document", win.document);
    await import("../src/serialize-entry.ts");
    const result = (globalThis as { __hreaderSerializeResult?: unknown })
      .__hreaderSerializeResult as { html?: string; canvases?: unknown };
    expect(result.html).toContain('data-hr-canvas="c0"');
    expect(result.html).toContain('data-hr-canvas="c1"');
    expect(result.canvases).toEqual([
      ["c0", "data:image/png;base64,AAAA"],
      ["c1", "data:image/png;base64,BBBB"],
    ]);
  });
});
