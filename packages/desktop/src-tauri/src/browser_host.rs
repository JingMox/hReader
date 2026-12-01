//! `hr install-browser-host …` glue for the desktop shell.
//!
//! Same division as `doc_templates`: the shell never re-implements host
//! registration — it shells out to the bundled CLI and only owns the argv
//! shapes, the `--status` JSON parsing, and the bundled-extension directory
//! lookup. Pure module: no `tauri` imports (enforced by `scripts/check.sh`).

use std::path::{Path, PathBuf};

use serde_json::Value;

/// `hr install-browser-host --status --json`
pub fn status_args() -> [&'static str; 3] {
    ["install-browser-host", "--status", "--json"]
}

/// `hr install-browser-host --workspace <ws> --browser all --json`
/// The workspace is its own argv entry — spaces, quotes and `--` prefixes all
/// stay verbatim; no shell ever sees this line.
pub fn install_args(workspace: &Path) -> Vec<String> {
    vec![
        "install-browser-host".to_string(),
        "--workspace".to_string(),
        workspace.to_string_lossy().into_owned(),
        "--browser".to_string(),
        "all".to_string(),
        "--json".to_string(),
    ]
}

/// `hr install-browser-host --uninstall --json`
pub fn uninstall_args() -> [&'static str; 3] {
    ["install-browser-host", "--uninstall", "--json"]
}

/// One browser's install state, mirrored from the CLI `--status` contract.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct BrowserState {
    pub installed: bool,
    pub launcher_ok: bool,
}

/// The whole `--status` report reduced to what the settings section needs —
/// manifest paths, host paths and workspace paths are all dropped here.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HostStatus {
    pub chrome: BrowserState,
    pub edge: BrowserState,
    /// Verbatim from the CLI: `ok` | `missing` | `invalid`.
    pub registry: String,
    /// Registered workspaces reduced to their labels (basenames) — the report
    /// never carries a path, so neither does this struct.
    pub workspaces: Vec<String>,
    pub default_workspace_id: Option<String>,
    /// The CLI's own verdict on the invocation cwd: it compares the workspace's
    /// realpath against the registered paths, so a same-named dir elsewhere
    /// does not fake a registration (the shell never sees host paths to compare).
    pub workspace_registered: bool,
}

