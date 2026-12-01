// Injection safety and state rendering in the render layer: file tree / empty state / theme
// options all go through escapeHtmlText; docError must block only the current document and
// must not let an attack surface reach innerHTML.
import { describe, expect, it, vi } from "vitest";
import type { HTMLElement } from "happy-dom";

import { createSandbox, mustGet } from "./harness.ts";

describe("file tree rendering", () => {
  it("should escape HTML inside file names instead of creating real nodes", () => {
    const s = createSandbox({
      ctx: {
        docId: "ok.html",
        files: ['<img src=x onerror="alert(1)">.html', "ok.html"],
      },
    });
    s.hrd.renderFilesPanel("");
    const panel = mustGet(s.document, "#hr-files-panel");
    expect(panel.querySelector("img")).toBeNull();
    expect(panel.innerHTML).toContain("&lt;img src=x onerror=");
    s.dispose();
  });

  it("should keep nested directories, expand memory and filter working together", () => {
    const s = createSandbox({
      ctx: {
        files: ["a/x.html", "a/deep/y.html", "b/z.html"],
        tree: [
          {
            name: "a",
            path: "a",
            kind: "dir",
            children: [
              { name: "x.html", path: "a/x.html", kind: "file" },
              {
                name: "deep",
                path: "a/deep",
                kind: "dir",
                children: [{ name: "y.html", path: "a/deep/y.html", kind: "file" }],
              },
            ],
          },
          {
            name: "b",
            path: "b",
            kind: "dir",
            children: [{ name: "z.html", path: "b/z.html", kind: "file" }],
          },
        ],
      },
    });
    s.hrd.renderFilesPanel("");
    const panel = mustGet(s.document, "#hr-files-panel");
    // Collapsed subdirectories are folded but still rendered.
    expect(panel.querySelectorAll("[data-hrd-dir]").length).toBe(3);
    expect(panel.querySelectorAll("[data-hrd-file]").length).toBe(3);
    // The filter hits a file name: unrelated directories vanish as a whole.
    s.hrd.renderFilesPanel("z.h");
    expect(panel.querySelectorAll("[data-hrd-file]").length).toBe(1);
    expect(panel.querySelector('[data-hrd-file="b/z.html"]')).not.toBeNull();
    s.dispose();
  });

  it("should auto-expand and persist the directory containing the current document", () => {
    const s = createSandbox({
      ctx: { docId: "a/deep/y.html", files: ["a/deep/y.html"] },
    });
    s.hrd.renderFilesPanel("");
    expect(s.hrd.state.expandedDirs.has("a")).toBe(true);
    expect(s.hrd.state.expandedDirs.has("a/deep")).toBe(true);
    const raw = s.window.localStorage.getItem("hrd_tree_open_/tmp/ws");
    expect(raw).toBeTruthy();
    expect(JSON.parse(String(raw))).toEqual(expect.arrayContaining(["a", "a/deep"]));
    s.dispose();
  });
});

describe("empty state and docError", () => {
  it("should render the docError title and reason with all of them escaped", () => {
    const s = createSandbox({
      ctx: {
        docId: "",
        docError: {
          docId: '<script>alert("x")</script>.html',
          message: "解析失败 <img src=x onerror=alert(2)>",
        },
      },
    });
    const docEl = mustGet(s.document, "#hr-doc");
    expect(docEl.querySelector("script")).toBeNull();
    expect(docEl.querySelector("img")).toBeNull();
    expect(docEl.innerHTML).toContain("这份文档打不开");
    expect(docEl.innerHTML).toContain("&lt;script&gt;alert(");
    s.dispose();
  });

  it("should send an /open?doc= bridge navigation when the docError retry button is clicked", () => {
    const s = createSandbox({
      ctx: {
        docId: "",
        bridgeToken: "tk",
        docError: { docId: "bad doc.html", message: "invalid_document" },
      },
    });
    const retry = mustGet(s.document, "#hrd-empty-retry") as HTMLElement;
    retry.click();
    expect(s.window.location.href).toBe("http://hr-desktop.local/open?doc=bad%20doc.html&t=tk");
    s.dispose();
  });

  it("should show no retry button for an empty state without docError", () => {
    const s = createSandbox({ ctx: { docId: "" } });
    expect(s.document.querySelector("#hrd-empty-retry")).toBeNull();
    expect(s.document.querySelector("#hrd-empty-new")).not.toBeNull();
    s.dispose();
  });
});

