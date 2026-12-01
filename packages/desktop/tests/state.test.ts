// state.js: apiPost's response contract, prefs read/write and migration, bridge-navigation token, escaping, and docId parsing.
import { describe, expect, it, vi } from "vitest";

import { createSandbox } from "./harness.ts";
import type { Sandbox } from "./harness.ts";

function fetchMock(s: Sandbox, init: { ok: boolean; status: number; text: string }) {
  const mock = vi.fn(() =>
    Promise.resolve(
      new s.window.Response(init.text, {
        status: init.status,
        statusText: init.ok ? "OK" : "ERR",
      }),
    ),
  );
  Object.assign(s.window, { fetch: mock });
  return mock;
}

describe("apiPost", () => {
  it("should return the JSON body on success, with the csrf header and same-origin credentials", async () => {
    const s = createSandbox();
    const mock = fetchMock(s, { ok: true, status: 200, text: '{"done":true,"n":3}' });
    const out = (await s.hrd.apiPost("/api/patch", { docId: "a.html" })) as Record<string, unknown>;
    expect(out).toEqual({ done: true, n: 3 });
    const [url, init] = mock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/patch");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    const headers = new Headers(init.headers);
    expect(headers.get("x-hr-csrf")).toBe("1");
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({ docId: "a.html" });
    s.dispose();
  });

  it("should prefer the JSON message, then code, falling back to the status code on HTTP failure", async () => {
    const s = createSandbox();
    fetchMock(s, { ok: false, status: 500, text: '{"message":"磁盘只读","code":"io"}' });
    await expect(s.hrd.apiPost("/api/patch", {})).rejects.toThrow("磁盘只读");

    fetchMock(s, { ok: false, status: 403, text: '{"code":"forbidden"}' });
    await expect(s.hrd.apiPost("/api/patch", {})).rejects.toThrow("forbidden");

    fetchMock(s, { ok: false, status: 502, text: "not json at all" });
    await expect(s.hrd.apiPost("/api/patch", {})).rejects.toThrow("HTTP 502");
    s.dispose();
  });

  it("should fall back to an empty object for a non-JSON body with a 200", async () => {
    const s = createSandbox();
    fetchMock(s, { ok: true, status: 200, text: "<html>oops</html>" });
    const out = await s.hrd.apiPost("/api/x", {});
    expect(out).toEqual({});
    s.dispose();
  });

  it("should bubble the error up unchanged when fetch itself rejects", async () => {
    const s = createSandbox();
    Object.assign(s.window, {
      fetch: vi.fn(() => Promise.reject(new Error("connection refused"))),
    });
    await expect(s.hrd.apiPost("/api/patch", {})).rejects.toThrow("connection refused");
    s.dispose();
  });
});

describe("bridgeNavigate", () => {
  it("should issue an hr-desktop.local bridge navigation carrying the session token", () => {
    const s = createSandbox({ ctx: { bridgeToken: "tok-9" } });
    s.hrd.bridgeNavigate("/drag");
    expect(s.window.location.href).toBe("http://hr-desktop.local/drag?t=tok-9");
    s.dispose();
  });

  it("should append the token with & when the path already carries a query", () => {
    const s = createSandbox({ ctx: { bridgeToken: "t" } });
    s.hrd.bridgeNavigate("/open?doc=a%20b.html");
    expect(s.window.location.href).toBe("http://hr-desktop.local/open?doc=a%20b.html&t=t");
    s.dispose();
  });

  it("should also clear the sidebar's sessionStorage memory for /pick-folder", () => {
    const s = createSandbox();
    s.window.sessionStorage.setItem("hrd_sidebar_tab", "toc");
    s.window.sessionStorage.setItem("hrd_auto_outline", "1");
    s.hrd.bridgeNavigate("/pick-folder");
    expect(s.window.sessionStorage.getItem("hrd_sidebar_tab")).toBeNull();
    expect(s.window.sessionStorage.getItem("hrd_auto_outline")).toBeNull();
    s.dispose();
  });
});

describe("preference read/write", () => {
  it("should give defaults when nothing is stored and merge stored fields into the default set", () => {
    const s = createSandbox();
    expect(s.hrd.state.prefs.uiTheme).toBe("light");
    s.dispose();

    const s2 = createSandbox({
      beforeLoad: (win) => {
        win.localStorage.setItem(
          "hr_desktop_prefs_v3",
          JSON.stringify({ uiTheme: "dark", fontSize: 21 }),
        );
      },
    });
    expect(s2.hrd.state.prefs.uiTheme).toBe("dark");
    expect(s2.hrd.state.prefs.fontSize).toBe(21);
    // Keys that were not stored fall back to their defaults.
    expect(s2.hrd.state.prefs.maxWidth).toBe("740px");
    s2.dispose();
  });

  it("should migrate v2 prefs when v3 is missing and fall back to defaults on broken JSON", () => {
    const s = createSandbox({
      beforeLoad: (win) => {
        win.localStorage.setItem(
          "hr_desktop_prefs_v2",
          JSON.stringify({ fontSize: 19, focusMode: true }),
        );
      },
    });
    expect(s.hrd.state.prefs.fontSize).toBe(19);
    expect(s.hrd.state.prefs.focusMode).toBe(true);
    s.dispose();

    const s2 = createSandbox({
      beforeLoad: (win) => {
        win.localStorage.setItem("hr_desktop_prefs_v3", "{broken json");
      },
    });
    expect(s2.hrd.state.prefs.uiTheme).toBe("light");
    s2.dispose();
  });

  it("should write back to localStorage and sync state in savePrefs", () => {
    const s = createSandbox();
    s.hrd.savePrefs({ ...s.hrd.state.prefs, uiTheme: "paper" });
    const raw = s.window.localStorage.getItem("hr_desktop_prefs_v3");
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
    expect(parsed["uiTheme"]).toBe("paper");
    expect(s.hrd.state.prefs.uiTheme).toBe("paper");
    s.dispose();
  });
});

describe("document context parsing", () => {
  it("should escape &<>\"' in escapeHtmlText", () => {
    const s = createSandbox();
    expect(s.hrd.escapeHtmlText('<a href="x">&"y"</a>')).toBe(
      "&lt;a href=&quot;x&quot;&gt;&amp;&quot;y&quot;&lt;/a&gt;",
    );
    s.dispose();
  });

  it("should resolve currentDocId as ?doc > /s/<id> > ctx.docId", () => {
    const byQuery = createSandbox({ url: "http://127.0.0.1:8123/?doc=q%20doc.html" });
    expect(byQuery.hrd.currentDocId()).toBe("q doc.html");
    byQuery.dispose();

    const byPath = createSandbox({ url: "http://127.0.0.1:8123/s/sub%20dir/d.html" });
    expect(byPath.hrd.currentDocId()).toBe("sub dir/d.html");
    byPath.dispose();

    const byCtx = createSandbox({ ctx: { docId: "ctx.html" } });
    expect(byCtx.hrd.currentDocId()).toBe("ctx.html");
    byCtx.dispose();
  });

  it("should report isEmptyMode true when there is no docId", () => {
    const s = createSandbox({ ctx: { docId: "" } });
    expect(s.hrd.isEmptyMode()).toBe(true);
    s.dispose();
  });
});
