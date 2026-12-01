//! Serialization of the workbench context injected into the Webview, plus script assembly.

use serde::Serialize;

use super::themes::CustomTheme;
use super::tree::TreeNode;

const WORKBENCH_CSS: &str = include_str!("../../../webview/workbench.css");

// The assembly order is deterministic: base state and constants first, then feature modules in dependency order, and finally the entry point and shortcuts.
const WORKBENCH_JS_MODULES: &[&str] = &[
    include_str!("../../../webview/state.js"),
    include_str!("../../../webview/components.js"),
    include_str!("../../../webview/theme.js"),
    include_str!("../../../webview/tree.js"),
    include_str!("../../../webview/editor-dom.js"),
    include_str!("../../../webview/editor-ops.js"),
    include_str!("../../../webview/source-view.js"),
    include_str!("../../../webview/overlay.js"),
    include_str!("../../../webview/modals.js"),
    include_str!("../../../webview/sidebar.js"),
    include_str!("../../../webview/statusbar.js"),
    include_str!("../../../webview/immersive.js"),
    include_str!("../../../webview/menu-shortcuts.js"),
    include_str!("../../../webview/bootstrap.js"),
];

/// A single document failing to open: only that document is blocked, the file tree still works.
/// Why `hr serve` cannot come up is decided by core/CLI (classification, rejection code); the shell only carries it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocError {
    pub doc_id: String,
    pub message: String,
}

/// The workbench context injected into the frontend (synced to `window.__HR_DESKTOP_CTX__` via `initialization_script` and `on_page_load`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchContext {
    pub workspace: String,
    pub doc_id: String,
    pub files: Vec<String>,
    pub tree: Vec<TreeNode>,
    pub custom_themes: Vec<CustomTheme>,
    pub is_macos: bool,
    /// When `Some`, no document is currently open: the frontend renders "this document cannot be opened" in the body area.
    pub doc_error: Option<DocError>,
    /// Default template id from settings: `None` = new documents use the blank path.
    pub default_template: Option<String>,
    /// Session token for native bridge navigations (`hr-desktop.local`): page JS must echo it back before the shell honors it.
    /// **Only delivered via `sync_payload_js`** (`win.eval` only runs in the main frame); in `init_script`
    /// this field is always the empty string — see the comment there.
    pub bridge_token: String,
}

fn serialize_context(ctx: &WorkbenchContext) -> String {
    // The payload lands verbatim in the HTML <script> slot: theme names, docError text and file
    // names are all attacker-controllable, and a `</script>` inside would terminate the init script
    // early — an injection. In JSON strings `\/` and `/` are equivalent.
    serde_json::to_string(ctx)
        .expect("serializing WorkbenchContext must not fail")
        .replace("</", "<\\/")
}

/// Serialize the live workbench context, used to refresh frontend document and workspace state on `on_page_load`.
pub fn sync_payload_js(ctx: &WorkbenchContext) -> String {
    let payload = serialize_context(ctx);
    format!("window.__hrDesktopSync && window.__hrDesktopSync({payload});")
}

