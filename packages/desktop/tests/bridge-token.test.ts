// This layer covers the regression after moving the bridge token out of the init script:
// page JS now obtains `ctx.bridgeToken` via `__hrDesktopSync` (win.eval runs on the main frame only),
// and every native action's `hr-desktop.local` navigation still carries `?t=<token>` back;
// a foreign iframe only gets the init script's empty-token context and no sync delivery — it can never forge a valid `t=`.

import { describe, expect, it } from "vitest";

import { createSandbox } from "./harness";

describe("bridge token delivery · empty at init, filled by sync", () => {
  it("should return an empty, shell-rejected t= on bridge navigation when the init ctx bridgeToken is empty", () => {
    // The context injected by init_script is always "" (script.rs already asserts no token in its bytes):
    // WebView2 injects it into foreign iframes too — that side must stay empty.
    const s = createSandbox({ ctx: { bridgeToken: "" } });
    s.hrd.bridgeNavigate("/drag");

    expect(s.window.location.href).toBe("http://hr-desktop.local/drag?t=");
    s.dispose();
  });

  it("should push the real token into state and __HR_DESKTOP_CTX__ via __hrDesktopSync", () => {
    const s = createSandbox({ ctx: { bridgeToken: "" } });
    s.window.__hrDesktopSync?.({ ...s.ctx, bridgeToken: "sync-tok-7" });

    expect(s.hrd.state.ctx.bridgeToken).toBe("sync-tok-7");
    expect(s.window.__HR_DESKTOP_CTX__?.bridgeToken).toBe("sync-tok-7");
    s.dispose();
  });
});

describe("after token delivery · native actions return the token", () => {
  const cases: readonly [string, string, string][] = [
    [
      "should carry the token when navigating /drag",
      "/drag",
      "http://hr-desktop.local/drag?t=sync-tok-7",
    ],
    [
      "should carry the token when navigating /open?doc=",
      "/open?doc=a%20b.html",
      "http://hr-desktop.local/open?doc=a%20b.html&t=sync-tok-7",
    ],
    [
      "should carry the token when navigating /new",
      "/new?title=t&file=n.html",
      "http://hr-desktop.local/new?title=t&file=n.html&t=sync-tok-7",
    ],
    [
      "should carry the token when navigating /pick-folder",
      "/pick-folder",
      "http://hr-desktop.local/pick-folder?t=sync-tok-7",
    ],
    [
      "should carry the token when navigating /pick-file",
      "/pick-file",
      "http://hr-desktop.local/pick-file?t=sync-tok-7",
    ],
  ];

  for (const [label, path, url] of cases) {
    it(label, () => {
      const s = createSandbox({ ctx: { bridgeToken: "" } });
      s.window.__hrDesktopSync?.({ ...s.ctx, bridgeToken: "sync-tok-7" });

      s.hrd.bridgeNavigate(path);

      expect(s.window.location.href).toBe(url);
      s.dispose();
    });
  }

  it("should return the token via runExportAction for reveal and PDF/PNG/HTML exports", () => {
    const s = createSandbox({ ctx: { bridgeToken: "", docId: "d.html" } });
    s.window.__hrDesktopSync?.({ ...s.ctx, bridgeToken: "sync-tok-7" });

    s.hrd.runExportAction("reveal");
    expect(s.window.location.href).toBe("http://hr-desktop.local/reveal?doc=d.html&t=sync-tok-7");
    for (const kind of ["pdf", "png", "html"]) {
      s.hrd.runExportAction(kind);
      expect(s.window.location.href).toBe(
        `http://hr-desktop.local/export-${kind}?doc=d.html&t=sync-tok-7`,
      );
    }
    s.dispose();
  });
});

describe("foreign iframes cannot get the token", () => {
  it("should keep the main frame's ctx, __hrd and __hrDesktopSync out of reach inside a separate-realm iframe", () => {
    const s = createSandbox({ ctx: { bridgeToken: "sync-tok-7" } });
    const frame = s.document.createElement("iframe");
    s.document.body.append(frame);

    // A foreign iframe runs the init script (bridgeToken always empty), while win.eval's sync only reaches the main frame:
    // it has neither the main frame's token nor an entry point for token delivery.
    const inner = frame.contentWindow;
    if (inner !== null) {
      expect("__HR_DESKTOP_CTX__" in inner).toBe(false);
      expect("__hrd" in inner).toBe(false);
      expect("__hrDesktopSync" in inner).toBe(false);
    }
    s.dispose();
  });

  it("should keep the token empty when sync never reaches a page that only got the init context", () => {
    // A foreign iframe's full situation: the init script gives an empty token + the full module set,
    // but sync_payload_js via win.eval only runs on the main frame — the token can never arrive.
    const s = createSandbox({ ctx: { bridgeToken: "" } });

    expect(s.hrd.state.ctx.bridgeToken).toBe("");
    s.hrd.bridgeNavigate("/open?doc=x.html");
    expect(s.window.location.href).toBe("http://hr-desktop.local/open?doc=x.html&t=");
    s.dispose();
  });
});
