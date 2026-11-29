// The injected entry runs against the page's `document`; in Node it is tested
// by stubbing the global then importing the module — the result lands on
// globalThis for the executeScript completion path.

import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

describe("serialize-entry", () => {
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
});
