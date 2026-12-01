// Shell-side behavior of immersive mode: the single source of truth is #hr-root[data-hr-immersive];
// the shell mirrors it as body[data-hrd-immersive] (workbench.css removes the !important-positioned
// desktop chrome). Menu actions and the bottom-bar button share one app exit — no second state machine.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { createSandbox, mustGet } from "./harness.ts";
import type { Sandbox } from "./harness.ts";

const WORKBENCH_CSS = readFileSync(
  fileURLToPath(new URL("../webview/workbench.css", import.meta.url)),
  "utf8",
);

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function root(s: Sandbox) {
  return mustGet(s.document, "#hr-root");
}

describe("immersive mode · mirroring", () => {
  it("should sync body[data-hrd-immersive] when data-hr-immersive toggles after bootstrap", async () => {
    const s = createSandbox();
    expect(s.document.body.hasAttribute("data-hrd-immersive")).toBe(false);

    root(s).setAttribute("data-hr-immersive", "");
    await flush();
    expect(s.document.body.hasAttribute("data-hrd-immersive")).toBe(true);

    root(s).removeAttribute("data-hr-immersive");
    await flush();
    expect(s.document.body.hasAttribute("data-hrd-immersive")).toBe(false);
    s.dispose();
  });

  it("should not attach extra observers on repeated wireImmersiveSync calls", async () => {
    const s = createSandbox();
    s.hrd.wireImmersiveSync();
    s.hrd.wireImmersiveSync();
    root(s).setAttribute("data-hr-immersive", "");
    await flush();
    expect(s.document.body.hasAttribute("data-hrd-immersive")).toBe(true);
    s.dispose();
  });

  it("should return early without throwing on a page lacking #hr-root", () => {
    const s = createSandbox({ html: "<div>空壳页</div>", bootstrap: false });
    s.hrd.wireImmersiveSync();
    expect(s.document.body.hasAttribute("data-hrd-immersive")).toBe(false);
    s.dispose();
  });
});

describe("immersive mode · exit", () => {
  it("should click the app's bottom-bar button via toggleImmersive (same intent chain)", () => {
    const s = createSandbox();
    const btn = mustGet(s.document, "#hr-immersive-btn");
    let clicks = 0;
    btn.addEventListener("click", () => {
      clicks += 1;
      root(s).setAttribute("data-hr-immersive", "");
    });

    s.hrd.toggleImmersive();
    expect(clicks).toBe(1);
    s.dispose();
  });

  it("should show a readable toast instead of failing silently when the button is absent and not immersive", () => {
    const s = createSandbox();
    mustGet(s.document, "#hr-immersive-btn").remove();
    const toast = vi.spyOn(s.hrd, "showToast");
    s.hrd.toggleImmersive();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0]?.[1]).toBe(true);
    s.dispose();
  });

  it("should converge native menu actions through __hrMenuAction to the same exit", () => {
    const s = createSandbox();
    const spy = vi.spyOn(s.hrd, "toggleImmersive");
    s.window.__hrMenuAction?.("toggle-immersive");
    expect(spy).toHaveBeenCalledTimes(1);
    s.dispose();
  });
});

describe("immersive mode · CSS gate", () => {
  it("should contain hide rules for body[data-hrd-immersive] in workbench.css", () => {
    for (const sel of [
      "body[data-hrd-immersive] #hr-statusbar",
      "body[data-hrd-immersive] #hr-library",
      "body[data-hrd-immersive] #hr-notes",
      "body[data-hrd-immersive] #hrd-overlay-title",
      "body[data-hrd-immersive] #hrd-block-gutter",
      "body[data-hrd-immersive] #hrd-sb-hotzone",
    ]) {
      expect(WORKBENCH_CSS, `missing hide rule ${sel}`).toContain(sel);
    }
    // The bottom bar is fixed+flex !important: hiding alone is not enough — its positioning must be overridden to truly disappear.
    expect(WORKBENCH_CSS).toMatch(/body\[data-hrd-immersive\][^{]*\{[^}]*display: none !important/);
    // The three-pane grid is also !important: the two side columns must collapse to 0 — merely hiding elements leaves white strips.
    expect(WORKBENCH_CSS).toContain("grid-template-columns: 0px minmax(0, 1fr) 0px !important");
  });
});
