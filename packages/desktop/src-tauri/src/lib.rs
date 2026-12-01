//! hReader desktop shell: wires up "locate `hr` → spawn/reuse the local daemon → navigate the
//! webview to `/s/<docId>?t=…`".
//!
//! The pure-logic modules (`options`/`open_arg`/`cli_locate`/`daemon_file`/`spawn_decision`/
//! `child_registry`/`shortcut`/`url_build`/`redact`) touch no syscalls; `supervisor`/`smoke`/`window`
//! are the side-effect layer.

pub mod browser_host;
pub mod child_registry;
pub mod cli_locate;
pub mod daemon_file;
pub mod doc_templates;
/// Test-only guard for the exec-write/spawn ETXTBSY race; see the module for
/// why it must be reachable from `tests/` binaries (hence not `#[cfg(test)]`).
#[cfg(any(test, debug_assertions))]
#[doc(hidden)]
pub mod exec_guard;
pub mod open_arg;
pub mod options;
pub mod redact;
pub mod settings;
pub mod shortcut;
pub mod signals;
pub mod spawn_decision;
pub mod supervisor;
pub mod url_build;
pub mod workbench;

mod smoke;
mod window;

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cli_locate::LocateError;
use daemon_file::BadDaemonFile;
use open_arg::{Action, OpenArgError};
use options::ShellOptions;
use spawn_decision::{decide, recheck, Conflict, Decision, Probe, RecheckError};
use supervisor::{Daemon, SuperviseError, SystemProbe};
use url_build::PathError;

/// The single entry point for reaping: all three exit paths (`--hold`, normal GUI exit, GUI
/// window close) call it.
///
/// Idempotent: after `take()` removes the `Daemon`, `Drop` runs only once, so one more call site
/// is just one more no-op.
#[derive(Clone)]
pub struct Reaper {
    slot: Arc<Mutex<Option<Daemon>>>,
}

impl Reaper {
    pub fn new(daemon: Daemon) -> Self {
        Self {
            slot: Arc::new(Mutex::new(Some(daemon))),
        }
    }

    pub fn reap(&self) {
        let taken = match self.slot.lock() {
            Ok(mut slot) => slot.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        drop(taken);
    }
}

/// The product of one launch: the daemon handle (with reaping ability) plus the address and workspace context the webview should go to.
pub struct Session {
    pub daemon: Reaper,
    pub url: String,
    pub reader_url: Option<String>,
    pub port: u16,
    pub token: String,
    pub workspace: PathBuf,
    pub doc_id: String,
    pub cli: PathBuf,
    /// The signal subscription lives as long as the session: it was installed during `connect`, and dropping it early would be like never installing it.
    _signals: signals::SignalSubscription,
}

#[derive(Debug)]
pub enum StartupError {
    Open(OpenArgError),
    Locate(LocateError),
    DaemonFile(BadDaemonFile),
    Conflict(Conflict),
    Supervise(SuperviseError),
    NoDocument(PathBuf),
    BadDocId(PathError),
    DaemonGone,
    HomeUnwritable(PathBuf),
}

impl std::fmt::Display for StartupError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Open(OpenArgError::MissingValue) => {
                write!(formatter, "--open 后面要跟一个文档路径")
            }
            Self::Open(OpenArgError::OutsideWorkspace { path }) => {
                write!(formatter, "文档 {path} 不在 workspace 内")
            }
            Self::Open(OpenArgError::NotHtmlDocument { path }) => {
                write!(formatter, "{path} 不是 .html/.htm 文档")
            }
            Self::Locate(LocateError::ExplicitMissing(path)) => {
                write!(formatter, "--cli-path 指向的 {} 不存在", path.display())
            }
            Self::Locate(LocateError::NotFound) => write!(
                formatter,
                "找不到 hr CLI：装一下 @hreader/cli，或用 --cli-path / HREADER_CLI 指定"
            ),
            Self::DaemonFile(bad) => write!(formatter, "{}: {}", bad.path().display(), bad),
            Self::Conflict(Conflict::NotAnHreaderDaemon) => {
                write!(formatter, "端口被非 hReader 进程占着：换一个端口或先关掉它")
            }
            Self::Conflict(Conflict::PortOwnedByOther) => {
                write!(
                    formatter,
                    "daemon.json 里的端口被别的进程占着：删掉它或换一个端口"
                )
            }
            Self::Supervise(error) => write!(formatter, "{error}"),
            Self::NoDocument(workspace) => {
                write!(formatter, "{} 里没有 .html 文档可打开", workspace.display())
            }
            Self::BadDocId(error) => write!(formatter, "{error}"),
            Self::DaemonGone => {
                write!(formatter, "daemon 在打开窗口前退出了：再启动一次试试")
            }
            Self::HomeUnwritable(home) => {
                write!(
                    formatter,
                    "建不出壳自己的数据目录 {}：检查权限",
                    home.display()
                )
            }
        }
    }
}