fn browser_state(value: Option<&Value>) -> BrowserState {
    BrowserState {
        installed: value
            .and_then(|row| row.get("installed"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        launcher_ok: value
            .and_then(|row| row.get("launcherOk"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }
}

/// Parse `hr install-browser-host --status --json` stdout:
/// `{"ok":true,"data":{"browsers":{…},"workspaces":[…],"defaultWorkspaceId":…,"registry":"…"}}`.
/// The envelope is strict (`ok:true` + a `data` object + a string `registry`);
/// the entries inside degrade to "not installed" instead of sinking the read.
pub fn parse_host_status(raw: &str) -> Result<HostStatus, String> {
    let value: Value = serde_json::from_str(raw)
        .map_err(|_| "hr install-browser-host --status 的输出不是 JSON".to_string())?;
    let object = value
        .as_object()
        .ok_or_else(|| "hr install-browser-host --status 的输出顶层不是对象".to_string())?;
    if object.get("ok").and_then(Value::as_bool) != Some(true) {
        let message = object
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("hr install-browser-host --status 失败");
        return Err(message.to_string());
    }
    let data = object.get("data").cloned().unwrap_or(Value::Null);
    let registry = data
        .get("registry")
        .and_then(Value::as_str)
        .ok_or_else(|| "hr install-browser-host --status 的输出缺少 registry".to_string())?
        .to_string();
    let browsers = data.get("browsers").cloned().unwrap_or(Value::Null);
    let workspaces = data
        .get("workspaces")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| row.get("label").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let default_workspace_id = data
        .get("defaultWorkspaceId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let workspace_registered = data
        .get("workspaceRegistered")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok(HostStatus {
        chrome: browser_state(browsers.get("chrome")),
        edge: browser_state(browsers.get("edge")),
        registry,
        workspaces,
        default_workspace_id,
        workspace_registered,
    })
}

/// The payload pushed to `__hrBrowserHostStatus`. Mirrors the CLI contract
/// (`browsers`/`registry`) plus its `workspaceRegistered` verdict — the CLI
/// compares real paths inside the registry, so the webview and the shell never
/// have to compare path strings (or, worse, basenames) themselves.
pub fn status_payload(status: &HostStatus) -> Value {
    serde_json::json!({
        "ok": true,
        "browsers": {
            "chrome": {
                "installed": status.chrome.installed,
                "launcherOk": status.chrome.launcher_ok,
            },
            "edge": {
                "installed": status.edge.installed,
                "launcherOk": status.edge.launcher_ok,
            },
        },
        "registry": status.registry,
        "workspaceRegistered": status.workspace_registered,
    })
}

/// Extract `code` from a CLI `--json` error envelope — an English identifier,
/// safe to show in a toast. Anything else yields nothing and the caller falls
/// back to its own wording (raw CLI text is never echoed: it may carry paths).
pub fn cli_error_code(raw: &str) -> Option<String> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let code = value.get("code").and_then(Value::as_str)?;
    if code.is_empty() {
        None
    } else {
        Some(code.to_string())
    }
}

/// Where the bundled extension lives, in order: the packaged resource next to
/// the exe (per-platform bundle layouts), the dev-time copy
/// `prepare-resources.mjs` drops under `src-tauri/resources/`, and the
/// package's own `dist/` as the last dev fallback. `exists` is injectable so
/// the search order is testable without touching the real fs.
pub fn extension_dir_in(
    exe_dir: Option<&Path>,
    manifest_dir: &Path,
    exists: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    if let Some(dir) = exe_dir {
        for rel in [
            "../Resources/resources/browser-extension",
            "../Resources/browser-extension",
            "resources/browser-extension",
        ] {
            let candidate = dir.join(rel);
            if exists(&candidate.join("manifest.json")) {
                return Some(candidate);
            }
        }
    }
    for rel in [
        "resources/browser-extension",
        "../../browser-extension/dist",
    ] {
        let candidate = manifest_dir.join(rel);
        if exists(&candidate.join("manifest.json")) {
            return Some(candidate);
        }
    }
    None
}

/// The real lookup. `None` means the bundle isn't on this machine (dev
/// checkout without a build, or a resource layout we don't know yet).
pub fn extension_dir() -> Option<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    extension_dir_in(
        exe_dir.as_deref(),
        Path::new(env!("CARGO_MANIFEST_DIR")),
        &|path: &Path| path.is_file(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argv_shapes_are_frozen_and_verbatim() {
        assert_eq!(
            status_args(),
            ["install-browser-host", "--status", "--json"]
        );
        assert_eq!(
            uninstall_args(),
            ["install-browser-host", "--uninstall", "--json"]
        );
        assert_eq!(
            install_args(Path::new("/ws/我的 库\"q")),
            [
                "install-browser-host",
                "--workspace",
                "/ws/我的 库\"q",
                "--browser",
                "all",
                "--json"
            ]
        );
        // A workspace that looks like a flag stays its own argv entry.
        assert_eq!(
            install_args(Path::new("--workspace")),
            [
                "install-browser-host",
                "--workspace",
                "--workspace",
                "--browser",
                "all",
                "--json"
            ]
        );
    }

    #[test]
    fn parses_the_status_envelope() {
        let raw = r#"{"ok":true,"data":{"browsers":{"chrome":{"installed":true,"launcherOk":true},"edge":{"installed":false,"launcherOk":false}},"workspaces":[{"id":"lib","label":"lib"}],"defaultWorkspaceId":"lib","registry":"ok","workspaceRegistered":true}}"#;
        let status = parse_host_status(raw).expect("valid envelope must parse");
        assert_eq!(
            status.chrome,
            BrowserState {
                installed: true,
                launcher_ok: true
            }
        );
        assert_eq!(status.edge, BrowserState::default());
        assert_eq!(status.registry, "ok");
        assert_eq!(status.workspaces, vec!["lib".to_string()]);
        assert_eq!(status.default_workspace_id.as_deref(), Some("lib"));
        assert!(status.workspace_registered);
    }

    #[test]
    fn parse_errors_surface_the_envelope_message_or_a_shape_error() {
        assert_eq!(
            parse_host_status(r#"{"ok":false,"code":"io_failure","message":"读不了"}"#)
                .expect_err("ok:false must fail"),
            "读不了"
        );
        assert!(parse_host_status("not json").is_err());
        assert!(parse_host_status("[1]").is_err());
        assert!(parse_host_status(r#"{"ok":false}"#).is_err());
        // registry is part of the contract — an ok:true without it is malformed.
        assert!(parse_host_status(r#"{"ok":true,"data":{"browsers":{}}}"#).is_err());
        assert!(parse_host_status(r#"{"ok":true}"#).is_err());
    }

    #[test]
    fn malformed_fields_degrade_to_not_installed() {
        let status = parse_host_status(
            r#"{"ok":true,"data":{"browsers":{"chrome":{"installed":"yes"},"edge":null},"workspaces":[{"id":"x"},2,{"label":"ws"}],"defaultWorkspaceId":7,"registry":"invalid"}}"#,
        )
        .expect("lenient fields degrade instead of sinking");
        assert_eq!(status.chrome, BrowserState::default());
        assert_eq!(status.edge, BrowserState::default());
        assert_eq!(status.workspaces, vec!["ws".to_string()]);
        assert_eq!(status.default_workspace_id, None);
        let bare = parse_host_status(r#"{"ok":true,"data":{"registry":"missing"}}"#)
            .expect("no browsers key still parses");
        assert_eq!(bare.chrome, BrowserState::default());
    }

    #[test]
    fn workspace_registered_takes_the_cli_verdict_not_the_labels() {
        // The registered "lib" label could match a same-named dir anywhere —
        // only the CLI's realpath comparison is trusted, so the field parses
        // verbatim and everything else defaults to false.
        assert!(
            parse_host_status(r#"{"ok":true,"data":{"registry":"ok","workspaceRegistered":true}}"#)
                .expect("verdict parses")
                .workspace_registered
        );
        assert!(
            !parse_host_status(r#"{"ok":true,"data":{"registry":"ok"}}"#)
                .expect("absent key still parses")
                .workspace_registered
        );
        assert!(
            !parse_host_status(
                r#"{"ok":true,"data":{"registry":"ok","workspaceRegistered":"yes"}}"#
            )
            .expect("non-bool degrades")
            .workspace_registered
        );
    }

    #[test]
    fn status_payload_mirrors_the_cli_contract_plus_registration() {
        let payload = status_payload(&HostStatus {
            chrome: BrowserState {
                installed: true,
                launcher_ok: false,
            },
            registry: "ok".to_string(),
            workspace_registered: true,
            ..HostStatus::default()
        });
        assert_eq!(
            payload,
            serde_json::json!({
                "ok": true,
                "browsers": {
                    "chrome": {"installed": true, "launcherOk": false},
                    "edge": {"installed": false, "launcherOk": false}
                },
                "registry": "ok",
                "workspaceRegistered": true
            })
        );
    }

    #[test]
    fn cli_error_code_reads_only_the_envelope() {
        assert_eq!(
            cli_error_code(r#"{"ok":false,"code":"not_configured","message":"x"}"#).as_deref(),
            Some("not_configured")
        );
        assert_eq!(cli_error_code("plain stderr"), None);
        assert_eq!(cli_error_code(r#"{"ok":false,"code":""}"#), None);
        assert_eq!(cli_error_code(r#"{"ok":true}"#), None);
    }

    #[test]
    fn extension_dir_prefers_packaged_layouts_then_dev_copies() {
        let exe = Path::new("/Applications/hReader.app/Contents/MacOS");
        let packaged_hit = exe.join("../Resources/resources/browser-extension/manifest.json");
        assert_eq!(
            extension_dir_in(Some(exe), Path::new("/repo"), &|p| p == packaged_hit),
            Some(exe.join("../Resources/resources/browser-extension"))
        );
        let exe2 = Path::new("/usr/bin");
        let flat_hit = exe2.join("resources/browser-extension/manifest.json");
        assert_eq!(
            extension_dir_in(Some(exe2), Path::new("/repo"), &|p| p == flat_hit),
            Some(exe2.join("resources/browser-extension"))
        );
        let manifest = Path::new("/repo/packages/desktop/src-tauri");
        let dev_hit = manifest.join("resources/browser-extension/manifest.json");
        assert_eq!(
            extension_dir_in(None, manifest, &|p| p == dev_hit),
            Some(manifest.join("resources/browser-extension"))
        );
        let dist_hit = manifest.join("../../browser-extension/dist/manifest.json");
        assert_eq!(
            extension_dir_in(None, manifest, &|p| p == dist_hit),
            Some(manifest.join("../../browser-extension/dist"))
        );
        assert_eq!(extension_dir_in(None, manifest, &|_| false), None);
    }
}
