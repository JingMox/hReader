// Browser extension settings section: the pushed --status payload, the
// install/uninstall/open-dir bridge dispatches and the uninstall confirm.
// The Rust side is stubbed by calling `window.__hrBrowserHostStatus` directly.
import { describe, expect, it } from "vitest";
import type { HTMLButtonElement } from "happy-dom";

import { createSandbox, mustGet } from "./harness.ts";
import type { Sandbox } from "./harness.ts";

function pushStatus(
  s: Sandbox,
  payload: unknown = {
    ok: true,
    browsers: {
      chrome: { installed: true, launcherOk: true },
      edge: { installed: false, launcherOk: false },
    },
    registry: "ok",
    workspaceRegistered: true,
  },
): void {
  const push = s.window.__hrBrowserHostStatus;
  if (!push) throw new Error("__hrBrowserHostStatus not registered");
  push(payload);
}

function section(s: Sandbox) {
  return mustGet(s.document, "#hrd-bh-section");
}

describe("settings modal · browser extension section", () => {
  it("should request a status read on open through the token-gated bridge", () => {
    const s = createSandbox();
    s.hrd.openSettingsModal();
    expect(s.window.location.href).toBe("http://hr-desktop.local/browser-host-status?t=test-token");
    expect(section(s).textContent).toContain("正在读取浏览器插件状态");
    s.dispose();
  });

  it("should render per-browser lines, registry state and the capture registration", () => {
    const s = createSandbox();
    s.hrd.openSettingsModal();
    pushStatus(s);
    expect(section(s).textContent).toContain("Chrome：已安装");
    expect(section(s).textContent).toContain("Edge：未安装");
    expect(section(s).textContent).toContain("当前工作区：已登记");
    expect(section(s).textContent).toContain("chrome://extensions");
    s.dispose();
  });

  it("should map installed-without-launcher to the needs-repair state and an unregistered workspace", () => {
    const s = createSandbox();
    s.hrd.openSettingsModal();
    pushStatus(s, {
      ok: true,
      browsers: {
        chrome: { installed: true, launcherOk: false },
        edge: { installed: true, launcherOk: true },
      },
      registry: "invalid",
      workspaceRegistered: false,
    });
    expect(section(s).textContent).toContain("Chrome：需要修复");
    expect(section(s).textContent).toContain("Edge：已安装");
    expect(section(s).textContent).toContain("配置损坏");
    expect(section(s).textContent).toContain("当前工作区：未登记");
    s.dispose();
  });

  it("should show the failure note instead of stale state when the read fails", () => {
    const s = createSandbox();
    s.hrd.openSettingsModal();
    pushStatus(s, { ok: false, message: "spawn failed" });
    expect(section(s).textContent).toContain("读取浏览器插件状态失败");
    expect(section(s).textContent).toContain("spawn failed");
    expect(section(s).textContent).not.toContain("Chrome：");
    s.dispose();
  });

  it("should dispatch the reveal bridge route for open-dir", () => {
    const s = createSandbox();
    s.hrd.openSettingsModal();
    pushStatus(s);
    mustGet(s.document, "#hrd-bh-open-dir").dispatchEvent(
      new s.window.MouseEvent("click", { bubbles: true }),
    );
    expect(s.window.location.href).toBe(
      "http://hr-desktop.local/open-browser-extension-dir?t=test-token",
    );
    s.dispose();
  });

  it("should dispatch /browser-host-install and lock the section until the push when installing", () => {
    const s = createSandbox();
    s.hrd.openSettingsModal();
    pushStatus(s);
    mustGet(s.document, "#hrd-bh-install").dispatchEvent(
      new s.window.MouseEvent("click", { bubbles: true }),
    );
    expect(s.window.location.href).toBe(
      "http://hr-desktop.local/browser-host-install?t=test-token",
    );
    const installBtn = mustGet(s.document, "#hrd-bh-install") as HTMLButtonElement;
    expect(installBtn.disabled).toBe(true);
    expect(installBtn.textContent).toContain("处理中");
    // The status push that follows the mutation clears the busy flag.
    pushStatus(s);
    expect((mustGet(s.document, "#hrd-bh-install") as HTMLButtonElement).disabled).toBe(false);
    s.dispose();
  });

  it("should ask for confirmation before dispatching /browser-host-uninstall", () => {
    const s = createSandbox();
    const navs: string[] = [];
    const orig = s.hrd.bridgeNavigate;
    s.hrd.bridgeNavigate = (path: string) => {
      navs.push(path);
      orig(path);
    };
    s.hrd.openSettingsModal();
    pushStatus(s);
    navs.length = 0;
    mustGet(s.document, "#hrd-bh-uninstall").dispatchEvent(
      new s.window.MouseEvent("click", { bubbles: true }),
    );
    // Confirmation modal replaced the settings modal — nothing dispatched yet.
    expect(navs).toEqual([]);
    mustGet(s.document, "#hrd-bhun-ok").dispatchEvent(
      new s.window.MouseEvent("click", { bubbles: true }),
    );
    // Uninstall is dispatched, then the reopened settings modal refreshes state.
    expect(navs).toEqual(["/browser-host-uninstall", "/template-list", "/browser-host-status"]);
    s.dispose();
  });

  it("should go back to settings without dispatching on cancel", () => {
    const s = createSandbox();
    const navs: string[] = [];
    const orig = s.hrd.bridgeNavigate;
    s.hrd.bridgeNavigate = (path: string) => {
      navs.push(path);
      orig(path);
    };
    s.hrd.openSettingsModal();
    pushStatus(s);
    navs.length = 0;
    mustGet(s.document, "#hrd-bh-uninstall").dispatchEvent(
      new s.window.MouseEvent("click", { bubbles: true }),
    );
    mustGet(s.document, "#hrd-bhun-cancel").dispatchEvent(
      new s.window.MouseEvent("click", { bubbles: true }),
    );
    // Settings reopened → only the two read routes fired, never the mutation.
    expect(navs).toEqual(["/template-list", "/browser-host-status"]);
    s.dispose();
  });
});