/// Entry point of the whole shell: `--smoke` takes the windowless path, everything else opens a window.
pub fn run(argv: &[String]) -> i32 {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let home = match default_home() {
        Ok(home) => home,
        Err(reason) => {
            eprintln!("{reason}");
            return 1;
        }
    };
    let mut options = match options::parse(argv, &cwd, &home) {
        Ok(options) => options,
        Err(error) => {
            eprintln!("参数有误：{error}");
            return 1;
        }
    };
    if options.smoke {
        return smoke::run(argv, &options);
    }
    // Must be installed before `connect()`: inside `connect` there is a "spawned but not yet owned"
    // window (up to `READY_TIMEOUT`), and a SIGTERM landing in it leaves nobody to reap. In type
    // terms, `connect_with` must accept this token.
    let _before_connect = signals::watch();
    prepare_gui_launch(argv, &cwd, &mut options);
    if let Some(seconds) = options.hold {
        return hold(argv, &options, Duration::from_secs(seconds));
    }
    match connect(argv, &options, _before_connect) {
        Ok(session) => {
            save_last_workspace(&options.home, &session.workspace);
            window::run(window::LaunchTarget::Session(session))
        }
        Err(StartupError::NoDocument(_)) => match locate_cli(&options) {
            Ok(cli) => {
                save_last_workspace(&options.home, &options.workspace);
                window::run(window::LaunchTarget::Empty {
                    workspace: options.workspace,
                    cli,
                })
            }
            Err(cli_err) => fail_with_native_error(&cli_err.to_string()),
        },
        Err(StartupError::Supervise(error)) => match locate_cli(&options) {
            Ok(cli) => {
                save_last_workspace(&options.home, &options.workspace);
                // Re-run the same document_of path as in connect to recover the document that
                // failed to come up. A failed `hr serve` only blocks this one document: the
                // workspace still opens and the file tree works.
                let doc_id = open_arg::action_of(argv, &options.workspace)
                    .ok()
                    .and_then(|action| document_of(&action, &options.workspace).ok())
                    .unwrap_or_default();
                window::run(window::LaunchTarget::DocError {
                    workspace: options.workspace,
                    cli,
                    doc_id,
                    message: error.to_string(),
                })
            }
            Err(cli_err) => fail_with_native_error(&cli_err.to_string()),
        },
        Err(error) => fail_with_native_error(&error.to_string()),
    }
}

fn fail_with_native_error(message: &str) -> i32 {
    eprintln!("{message}");
    show_native_error("hReader 启动失败", message);
    1
}

fn has_flag(argv: &[String], flag: &str) -> bool {
    argv.iter().any(|token| token == flag)
}

fn raw_doc_arg(argv: &[String]) -> Option<&str> {
    if let Some(idx) = argv.iter().position(|token| token == "--open") {
        return argv.get(idx + 1).map(String::as_str);
    }
    let mut index = 0;
    while index < argv.len() {
        let token = argv[index].as_str();
        if options::VALUE_FLAGS.contains(&token) {
            index += 2;
            continue;
        }
        if !token.starts_with('-') {
            return Some(token);
        }
        index += 1;
    }
    None
}

const LAST_WORKSPACE_FILE: &str = "last-workspace.txt";

pub(crate) fn is_filesystem_root(path: &Path) -> bool {
    path.parent().is_none()
}

pub(crate) fn save_last_workspace(home: &Path, workspace: &Path) {
    if is_filesystem_root(workspace) || !workspace.is_dir() {
        return;
    }
    if std::fs::create_dir_all(home).is_ok() {
        let _ = std::fs::write(
            home.join(LAST_WORKSPACE_FILE),
            workspace.to_string_lossy().as_bytes(),
        );
    }
}

pub(crate) fn load_last_workspace(home: &Path) -> Option<PathBuf> {
    let raw = std::fs::read_to_string(home.join(LAST_WORKSPACE_FILE)).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = PathBuf::from(trimmed);
    if path.is_dir() && !is_filesystem_root(&path) {
        Some(path)
    } else {
        None
    }
}

fn default_gui_workspace(home: &Path) -> Option<PathBuf> {
    if let Some(last) = load_last_workspace(home) {
        return Some(last);
    }
    let home_root = home_from_env(|name| std::env::var_os(name)).ok()?;
    let docs_dir = home_root.join("Documents").join("hReader");
    if std::fs::create_dir_all(&docs_dir).is_ok() {
        return Some(docs_dir);
    }
    None
}

/// If the shell's private directory still records a daemon belonging to **another workspace**, stop it first so a newly opened document/workspace is not rejected by the old daemon.
pub(crate) fn clear_other_workspace_daemon(home: &Path, target_workspace: &Path) {
    clear_other_workspace_daemon_with(home, target_workspace, &SystemProbe, &|pid| {
        supervisor::stop_pid(pid)
    });
}