describe("theme options and resolution", () => {
  it("should escape custom theme names and ids in buildUiThemeOptionsHtml", () => {
    const s = createSandbox({
      ctx: {
        customThemes: [
          {
            id: 'evil"><script>x</script>',
            name: '"><img src=x onerror=alert(1)>',
            base: "light",
            vars: {},
            css: "",
          },
        ],
      },
    });
    const html = s.hrd.buildUiThemeOptionsHtml();
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
    s.dispose();
  });

  it("should fall back to light when prefs.uiTheme points at a missing theme", () => {
    const s = createSandbox({
      beforeLoad: (win) => {
        win.localStorage.setItem("hr_desktop_prefs_v3", JSON.stringify({ uiTheme: "ghost" }));
      },
    });
    s.hrd.applyPrefs();
    expect(s.document.body.getAttribute("data-hrd-theme")).toBe("light");
    expect(s.hrd.state.prefs.uiTheme).toBe("light");
    s.dispose();
  });

  it("should apply vars + css into a style element for a valid custom theme", () => {
    const s = createSandbox({
      beforeLoad: (win) => {
        win.localStorage.setItem("hr_desktop_prefs_v3", JSON.stringify({ uiTheme: "nord" }));
      },
      ctx: {
        customThemes: [
          {
            id: "nord",
            name: "Nord",
            base: "dark",
            vars: { "--hr-accent": "#88c0d0" },
            css: ".x{color:red}",
          },
        ],
      },
    });
    s.hrd.applyPrefs();
    const styleEl = mustGet(s.document, "#hr-desktop-custom-theme");
    expect(styleEl.textContent).toContain("--hr-accent: #88c0d0;");
    expect(styleEl.textContent).toContain(".x{color:red}");
    expect(s.document.body.getAttribute("data-hrd-theme")).toBe("dark");
    s.dispose();
  });
});

describe("title breadcrumb and export dispatch", () => {
  it("should escape HTML inside the docId in updateDocBadge", () => {
    const s = createSandbox({
      ctx: { docId: "a/<img src=x onerror=alert(1)>.html" },
    });
    s.hrd.updateDocBadge();
    const title = mustGet(s.document, "#hrd-overlay-title");
    expect(title.querySelector("img")).toBeNull();
    expect(title.innerHTML).toContain("&lt;img");
    s.dispose();
  });

  it("should call window.print for print and use bridge navigation for reveal/export", () => {
    const s = createSandbox({ ctx: { bridgeToken: "z", docId: "d.html" } });
    s.hrd.runExportAction("print");
    expect(s.print).toHaveBeenCalled();
    s.hrd.runExportAction("reveal");
    expect(s.window.location.href).toBe("http://hr-desktop.local/reveal?doc=d.html&t=z");
    s.hrd.runExportAction("pdf");
    expect(s.window.location.href).toBe("http://hr-desktop.local/export-pdf?doc=d.html&t=z");
    s.dispose();
  });

  it("should let only reveal through in empty-document mode", () => {
    const s = createSandbox({ ctx: { docId: "", bridgeToken: "z" } });
    s.hrd.showToast = vi.fn();
    s.hrd.runExportAction("pdf");
    expect(s.hrd.showToast).toHaveBeenCalledWith(
      "当前未打开文档，请先新建或打开一个 HTML 文件",
      true,
    );
    expect(s.window.location.hostname).not.toBe("hr-desktop.local");
    s.hrd.runExportAction("reveal");
    expect(s.window.location.href).toBe("http://hr-desktop.local/reveal?t=z");
    s.dispose();
  });
});
