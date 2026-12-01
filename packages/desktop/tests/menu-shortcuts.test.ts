// Shortcuts and native-menu action dispatch: pins down the previously regressed ⌘⇧O/N/S/E/P and every menu-action mapping.
import { describe, expect, it, vi } from "vitest";
import type { HTMLSelectElement } from "happy-dom";

import { createSandbox, keydown, mustGet } from "./harness.ts";
import type { Sandbox } from "./harness.ts";

function make(): Sandbox {
  const s = createSandbox();
  // Menus/shortcuts only call the hrd.* registry: swap them all for spies — we assert "which action got dispatched to whom".
  for (const name of [
    "openFileSwitcherModal",
    "openNewDocModal",
    "openSaveAsTemplateModal",
    "openSettingsModal",
    "openHelpModal",
    "openBlockHtmlModal",
    "openComponentModal",
    "insertAfterBlock",
    "deleteBlock",
    "undoDocument",
    "toggleSourceMode",
    "toggleLeftSidebar",
    "runExportAction",
    "convertBlockTag",
    "persistStyle",
    "flushBlockSave",
    "showToast",
    "bridgeNavigate",
    "toggleImmersive",
  ]) {
    s.hrd[name] = vi.fn();
  }
  (s.hrd.flushBlockSave as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  (s.hrd.persistStyle as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
  return s;
}

function menuAction(s: Sandbox, action: string): void {
  const dispatch = s.window.__hrMenuAction;
  if (!dispatch) throw new Error("__hrMenuAction not registered");
  dispatch(action);
}

describe("⌘⇧ shortcuts (the five that regressed before)", () => {
  it("should land on the open-file switcher for ⌘⇧O (MOD_SHORTCUTS resolves before the shift branch)", () => {
    const s = make();
    keydown(s.window, { key: "O", metaKey: true, shiftKey: true });
    expect(s.hrd.openFileSwitcherModal).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it("should land on new document for ⌘⇧N", () => {
    const s = make();
    keydown(s.window, { key: "N", metaKey: true, shiftKey: true });
    expect(s.hrd.openNewDocModal).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it("should go to save-doc for ⌘⇧S: flushBlockSave, then the saved toast", async () => {
    const s = make();
    keydown(s.window, { key: "S", metaKey: true, shiftKey: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(s.hrd.flushBlockSave).toHaveBeenCalledTimes(1);
    expect(s.hrd.showToast).toHaveBeenCalledWith("文档已保存");
    s.dispose();
  });

  it("should land on block HTML editing for ⌘⇧E", () => {
    const s = make();
    keydown(s.window, { key: "E", metaKey: true, shiftKey: true });
    expect(s.hrd.openBlockHtmlModal).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it("should invoke system print for ⌘⇧P", () => {
    const s = make();
    keydown(s.window, { key: "P", metaKey: true, shiftKey: true });
    expect(s.print).toHaveBeenCalledTimes(1);
    s.dispose();
  });
});

describe("plain ⌘ shortcuts", () => {
  it("should land each of ⌘O/⌘N/⌘S/⌘E/⌘P/⌘/ on its action", () => {
    const s = make();
    keydown(s.window, { key: "o", metaKey: true });
    expect(s.hrd.openFileSwitcherModal).toHaveBeenCalled();
    keydown(s.window, { key: "n", metaKey: true });
    expect(s.hrd.openNewDocModal).toHaveBeenCalled();
    keydown(s.window, { key: ",", metaKey: true });
    expect(s.hrd.openSettingsModal).toHaveBeenCalled();
    keydown(s.window, { key: "e", metaKey: true });
    expect(s.hrd.openBlockHtmlModal).toHaveBeenCalled();
    keydown(s.window, { key: "/", metaKey: true });
    expect(s.hrd.toggleSourceMode).toHaveBeenCalled();
    keydown(s.window, { key: "p", metaKey: true });
    expect(s.print).toHaveBeenCalled();
    s.dispose();
  });

  it("should route ⌘⇧K/L/R/F through the shift-only table", () => {
    const s = make();
    keydown(s.window, { key: "k", metaKey: true, shiftKey: true });
    expect(s.hrd.openComponentModal).toHaveBeenCalled();
    keydown(s.window, { key: "l", metaKey: true, shiftKey: true });
    expect(s.hrd.toggleLeftSidebar).toHaveBeenCalled();
    keydown(s.window, { key: "r", metaKey: true, shiftKey: true });
    expect(s.hrd.state.notesOpen).toBe(true);
    keydown(s.window, { key: "f", metaKey: true, shiftKey: true });
    expect(s.hrd.state.prefs.focusMode).toBe(true);
    s.dispose();
  });

  it("should open the reader's library-search panel for ⌘K and keep ⌘⇧K on components", () => {
    const s = make();
    s.hrd.openLibrarySearch = vi.fn();
    keydown(s.window, { key: "k", metaKey: true });
    expect(s.hrd.openLibrarySearch).toHaveBeenCalledTimes(1);
    // The shift table resolves first: ⌘⇧K stays component-insert and must not reach library search.
    keydown(s.window, { key: "k", metaKey: true, shiftKey: true });
    expect(s.hrd.openLibrarySearch).toHaveBeenCalledTimes(1);
    expect(s.hrd.openComponentModal).toHaveBeenCalledTimes(1);
    // Editable focus does not block mod shortcuts (same convention as ⌘O).
    const input = s.document.createElement("input");
    s.document.body.appendChild(input);
    input.focus();
    keydown(s.window, { key: "k", metaKey: true });
    expect(s.hrd.openLibrarySearch).toHaveBeenCalledTimes(2);
    s.dispose();
  });

  it("should dispatch hr-search-open only when the reader mounted the capability", () => {
    const s = make();
    const root = mustGet(s.document, "#hr-root");
    root.setAttribute("data-hr-search", "");
    let seen = 0;
    root.addEventListener("hr-search-open", () => {
      seen += 1;
    });
    keydown(s.window, { key: "k", metaKey: true });
    expect(seen).toBe(1);
    expect(s.hrd.showToast).not.toHaveBeenCalled();
    s.dispose();

    // Capability marker absent (empty workbench / older page): degrade to a visible toast, dispatch nothing.
    const s2 = make();
    const root2 = mustGet(s2.document, "#hr-root");
    let seen2 = 0;
    root2.addEventListener("hr-search-open", () => {
      seen2 += 1;
    });
    keydown(s2.window, { key: "k", metaKey: true });
    expect(seen2).toBe(0);
    expect(s2.hrd.showToast).toHaveBeenCalledWith("搜索面板不可用：请先打开一篇文档", true);
    s2.dispose();
  });

  it("should undo for ⌘Z and ⌘⇧Z alike (no redo mapping currently)", () => {
    const s = make();
    keydown(s.window, { key: "z", metaKey: true });
    keydown(s.window, { key: "Z", metaKey: true, shiftKey: true });
    expect(s.hrd.undoDocument).toHaveBeenCalledTimes(2);
    s.dispose();
  });

  it("should leave native undo alone for ⌘Z under editable focus and still run undoDocument for ⌘⇧Z", () => {
    const s = make();
    const input = s.document.createElement("input");
    s.document.body.appendChild(input);
    input.focus();
    expect(s.document.activeElement).toBe(input);
    keydown(s.window, { key: "z", metaKey: true });
    expect(s.hrd.undoDocument).not.toHaveBeenCalled();
    keydown(s.window, { key: "z", metaKey: true, shiftKey: true });
    expect(s.hrd.undoDocument).toHaveBeenCalledTimes(1);
    s.dispose();
  });
});

describe("focus and modifier gating", () => {
  it("should expand search for / outside editable focus and not steal input under editable focus", () => {
    const s = make();
    s.hrd.toggleSearchBox = vi.fn();
    keydown(s.window, { key: "/" });
    expect(s.hrd.toggleLeftSidebar).toHaveBeenCalledWith(true);
    expect(s.hrd.toggleSearchBox).toHaveBeenCalledWith(true);

    const s2 = make();
    s2.hrd.toggleSearchBox = vi.fn();
    const input = s2.document.createElement("input");
    s2.document.body.appendChild(input);
    input.focus();
    keydown(s2.window, { key: "/" });
    expect(s2.hrd.toggleSearchBox).not.toHaveBeenCalled();
    s.dispose();
    s2.dispose();
  });

  it("should still work for ⌘O under editable focus (mod shortcuts are not blocked by editable focus)", () => {
    const s = make();
    const input = s.document.createElement("input");
    s.document.body.appendChild(input);
    input.focus();
    keydown(s.window, { key: "o", metaKey: true });
    expect(s.hrd.openFileSwitcherModal).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it("should trigger no action for plain keys without modifiers", () => {
    const s = make();
    keydown(s.window, { key: "o" });
    keydown(s.window, { key: "s" });
    expect(s.hrd.openFileSwitcherModal).not.toHaveBeenCalled();
    expect(s.hrd.flushBlockSave).not.toHaveBeenCalled();
    s.dispose();
  });
});

describe("native menu action dispatch", () => {
  it("should dispatch every menu id to its action", () => {
    const s = make();
    const cases: [string, () => unknown][] = [
      ["open-file", () => s.hrd.openFileSwitcherModal],
      ["pick-file", () => s.hrd.bridgeNavigate],
      ["pick-folder", () => s.hrd.bridgeNavigate],
      ["new-file", () => s.hrd.openNewDocModal],
      ["save-as-template", () => s.hrd.openSaveAsTemplateModal],
      ["settings", () => s.hrd.openSettingsModal],
      ["help", () => s.hrd.openHelpModal],
      ["edit-block", () => s.hrd.openBlockHtmlModal],
      ["insert-para", () => s.hrd.insertAfterBlock],
      ["insert-comp", () => s.hrd.openComponentModal],
      ["delete-block", () => s.hrd.deleteBlock],
      ["undo", () => s.hrd.undoDocument],
      ["toggle-source", () => s.hrd.toggleSourceMode],
      ["export-pdf", () => s.hrd.runExportAction],
      ["export-png", () => s.hrd.runExportAction],
      ["export-html", () => s.hrd.runExportAction],
      ["print", () => s.hrd.runExportAction],
      ["reveal", () => s.hrd.runExportAction],
      ["toggle-immersive", () => s.hrd.toggleImmersive],
    ];
    for (const [id, spy] of cases) {
      menuAction(s, id);
      expect(spy(), `${id} 必须有接收者`).toHaveBeenCalled();
    }
    expect(s.hrd.bridgeNavigate).toHaveBeenCalledWith("/pick-file");
    expect(s.hrd.bridgeNavigate).toHaveBeenCalledWith("/pick-folder");
    expect(s.hrd.runExportAction).toHaveBeenCalledWith("pdf");
    expect(s.hrd.runExportAction).toHaveBeenCalledWith("reveal");
    s.dispose();
  });

  it("should dispatch tag:/comp:/theme:/ui: prefixed actions", () => {
    const s = make();
    menuAction(s, "tag:h2");
    expect(s.hrd.convertBlockTag).toHaveBeenCalledWith(expect.anything(), "h2");

    menuAction(s, "comp:kpi-bento");
    expect(s.hrd.insertAfterBlock).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("kpi-bento"),
      expect.anything(),
      false,
    );

    // When hr-theme-select exists, theme: goes through select.value + the change event,
    // whose listener forwards to persistStyle — the whole chain must run through.
    const sel = mustGet(s.document, "#hr-theme-select") as HTMLSelectElement;
    const opt = s.document.createElement("option");
    opt.value = "paper";
    sel.appendChild(opt);
    menuAction(s, "theme:paper");
    expect(sel.value).toBe("paper");
    expect(s.hrd.persistStyle).toHaveBeenCalledWith("paper");

    menuAction(s, "ui:dark");
    expect(s.hrd.state.prefs.uiTheme).toBe("dark");
    s.dispose();
  });

  it("should no-op on unknown actions and on a nonexistent comp: id", () => {
    const s = make();
    menuAction(s, "nonexistent");
    menuAction(s, "comp:not-a-real-component");
    expect(s.hrd.insertAfterBlock).not.toHaveBeenCalled();
    s.dispose();
  });

  it("should route toggle-left/toggle-right/toggle-focus through the state switches", () => {
    const s = make();
    menuAction(s, "toggle-left");
    expect(s.hrd.toggleLeftSidebar).toHaveBeenCalled();
    menuAction(s, "toggle-right");
    expect(s.hrd.state.notesOpen).toBe(true);
    menuAction(s, "toggle-focus");
    expect(s.hrd.state.prefs.focusMode).toBe(true);
    s.dispose();
  });
});