/// Implementation with the probe and kill action injected: the pid in `daemon.json` may have been
/// reused by the OS long ago — only if `/healthz` is still answered by that pid is it proven to be
/// "the daemon we recorded"; otherwise only the stale file is cleared and a foreign process never
/// gets a SIGTERM.
pub(crate) fn clear_other_workspace_daemon_with(
    home: &Path,
    target_workspace: &Path,
    probe: &dyn Probe,
    stop: &dyn Fn(u32),
) {
    let file = daemon_file::daemon_file_in(home);
    let Ok(daemon_file::DaemonState::Present(info)) = daemon_file::read_daemon(&file) else {
        return;
    };
    if info.workspace == target_workspace {
        return;
    }
    if probe.health_pid(info.port) == Some(info.pid) {
        stop(info.pid);
        std::thread::sleep(Duration::from_millis(120));
    }
    let _ = std::fs::remove_file(&file);
}

fn prepare_gui_launch(argv: &[String], cwd: &Path, options: &mut ShellOptions) {
    if !has_flag(argv, "--workspace") {
        if let Some(raw_doc) = raw_doc_arg(argv) {
            let candidate = Path::new(raw_doc);
            let abs = if candidate.is_absolute() {
                candidate.to_path_buf()
            } else {
                cwd.join(candidate)
            };
            if abs.is_file() {
                if let Some(parent) = abs.parent() {
                    options.workspace = parent.to_path_buf();
                }
            }
        } else if is_filesystem_root(&options.workspace)
            || workbench::list_html_files(&options.workspace).is_empty()
        {
            if let Some(fallback_ws) = default_gui_workspace(&options.home) {
                options.workspace = fallback_ws;
            }
        }
    }
    clear_other_workspace_daemon(&options.home, &options.workspace);
}

#[cfg(target_os = "macos")]
fn show_native_error(title: &str, message: &str) {
    let script = format!(
        "display alert {:?} message {:?} as critical",
        title, message
    );
    let _ = std::process::Command::new("osascript")
        .arg("-e")
        .arg(script)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

#[cfg(not(target_os = "macos"))]
fn show_native_error(_title: &str, _message: &str) {}

/// `--hold <secs>`: no window — run for a fixed time or until SIGTERM/SIGINT, giving signal handling a testable target.
fn hold(argv: &[String], options: &ShellOptions, timeout: Duration) -> i32 {
    let session = match connect(argv, options, signals::watch()) {
        Ok(session) => session,
        Err(error) => {
            eprintln!("{error}");
            return 1;
        }
    };
    signals::watch();
    signals::wait_or_timeout(timeout);
    session.daemon.reap();
    0
}

/// Locate + probe + spawn/reuse, then assemble the webview's first address.
///
/// `subscription` must be obtained by the caller via `signals::watch()` first: this function
/// contains the "spawned but not yet owned" window, and once the ordering is written into the
/// signature, "connect before watch" becomes a compile error instead of a convention someone
/// has to remember.
pub fn connect(
    argv: &[String],
    options: &ShellOptions,
    subscription: signals::SignalSubscription,
) -> Result<Session, StartupError> {
    connect_with(argv, options, &SystemProbe, subscription)
}

/// The probing ability is injectable: scenarios like "decided to reuse, but the port changed hands
/// before real navigation" can only be reproduced with a fake probe.
/// The `signals` argument is ordering insurance, not configuration: the only way to get one is to
/// call `signals::watch()` first.
pub fn connect_with(
    argv: &[String],
    options: &ShellOptions,
    probe: &dyn Probe,
    signals: signals::SignalSubscription,
) -> Result<Session, StartupError> {
    let action = open_arg::action_of(argv, &options.workspace).map_err(StartupError::Open)?;
    // Even without a document argument there must be a docId: only `/s/<docId>?t=` hands out the cookie, `/` does not.
    let doc_id = document_of(&action, &options.workspace)?;
    let cli = locate_cli(options)?;
    let state = daemon_file::read_daemon(&daemon_file::daemon_file_in(&options.home))
        .map_err(StartupError::DaemonFile)?;

    let app_dir = supervisor::default_app_dir();
    let daemon = match decide(&state, probe) {
        Decision::Reuse(info) => {
            // TOCTOU: after the decision and before the token-bearing navigation we must verify once more, or whoever grabbed the port gets to see `?t=`.
            match recheck(&info, probe) {
                Ok(()) => Daemon::adopted(info),
                Err(RecheckError::Conflicted(conflict)) => {
                    return Err(StartupError::Conflict(conflict))
                }
                Err(RecheckError::Gone) => return Err(StartupError::DaemonGone),
            }
        }
        Decision::Conflicted(conflict) => return Err(StartupError::Conflict(conflict)),
        Decision::Spawn { .. } => {
            // The shell's own home may not exist yet (first launch); `hr serve --home` requires the
            // directory to already exist (otherwise a mistyped home becomes an invisible new home),
            // so the shell creates it first.
            std::fs::create_dir_all(&options.home)
                .map_err(|_| StartupError::HomeUnwritable(options.home.clone()))?;
            Daemon::spawn_with_app(
                &cli,
                &doc_id,
                &options.workspace,
                &options.home,
                options.port,
                app_dir.as_deref(),
            )
            .map_err(StartupError::Supervise)?
        }
    };

    let info = daemon.info().clone();
    let url = url_build::bootstrap_url(info.port, &doc_id, &info.token)
        .map_err(StartupError::BadDocId)?;
    let reader_url = app_dir.map(|_| url_build::reader_url(info.port, &info.token));
    Ok(Session {
        daemon: Reaper::new(daemon),
        url,
        reader_url,
        port: info.port,
        token: info.token,
        workspace: options.workspace.clone(),
        doc_id,
        cli,
        _signals: signals,
    })
}

pub(crate) fn fallback_cli_path() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            for rel in [
                "../Resources/resources/cli/cli.mjs",
                "../Resources/cli/cli.mjs",
                "../Resources/cli/hr.mjs",
                "resources/cli/cli.mjs",
                "resources/cli/hr.mjs",
            ] {
                let bundled = exe_dir.join(rel);
                if bundled.is_file() {
                    return Some(bundled);
                }
            }
        }
    }
    #[cfg(target_os = "linux")]
    for sys_cli in [
        "/usr/lib/hReader/resources/cli/cli.mjs",
        "/usr/lib/hreader-desktop/resources/cli/cli.mjs",
    ] {
        let candidate = Path::new(sys_cli);
        if candidate.is_file() {
            return Some(candidate.to_path_buf());
        }
    }
    let repo_hr =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../skills/hreader/scripts/hr.mjs");
    if repo_hr.is_file() {
        return repo_hr.canonicalize().ok().or(Some(repo_hr));
    }
    None
}