/// Build the complete initialization script injected into the Webview window.
///
/// **The bridge token never goes into the init script**: `initialization_script` on WebView2
/// (Windows) injects into all frames — including the sandboxed iframe of a foreign document (wry's
/// `for_main_frame_only` is ineffective on Windows). A foreign page holding the token could forge
/// `hr-desktop.local/bridge?t=…` and trigger native actions.
/// So the token is blanked here; the real value only travels via `sync_payload_js` (`win.eval`
/// only runs in the main frame).
/// On macOS WKUserScript is already for_main_frame_only — this is least-privilege made consistent across platforms.
pub fn init_script(ctx: &WorkbenchContext) -> String {
    let mut sanitized = ctx.clone();
    sanitized.bridge_token = String::new();
    let payload = serialize_context(&sanitized);
    let css_literal = serde_json::to_string(WORKBENCH_CSS)
        .expect("serializing the CSS string must not fail")
        .replace("</", "<\\/");

    let mut script = String::with_capacity(
        payload.len()
            + css_literal.len()
            + WORKBENCH_JS_MODULES.iter().map(|m| m.len()).sum::<usize>()
            + 512,
    );
    script.push_str("window.__HR_DESKTOP_CTX__ = ");
    script.push_str(&payload);
    script.push_str(";\n(() => {\n  \"use strict\";\n  if (window.__HR_DESKTOP_INSTALLED__) return;\n  window.__HR_DESKTOP_INSTALLED__ = true;\n  window.__hrd = { css: ");
    script.push_str(&css_literal);
    script.push_str(" };\n");
    for module in WORKBENCH_JS_MODULES {
        script.push_str("  {\n");
        script.push_str(module);
        if !module.ends_with('\n') {
            script.push('\n');
        }
        script.push_str("  }\n");
    }
    script.push_str("  delete window.__hrd;\n})();\n");
    script
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workbench::TreeEntryKind;

    #[test]
    fn init_script_embeds_typora_workbench_markers_and_handlers() {
        let ctx = WorkbenchContext {
            workspace: "/tmp/ws".to_string(),
            doc_id: "demo.html".to_string(),
            files: vec!["demo.html".to_string()],
            tree: vec![TreeNode {
                name: "demo.html".to_string(),
                path: "demo.html".to_string(),
                kind: TreeEntryKind::File,
                children: Vec::new(),
                assets: Vec::new(),
                title: None,
                entry: None,
                hidden: false,
            }],
            custom_themes: vec![CustomTheme {
                id: "nord".to_string(),
                name: "Nord".to_string(),
                base: "dark".to_string(),
                vars: vec![("--hr-accent".to_string(), "#88c0d0".to_string())],
                css: String::new(),
            }],
            is_macos: true,
            default_template: None,
            bridge_token: "t".to_string(),
            doc_error: None,
        };
        let script = init_script(&ctx);
        assert!(script.contains("window.__HR_DESKTOP_CTX__"));
        assert!(script.contains("\"docId\":\"demo.html\""));
        assert!(script.contains("\"kind\":\"file\""));
        assert!(script.contains("\"vars\":{\"--hr-accent\":\"#88c0d0\"}"));
        assert!(script.contains("\"isMacos\":true"));
        assert!(script.contains("__hrMenuAction"));
        assert!(script.contains("hrd-source-pane"));
        assert!(script.contains("hrd-block-gutter"));
        assert!(script.contains("hrd-notes-open"));
        assert!(script.contains("hrd-sb-hotzone"));
        assert!(script.contains("hrd-overlay-title"));
        assert!(script.contains("hrd-set-barstyle"));
        assert!(script.contains("bottomBarStyle"));
        assert!(script.contains("hrd-empty-state"));
        assert!(script.contains("renderEmptyState"));
        assert!(script.contains("isEmptyMode"));
        assert!(script.contains("data-tauri-drag-region"));
        assert!(script.contains("/reauth"));
        assert!(script.contains(
            "window.__hrDesktopSync = (nextCtx) => {\n  if (checkUnauthorizedRecovery()) return;\n  setupWorkbench();"
        ));
        assert!(sync_payload_js(&ctx).contains("window.__hrDesktopSync"));
    }

    /// The injected script lands verbatim in the HTML script slot: every `</` sequence in the
    /// payload (which theme names, docError text and file paths can all carry) must be written as
    /// `<\/`, or `</script>` would truncate the init script outright and attacker-controlled theme
    /// JSON could inject arbitrary code into the webview.
    #[test]
    fn payloads_never_emit_a_literal_close_tag_sequence() {
        let ctx = WorkbenchContext {
            workspace: "/tmp/ws".to_string(),
            doc_id: String::new(),
            files: vec!["a.html".to_string()],
            tree: vec![],
            custom_themes: vec![CustomTheme {
                id: "evil".to_string(),
                name: "</SCRIPT><img src=x onerror=alert(1)>".to_string(),
                base: "light".to_string(),
                vars: vec![("--x".to_string(), "</script>".to_string())],
                css: "a{}</script><script>alert(2)</script>".to_string(),
            }],
            is_macos: true,
            default_template: None,
            bridge_token: "t".to_string(),
            doc_error: Some(DocError {
                doc_id: "bad.html".to_string(),
                message: "</script><script>alert(3)</script>".to_string(),
            }),
        };
        for js in [init_script(&ctx), sync_payload_js(&ctx)] {
            assert!(
                !js.to_ascii_lowercase().contains("</script"),
                "unescaped </script in the script: {js}"
            );
        }
    }

    /// The bridge token only syncs via the main-frame eval: `init_script` on Windows/WebView2 is
    /// injected into foreign document iframes, and any token appearing there could be read by
    /// foreign scripts to forge bridge navigations.
    #[test]
    fn init_script_never_embeds_the_bridge_token() {
        let ctx = WorkbenchContext {
            workspace: "/tmp/ws".to_string(),
            doc_id: "demo.html".to_string(),
            files: vec!["demo.html".to_string()],
            tree: vec![],
            custom_themes: vec![],
            is_macos: true,
            default_template: None,
            bridge_token: "s3cr3t-bridge-token".to_string(),
            doc_error: None,
        };
        let script = init_script(&ctx);
        assert!(
            !script.contains("s3cr3t-bridge-token"),
            "init script leaked the bridge token: a sandboxed iframe could read it"
        );
        assert!(
            script.contains("\"bridgeToken\":\"\""),
            "the bridge token in the init payload must be blanked: {script}"
        );
        // The real value for the main frame is delivered by sync eval (evaluate_script does not inject into subframes).
        assert!(sync_payload_js(&ctx).contains("s3cr3t-bridge-token"));
    }

    /// The frontend reads the token as `ctx.bridgeToken` (camelCase) — if `rename_all` ever
    /// breaks, the field becomes `bridge_token`, the page gets undefined, and every native action dies.
    #[test]
    fn sync_payload_carries_the_token_under_the_js_field_name() {
        let ctx = WorkbenchContext {
            workspace: "/tmp/ws".to_string(),
            doc_id: "demo.html".to_string(),
            files: vec![],
            tree: vec![],
            custom_themes: vec![],
            is_macos: true,
            default_template: None,
            bridge_token: "tok-3".to_string(),
            doc_error: None,
        };
        let js = sync_payload_js(&ctx);
        assert!(
            js.contains("\"bridgeToken\":\"tok-3\""),
            "the token field in the sync payload must be named bridgeToken: {js}"
        );
        assert!(
            !js.contains("bridge_token"),
            "a snake_case field name would starve the page side: {js}"
        );
    }

    #[test]
    fn doc_error_reaches_the_frontend_as_camel_case_payload() {
        let ctx = WorkbenchContext {
            workspace: "/tmp/ws".to_string(),
            doc_id: String::new(),
            files: vec!["bad.html".to_string()],
            tree: vec![],
            custom_themes: vec![],
            is_macos: true,
            default_template: None,
            bridge_token: "t".to_string(),
            doc_error: Some(DocError {
                doc_id: "bad.html".to_string(),
                message: "hr serve 拒绝了这份文档：invalid_document".to_string(),
            }),
        };
        let script = init_script(&ctx);
        assert!(script.contains(
            "\"docError\":{\"docId\":\"bad.html\",\"message\":\"hr serve 拒绝了这份文档：invalid_document\"}"
        ));
        // The frontend renders the body-area error message from docError (the empty-state branch in sidebar.js).
        assert!(script.contains("docError"));
    }
}