/// CLI locating shared by the GUI and `--smoke`: fall back to the bundled resource when `--cli-path`/`HREADER_CLI`/PATH all come up empty.
pub(crate) fn locate_cli(options: &ShellOptions) -> Result<PathBuf, StartupError> {
    let env_cli = std::env::var_os("HREADER_CLI").map(PathBuf::from);
    let path_var = std::env::var("PATH").ok();
    locate_cli_with(options, env_cli.as_deref(), path_var.as_deref())
}

/// Implementation with the environment injectable: `--smoke` and the GUI must agree exactly on "what to do when nothing is found".
pub(crate) fn locate_cli_with(
    options: &ShellOptions,
    env_cli: Option<&Path>,
    path_var: Option<&str>,
) -> Result<PathBuf, StartupError> {
    match cli_locate::locate(
        options.cli_path.as_deref(),
        env_cli,
        path_var,
        &|candidate: &Path| candidate.is_file(),
    ) {
        Ok(located) => Ok(located.cli),
        Err(LocateError::NotFound) if options.cli_path.is_none() => {
            fallback_cli_path().ok_or(StartupError::Locate(LocateError::NotFound))
        }
        Err(error) => Err(StartupError::Locate(error)),
    }
}

/// The default document for `hr serve` when no document argument is given: the first `.html` in the workspace (sorted by name, including subfolders).
pub(crate) fn document_of(action: &Action, workspace: &Path) -> Result<String, StartupError> {
    if let Action::OpenDocument { doc_id } = action {
        return Ok(doc_id.clone());
    }
    if is_filesystem_root(workspace) {
        return Err(StartupError::NoDocument(workspace.into()));
    }
    workbench::list_html_files(workspace)
        .into_iter()
        .next()
        .ok_or_else(|| StartupError::NoDocument(workspace.into()))
}

/// The shell says exactly one human-readable thing to the outside; `Display` contains no token, so it is used directly.
pub(crate) fn startup_message(error: &StartupError) -> String {
    error.to_string()
}

/// The shell's data directory: `HOME` first; on Windows the conventional variable is `USERPROFILE`.
///
/// **Never falls back to `"."`**: that would write `daemon.json` into the cwd (possibly any repo),
/// which is exactly the pollution W7 guards against. When both variables are absent the only
/// option is to fail — the shell itself does not know where its state belongs.
pub fn default_home() -> Result<PathBuf, String> {
    home_from_env(|name| std::env::var_os(name)).map(|home| default_home_for(&home))
}

/// The pure-function part of resolving home: `lookup` injects the environment so tests can assert
/// each branch (the real `std::env` must not be mutated).
///
/// `HOME` first; on Windows the conventional variable is `USERPROFILE`; when both are absent it
/// **never falls back to `"."`**.
pub fn home_from_env(lookup: impl Fn(&str) -> Option<OsString>) -> Result<PathBuf, String> {
    match lookup("HOME").or_else(|| lookup("USERPROFILE")) {
        Some(dir) if !dir.is_empty() => Ok(PathBuf::from(dir)),
        _ => {
            Err("找不到用户目录：HOME 与 USERPROFILE 都没设，无法定位壳的 daemon.json".to_string())
        }
    }
}

/// tauri's app-data subdirectory name: identical to the `identifier` in `tauri.conf.json`,
/// meaning the location computed here is the same as `app.path().app_data_dir()`.
pub const APP_DATA_DIR: &str = "com.hreader.desktop";

/// The shell's own home must be an **application-private directory**, never `$HOME`.
///
/// Using `$HOME` is not a style problem but user-data pollution: the shell would read the user's
/// own `~/.hreader/daemon.json` and pass `$HOME` through as `--home` to `hr serve`, so startup
/// would overwrite and shutdown would delete the record of the user's daemon.
/// A pure function (only does the platform mapping) so tests can assert the landing spot for any `$HOME`.
pub fn default_home_for(home: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        home.join("Library/Application Support").join(APP_DATA_DIR)
    } else if cfg!(target_os = "windows") {
        home.join("AppData/Roaming").join(APP_DATA_DIR)
    } else {
        home.join(".local/share").join(APP_DATA_DIR)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// One icon slot's data can only be a PNG (`PNG\r\n\x1a\n`) or a 32bpp DIB (40-byte `BITMAPINFOHEADER`).
    const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    const PNG_IEND: [u8; 8] = [b'I', b'E', b'N', b'D', 0xae, 0x42, 0x60, 0x82];

    /// Fake environment: recognizes only the given pairs, everything else is "unset" (the real `std::env` must not be mutated in tests).
    fn test_lookup(
        pairs: &'static [(&'static str, &'static str)],
    ) -> impl Fn(&str) -> Option<OsString> {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| OsString::from(*value))
        }
    }

    #[test]
    fn home_from_env_prefers_home() {
        let env = test_lookup(&[("HOME", "/home/me"), ("USERPROFILE", "C:/Users/win")]);
        assert_eq!(
            home_from_env(env).expect("HOME should win"),
            PathBuf::from("/home/me")
        );
    }

    #[test]
    fn home_from_env_falls_back_to_userprofile() {
        // On Windows the conventional variable is USERPROFILE: an implementation that only reads HOME means "no data directory" there.
        let env = test_lookup(&[("USERPROFILE", "C:/Users/win")]);
        let home = home_from_env(env).expect("USERPROFILE should be the fallback");
        assert_eq!(home, PathBuf::from("C:/Users/win"));
        assert!(default_home_for(&home).ends_with(APP_DATA_DIR));
    }

    #[test]
    fn home_from_env_errors_instead_of_falling_back_to_cwd() {
        // Falling back to "." would write daemon.json into the cwd (possibly any repo) — exactly what W7 forbids.
        let error =
            home_from_env(test_lookup(&[])).expect_err("must fail when neither variable is set");
        assert!(
            error.contains("USERPROFILE"),
            "the error must name what is missing: {error}"
        );
    }

    /// Validate an ICO: directory entries, offsets, payload structure.
    /// Factored into a function so forged samples can shoot at it — a criterion only counts as a criterion when it can go red.
    fn assert_valid_ico(bytes: &[u8], expected_sizes: &[(u8, u8)]) {
        assert!(
            bytes.len() >= 6,
            "ICO header under 6 bytes: {}",
            bytes.len()
        );
        assert_eq!(&bytes[..4], &[0, 0, 1, 0], "ICO header must be 00 00 01 00");
        let entries = usize::from(u16::from_le_bytes([bytes[4], bytes[5]]));
        assert_eq!(
            entries,
            expected_sizes.len(),
            "entry count {entries} does not match the expected {}",
            expected_sizes.len()
        );
        let dir_end = 6 + entries * 16;
        assert!(
            dir_end <= bytes.len(),
            "directory region out of bounds: {dir_end} > {}",
            bytes.len()
        );

        // 16 bytes per entry: width/height/palette/reserved/planes/bit-depth/byte-size/offset; a width or height of 0 means 256.
        // Offsets start at the end of the directory and never go backwards: this proves "the data really is in the file" rather than letting a 0+0 pair pass `offset+size<=len` trivially.
        let mut previous_end = dir_end;
        for (index, (width, height)) in expected_sizes.iter().enumerate() {
            let entry = &bytes[6 + index * 16..6 + (index + 1) * 16];
            assert_eq!(entry[0], *width, "entry #{index} width");
            assert_eq!(entry[1], *height, "entry #{index} height");
            let size = u32::from_le_bytes([entry[8], entry[9], entry[10], entry[11]]) as usize;
            let offset = u32::from_le_bytes([entry[12], entry[13], entry[14], entry[15]]) as usize;
            assert!(size > 0, "entry #{index} has no data (size={size})");
            assert!(
                offset >= previous_end,
                "entry #{index} start {offset} overlaps the previous entry (data ends at {previous_end})"
            );
            let end = offset + size;
            assert!(
                end <= bytes.len(),
                "entry #{index} data out of bounds: {offset}+{size} > {}",
                bytes.len()
            );
            let payload = &bytes[offset..end];
            if payload.starts_with(&PNG_SIGNATURE) {
                // A PNG must start with IHDR: a 16-byte `signature + IEND` forgery has both ends right but no IHDR in between.
                assert_eq!(
                    payload.get(12..16),
                    Some(&b"IHDR"[..]),
                    "entry #{index} PNG must start with IHDR, got {:02x?}",
                    payload.get(12..16)
                );
                assert!(
                    payload.ends_with(&PNG_IEND),
                    "entry #{index} PNG lacks the IEND trailer"
                );
                assert!(
                    payload.len() >= 45,
                    "entry #{index} PNG must be at least 45 bytes, got {}",
                    payload.len()
                );
            } else {
                // Bit depth is read from the payload's `biBitCount`, not the directory entry's bit field (an entry can claim 32 while the payload is 8bpp).
                assert!(
                    payload.len() >= 40,
                    "entry #{index} DIB must be at least 40 bytes (BITMAPINFOHEADER), got {}",
                    payload.len()
                );
                assert_eq!(
                    u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]),
                    40,
                    "entry #{index} DIB biSize must be 40"
                );
                assert_eq!(
                    u16::from_le_bytes([payload[14], payload[15]]),
                    32,
                    "entry #{index} DIB biBitCount must be 32"
                );
            }
            previous_end = end;
        }
    }

    /// Build a fake ICO: each slot is (width, height, size, offset), with one payload block after the directory.
    fn fake_ico(entries: &[(u8, u8, u32, u32)], payload: &[u8]) -> Vec<u8> {
        let mut bytes = vec![0, 0, 1, 0];
        bytes.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        for (width, height, size, offset) in entries {
            bytes.extend_from_slice(&[*width, *height, 0, 0, 1, 0, 32, 0]);
            bytes.extend_from_slice(&size.to_le_bytes());
            bytes.extend_from_slice(&offset.to_le_bytes());
        }
        bytes.extend_from_slice(payload);
        bytes
    }

    /// Extract the text of a panic payload: `panic!` comes in two shapes, `&str` and `String`.
    fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
        payload
            .downcast_ref::<&str>()
            .map(|text| (*text).to_string())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "<非字符串 panic payload>".to_string())
    }

    #[test]
    fn bundle_icon_ico_is_a_valid_ico_with_four_sizes() {
        // Windows tauri-build reads `icons/icon.ico` directly and there is no windows target on this machine: this is the only gatekeeper.
        assert_valid_ico(
            include_bytes!("../icons/icon.ico"),
            &[(16, 16), (32, 32), (48, 48), (0, 0)],
        );
    }

    #[test]
    #[should_panic(expected = "entry #0 has no data")]
    fn ico_rejects_empty_directory_with_zero_sizes() {
        // A 70-byte empty directory: all four slots have the right width/height, but size/offset are all 0 — the old criterion let it pass via the trivially true `offset+size<=len` of 0+0.
        let bytes = fake_ico(
            &[(16, 16, 0, 0), (32, 32, 0, 0), (48, 48, 0, 0), (0, 0, 0, 0)],
            &[],
        );
        assert_eq!(
            bytes.len(),
            70,
            "the empty-directory sample must be exactly 70 bytes"
        );
        assert_valid_ico(&bytes, &[(16, 16), (32, 32), (48, 48), (0, 0)]);
    }

    #[test]
    #[should_panic(expected = "at least 40 bytes")]
    fn ico_rejects_dib_without_payload() {
        // The directory entry is self-consistent with a 32bpp bit field, but the payload is only a 4-byte DIB signature: the old criterion read `entry[6..8]` and passed anyway.
        let bytes = fake_ico(&[(16, 16, 4, 22)], &[0x28, 0, 0, 0]);
        assert_eq!(bytes.len(), 26);
        assert_valid_ico(&bytes, &[(16, 16)]);
    }

    #[test]
    #[should_panic(expected = "must start with IHDR")]
    fn ico_rejects_png_marker_without_ihdr() {
        // `PNG signature + IEND` is 16 bytes total: signature and tail are both right, but there is no IHDR in between — a "the criterion overclaims" sample.
        let mut payload = PNG_SIGNATURE.to_vec();
        payload.extend_from_slice(&PNG_IEND);
        let bytes = fake_ico(&[(16, 16, 16, 22)], &payload);
        assert_eq!(bytes.len(), 38);
        assert_valid_ico(&bytes, &[(16, 16)]);
    }

    #[test]
    fn ico_rejects_png_without_iend_tail() {
        // signature 8 + compliant IHDR block 25 + fake IDAT block 16 = 49 bytes: IHDR and the
        // length threshold both pass; only "ends with IEND" can reject it — otherwise that assertion could never go red, which is as good as absent.
        let mut payload = PNG_SIGNATURE.to_vec();
        payload.extend_from_slice(&[0, 0, 0, 13]); // IHDR length
        payload.extend_from_slice(b"IHDR");
        payload.extend_from_slice(&[0, 0, 0, 16, 0, 0, 0, 16, 8, 6, 0, 0, 0]); // 16x16 / 8bpp / RGBA
        payload.extend_from_slice(&[0, 0, 0, 0]); // IHDR CRC placeholder: the criterion does not check CRC
        payload.extend_from_slice(&[0, 0, 0, 8]); // fake IDAT length
        payload.extend_from_slice(b"IDAT");
        payload.extend_from_slice(&[0x00; 8]);
        assert_eq!(
            payload.len(),
            49,
            "the sample must pass the 45-byte threshold"
        );
        let bytes = fake_ico(&[(16, 16, 49, 22)], &payload);

        let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            assert_valid_ico(&bytes, &[(16, 16)]);
        }))
        .expect_err("a sample with valid IHDR and length 49 but missing IEND must be rejected");
        let message = panic_message(&*panic);
        assert!(
            message.contains("IEND"),
            "must be rejected by the IEND branch, got: {message}"
        );
    }

    #[test]
    fn ico_rejects_png_under_45_bytes() {
        // signature 8 + valid IHDR block 25 + IEND sequence 8 = 41 bytes: both the IHDR and IEND
        // sides pass (the IEND criterion only looks at the 8-byte sequence, not the 4-byte length
        // prefix); only "at least 45 bytes" can reject it.
        // 45 = signature 8 + IHDR block 25 + a **complete IEND block** 12, so this assertion judges block-structure completeness.
        let mut payload = PNG_SIGNATURE.to_vec();
        payload.extend_from_slice(&[0, 0, 0, 13]); // IHDR length
        payload.extend_from_slice(b"IHDR");
        payload.extend_from_slice(&[0, 0, 0, 16, 0, 0, 0, 16, 8, 6, 0, 0, 0]); // 16x16 / 8bpp / RGBA
        payload.extend_from_slice(&[0, 0, 0, 0]); // IHDR CRC placeholder: the criterion does not check CRC
        payload.extend_from_slice(&PNG_IEND);
        assert_eq!(
            payload.len(),
            41,
            "样本必须 41 字节：一侧过 IHDR/IEND，一侧过不了 45"
        );
        let bytes = fake_ico(&[(16, 16, 41, 22)], &payload);

        let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            assert_valid_ico(&bytes, &[(16, 16)]);
        }))
        .expect_err("a 41-byte PNG sample must be rejected");
        let message = panic_message(&*panic);
        assert!(
            message.contains("at least 45 bytes"),
            "must be rejected by the length assertion (not caught by IHDR/IEND), got: {message}"
        );
    }

    #[test]
    fn shell_home_is_app_scoped_and_never_the_user_home() {
        let user_home = Path::new("/Users/x");
        let shell_home = default_home_for(user_home);
        assert_ne!(shell_home, user_home, "must never use $HOME itself");
        assert_ne!(
            shell_home.join(".hreader"),
            user_home.join(".hreader"),
            "must never be the same dir as the user's own ~/.hreader"
        );
        assert!(
            shell_home.starts_with(user_home),
            "{} must be inside home",
            shell_home.display()
        );
        assert!(
            shell_home.ends_with(APP_DATA_DIR),
            "{} must be the app data dir",
            shell_home.display()
        );
    }

    #[test]
    fn daemon_file_lands_outside_the_user_store() {
        let user_home = Path::new("/Users/x");
        let file = daemon_file::daemon_file_in(&default_home_for(user_home));
        assert_ne!(file, user_home.join(".hreader/daemon.json"));
        assert!(
            file.components()
                .any(|part| part.as_os_str() == APP_DATA_DIR),
            "{} 应在 app data 目录下",
            file.display()
        );
    }

    #[test]
    fn prepare_gui_launch_never_stays_on_filesystem_root() {
        let root = std::env::temp_dir().join(format!("hr-lib-root-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let home = root.join("home");
        let fallback_ws = root.join("vault");
        fs::create_dir_all(&home).expect("create home");
        fs::create_dir_all(&fallback_ws).expect("create vault");
        save_last_workspace(&home, &fallback_ws);

        let mut options = ShellOptions {
            smoke: false,
            home: home.clone(),
            workspace: PathBuf::from("/"),
            cli_path: None,
            port: None,
            hold: None,
        };
        prepare_gui_launch(&[], Path::new("/"), &mut options);
        assert!(
            !is_filesystem_root(&options.workspace),
            "Finder launch cwd='/' must never remain '/': {}",
            options.workspace.display()
        );
        assert_eq!(options.workspace, fallback_ws);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn document_of_finds_nested_html_in_subfolders() {
        let root = std::env::temp_dir().join(format!("hr-lib-nested-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("notes/sub")).expect("create sub");
        fs::write(root.join("notes/sub/first.html"), "<p>hi</p>").expect("write html");
        let found = document_of(&Action::NoAction, &root).expect("should find nested");
        assert_eq!(found, "notes/sub/first.html");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn document_of_returns_no_document_for_empty_workspace() {
        let root = std::env::temp_dir().join(format!("hr-lib-empty-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("empty-sub")).expect("create empty");
        fs::write(root.join("notes.txt"), "not html").expect("write txt");
        let err = document_of(&Action::NoAction, &root).expect_err("empty workspace must err");
        assert!(matches!(err, StartupError::NoDocument(_)), "{err:?}");
        assert!(matches!(
            document_of(&Action::NoAction, Path::new("/")),
            Err(StartupError::NoDocument(_))
        ));
        let _ = fs::remove_dir_all(&root);
    }

    /// The probe/kill-injected version of `clear_other_workspace_daemon`: the pid in daemon.json
    /// may already be reused by the OS — only when `/healthz` is still answered by that pid is SIGTERM allowed; otherwise only the record is cleared.
    #[test]
    fn clearing_a_foreign_workspace_daemon_verifies_pid_before_killing() {
        use crate::spawn_decision::Probe;
        use std::cell::RefCell;
        use std::rc::Rc;

        struct Fake {
            health: Option<u32>,
        }
        impl Probe for Fake {
            fn port_open(&self, _port: u16) -> bool {
                self.health.is_some()
            }
            fn process_alive(&self, _pid: u32) -> bool {
                true
            }
            fn health_pid(&self, _port: u16) -> Option<u32> {
                self.health
            }
        }

        let root = std::env::temp_dir().join(format!("hr-clear-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let home = root.join("home");
        fs::create_dir_all(home.join(".hreader")).expect("home");
        let file = daemon_file::daemon_file_in(&home);
        fs::write(
            &file,
            "{\"port\":8123,\"token\":\"t\",\"pid\":42,\"workspace\":\"/old-ws\"}",
        )
        .expect("write daemon.json");

        let killed = Rc::new(RefCell::new(Vec::<u32>::new()));
        let stop = {
            let killed = Rc::clone(&killed);
            move |pid: u32| killed.borrow_mut().push(pid)
        };

        // pid 42 was reused by another process (healthz answers 7): do not kill, only clear the stale file.
        clear_other_workspace_daemon_with(
            &home,
            Path::new("/new-ws"),
            &Fake { health: Some(7) },
            &stop,
        );
        assert_eq!(
            *killed.borrow(),
            Vec::<u32>::new(),
            "no wrong kill on pid reuse"
        );
        assert!(!file.exists(), "the leftover record must still be cleared");

        // healthz does not answer at all (pid 42's fate unknown): again only clear the file, do not kill the process.
        fs::write(
            &file,
            "{\"port\":8123,\"token\":\"t\",\"pid\":42,\"workspace\":\"/old-ws\"}",
        )
        .expect("rewrite");
        clear_other_workspace_daemon_with(
            &home,
            Path::new("/new-ws"),
            &Fake { health: None },
            &stop,
        );
        assert_eq!(
            *killed.borrow(),
            Vec::<u32>::new(),
            "no wrong kill when healthz does not answer"
        );
        assert!(!file.exists());

        // healthz confirms it is still daemon #42: this is "the daemon I recorded" and may be stopped.
        fs::write(
            &file,
            "{\"port\":8123,\"token\":\"t\",\"pid\":42,\"workspace\":\"/old-ws\"}",
        )
        .expect("rewrite");
        clear_other_workspace_daemon_with(
            &home,
            Path::new("/new-ws"),
            &Fake { health: Some(42) },
            &stop,
        );
        assert_eq!(
            *killed.borrow(),
            vec![42],
            "only reap after confirming it is this daemon"
        );

        // A daemon belonging to the same workspace must not be touched.
        fs::write(
            &file,
            "{\"port\":8123,\"token\":\"t\",\"pid\":42,\"workspace\":\"/new-ws\"}",
        )
        .expect("rewrite");
        clear_other_workspace_daemon_with(
            &home,
            Path::new("/new-ws"),
            &Fake { health: Some(42) },
            &stop,
        );
        assert_eq!(
            *killed.borrow(),
            vec![42],
            "must not touch a same-workspace daemon"
        );
        assert!(file.exists(), "the same-workspace record must be kept");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn locate_cli_falls_back_to_bundled_when_path_lacks_hr() {
        let options = ShellOptions {
            smoke: true,
            home: PathBuf::from("/tmp/h"),
            workspace: PathBuf::from("/tmp/ws"),
            cli_path: None,
            port: None,
            hold: None,
        };
        // No hr anywhere in PATH: an explicit-but-missing path errors, while unspecified must land on the bundled resource.
        let located = locate_cli_with(&options, None, Some("/definitely/no/hr/here"));
        let cli = located.expect("must fall back to the bundled CLI when PATH lookup fails");
        assert!(cli.is_file(), "{cli:?} must actually exist");
        assert!(
            cli.file_name().and_then(|n| n.to_str()) == Some("hr.mjs")
                || cli.file_name().and_then(|n| n.to_str()) == Some("cli.mjs"),
            "{cli:?} 应是内置 cli"
        );
    }

    #[test]
    fn last_workspace_roundtrip_ignores_filesystem_root() {
        let root = std::env::temp_dir().join(format!("hr-lib-lastws-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let home = root.join("home");
        let vault = root.join("vault");
        fs::create_dir_all(&home).expect("create home");
        fs::create_dir_all(&vault).expect("create vault");

        save_last_workspace(&home, Path::new("/"));
        assert_eq!(load_last_workspace(&home), None);

        save_last_workspace(&home, &vault);
        assert_eq!(load_last_workspace(&home), Some(vault));
        let _ = fs::remove_dir_all(&root);
    }
}
