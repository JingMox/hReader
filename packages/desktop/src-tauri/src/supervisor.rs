//! Platform side-effect layer: real syscalls for probing, spawning `hr`, reading its startup
//! envelope, and reaping on exit.
//! The decision logic lives in `spawn_decision`/`child_registry`; this module only "really does it".

use std::ffi::OsString;
use std::io::{BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::num::NonZeroU16;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde::de::IgnoredAny;
use serde::Deserialize;

use crate::child_registry::ChildRegistry;
use crate::daemon_file::DaemonInfo;
use crate::spawn_decision::Probe;

#[derive(Deserialize)]
struct HealthResponse {
    ok: bool,
    pid: Option<u32>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum MaybeData<T> {
    Valid(T),
    #[allow(dead_code)]
    Invalid(IgnoredAny),
}

impl<T> MaybeData<T> {
    fn valid(self) -> Option<T> {
        match self {
            Self::Valid(value) => Some(value),
            Self::Invalid(_) => None,
        }
    }
}

#[derive(Deserialize)]
struct ServeEnvelope {
    ok: Option<bool>,
    code: Option<String>,
    data: Option<MaybeData<ServeEnvelopeData>>,
}

#[derive(Deserialize)]
struct ServeEnvelopeData {
    port: NonZeroU16,
    token: String,
    workspace: PathBuf,
}

const CONNECT_TIMEOUT: Duration = Duration::from_millis(300);
const READY_TIMEOUT: Duration = Duration::from_secs(20);
const READY_INTERVAL: Duration = Duration::from_millis(100);
/// The startup envelope must appear within 10s and 64KB: a bad CLI hanging silently or flooding output must not make the shell wait forever.
const ENVELOPE_TIMEOUT: Duration = Duration::from_secs(10);
const ENVELOPE_MAX_BYTES: usize = 64 * 1024;

#[derive(Debug)]
pub enum SuperviseError {
    CannotSpawn(String),
    NoEnvelope,
    /// The child is still alive but never prints the startup envelope: kill it, or the shell stays stuck in startup forever.
    EnvelopeTimeout,
    BadEnvelope,
    /// `hr serve` itself rejected this document (the envelope carries a reason code); this is not a shell parse error, so it must not be folded into the same message.
    Rejected(String),
    NotReady(u16),
}

impl std::fmt::Display for SuperviseError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::CannotSpawn(detail) => write!(formatter, "拉不起 hr serve：{detail}"),
            Self::NoEnvelope => write!(formatter, "hr serve 没打印启动信息就退出了"),
            Self::EnvelopeTimeout => write!(
                formatter,
                "hr serve {ENVELOPE_TIMEOUT:?} 内没打印启动信息，已终止"
            ),
            Self::BadEnvelope => write!(formatter, "hr serve 的启动信息不是预期形状"),
            Self::Rejected(code) => write!(formatter, "hr serve 拒绝了这份文档：{code}"),
            Self::NotReady(port) => write!(
                formatter,
                "hr serve 起了但 {READY_TIMEOUT:?} 内没在 {port} 上就绪"
            ),
        }
    }
}

pub struct SystemProbe;

impl Probe for SystemProbe {
    fn port_open(&self, port: u16) -> bool {
        TcpStream::connect_timeout(&address(port), CONNECT_TIMEOUT).is_ok()
    }

    fn process_alive(&self, pid: u32) -> bool {
        #[cfg(unix)]
        {
            Command::new("kill")
                .arg("-0")
                .arg(pid.to_string())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        }
        #[cfg(windows)]
        {
            let filter = format!("PID eq {pid}");
            let needle = format!("\"{pid}\"");
            let mut command = Command::new("tasklist");
            command.args(["/FI", &filter, "/FO", "CSV", "/NH"]);
            suppress_console(&mut command);
            command.output().is_ok_and(|out| {
                out.status.success() && String::from_utf8_lossy(&out.stdout).contains(&needle)
            })
        }
    }

    fn health_pid(&self, port: u16) -> Option<u32> {
        let mut stream = TcpStream::connect_timeout(&address(port), CONNECT_TIMEOUT).ok()?;
        stream.set_read_timeout(Some(CONNECT_TIMEOUT)).ok()?;
        let request =
            format!("GET /healthz HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\nconnection: close\r\n\r\n");
        stream.write_all(request.as_bytes()).ok()?;
        let mut response = String::new();
        stream.read_to_string(&mut response).ok()?;
        let body = response.split_once("\r\n\r\n")?.1;
        let parsed: HealthResponse = serde_json::from_str(body).ok()?;
        parsed.ok.then_some(parsed.pid).flatten()
    }
}

fn address(port: u16) -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], port))
}

/// The two wait limits of `spawn_inner`: production paths use the module constants, tests use small values.
#[derive(Debug, Clone, Copy)]
pub(crate) struct SpawnTimeouts {
    pub envelope: Duration,
    pub ready: Duration,
}

/// One daemon relationship held by the shell. `child` being `None` means reusing a daemon already recorded in the file (not the shell's child).
pub struct Daemon {
    info: DaemonInfo,
    child: Option<Child>,
    registry: ChildRegistry,
}

/// Prevent Windows background child processes (`node` / `tasklist`) from flashing a brief console window.
fn suppress_console(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = command;
    }
}

/// If the CLI is a `.mjs`/`.js`/`.cjs` script, launch it through `node`, since Windows cannot execute shebang scripts directly.
pub fn cli_command(cli: &Path) -> Command {
    let is_js = cli
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("mjs")
                || ext.eq_ignore_ascii_case("js")
                || ext.eq_ignore_ascii_case("cjs")
        });
    let mut command = if is_js {
        let mut cmd = Command::new("node");
        cmd.arg(cli);
        cmd
    } else {
        Command::new(cli)
    };
    suppress_console(&mut command);
    command
}

impl Daemon {
    pub fn info(&self) -> &DaemonInfo {
        &self.info
    }

    /// Reuse a daemon started by someone else: only bookkeeping as external, never killed on exit.
    pub fn adopted(info: DaemonInfo) -> Self {
        let mut registry = ChildRegistry::default();
        registry.adopt_external(info.pid);
        Self {
            info,
            child: None,
            registry,
        }
    }

    /// `pub(crate)`: the daemon-spawn entry can only be used by this crate's shell
    /// (`lib.rs`/`smoke.rs`), and a `SignalSubscription` must first be handed to `connect_with` —
    /// this layer is the door the type gate has to guard.
    pub(crate) fn spawn(
        cli: &Path,
        doc_id: &str,
        workspace: &Path,
        home: &Path,
        port: Option<u16>,
    ) -> Result<Self, SuperviseError> {
        Self::spawn_with_app(cli, doc_id, workspace, home, port, None)
    }

    pub(crate) fn spawn_with_app(
        cli: &Path,
        doc_id: &str,
        workspace: &Path,
        home: &Path,
        port: Option<u16>,
        app_dir: Option<&Path>,
    ) -> Result<Self, SuperviseError> {
        Self::spawn_inner(
            cli,
            doc_id,
            workspace,
            home,
            port,
            app_dir,
            SpawnTimeouts {
                envelope: ENVELOPE_TIMEOUT,
                ready: READY_TIMEOUT,
            },
        )
    }

    /// Both waits take timeout parameters: tests use small timeouts, production paths use the module constants.
    pub(crate) fn spawn_inner(
        cli: &Path,
        doc_id: &str,
        workspace: &Path,
        home: &Path,
        port: Option<u16>,
        app_dir: Option<&Path>,
        timeouts: SpawnTimeouts,
    ) -> Result<Self, SuperviseError> {
        let mut command = cli_command(cli);
        command.args(serve_args(doc_id, workspace, home, port));
        if let Some(dir) = app_dir {
            command.arg("--app-dir").arg(dir);
        }
        command
            // The child's cwd is the workspace: `hr serve` resolves relative document names against cwd — passing anything else would misjudge the boundary.
            .current_dir(workspace)
            .env("PATH", enriched_path_env())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = command
            .spawn()
            .map_err(|error| SuperviseError::CannotSpawn(format!("{cli:?}: {error}")))?;
        let pid = child.id();

        // Either envelope or readiness failing must reap first: `Child`'s Drop does not kill — otherwise every failure leaks one daemon.
        let info = match read_envelope(&mut child, pid, timeouts.envelope).and_then(|info| {
            wait_ready(&info, timeouts.ready)?;
            Ok(info)
        }) {
            Ok(info) => info,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };

        let mut registry = ChildRegistry::default();
        registry.own(pid);
        Ok(Self {
            info,
            child: Some(child),
            registry,
        })
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        if !self.registry.should_kill(child.id()) {
            return;
        }
        #[cfg(unix)]
        {
            // Politely first: SIGTERM lets core delete daemon.json itself; SIGKILL only if it has not exited within 2s.
            let _ = Command::new("kill")
                .arg("-TERM")
                .arg(child.id().to_string())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            let deadline = Instant::now() + Duration::from_secs(2);
            while Instant::now() < deadline {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    return;
                }
                std::thread::sleep(READY_INTERVAL);
            }
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// `hr serve --json` prints `{"ok":true,"data":{port,token,pid,workspace}}` on the first stdout
/// line (`packages/cli/src/output.ts:dataServe`); the token only lives in this structure and is
/// never printed.
///
/// Reading that first line must be both bounded and time-limited: a bad CLI that never emits a
/// newline or keeps flooding bytes must not make the shell buffer forever, and one that writes
/// nothing must not make it wait forever.
fn read_envelope(
    child: &mut Child,
    pid: u32,
    timeout: Duration,
) -> Result<DaemonInfo, SuperviseError> {
    let stdout = child.stdout.take().ok_or(SuperviseError::NoEnvelope)?;
    let (tx, rx) = std::sync::mpsc::channel::<Result<Vec<u8>, ()>>();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let result = loop {
            if buf.contains(&b'\n') || buf.len() > ENVELOPE_MAX_BYTES {
                break Ok(buf);
            }
            match reader.read(&mut chunk) {
                Ok(0) => break Ok(buf),
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                Err(_) => break Err(()),
            }
        };
        let _ = tx.send(result);
        // Drain whatever remains on stdout after the envelope (normally nothing) into the sink, so the child cannot block on a full pipe; zero memory cost.
        let _ = std::io::copy(&mut reader, &mut std::io::sink());
    });
    let buf = match rx.recv_timeout(timeout) {
        Ok(Ok(buf)) => buf,
        Ok(Err(())) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            return Err(SuperviseError::NoEnvelope)
        }
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            return Err(SuperviseError::EnvelopeTimeout)
        }
    };
    let end = buf
        .iter()
        .position(|byte| *byte == b'\n')
        .map(|at| at + 1)
        .unwrap_or(buf.len());
    if buf.is_empty() {
        return Err(SuperviseError::NoEnvelope);
    }
    if end == buf.len() && buf.len() > ENVELOPE_MAX_BYTES {
        // No newline arrived within the bounded buffer: this is not a legal envelope.
        return Err(SuperviseError::BadEnvelope);
    }
    let line = String::from_utf8_lossy(&buf[..end]);
    let parsed: ServeEnvelope =
        serde_json::from_str(line.trim()).map_err(|_| SuperviseError::BadEnvelope)?;
    if parsed.ok != Some(true) {
        let code = parsed.code.unwrap_or_else(|| "unknown".to_string());
        return Err(SuperviseError::Rejected(code));
    }
    let payload = parsed
        .data
        .and_then(MaybeData::valid)
        .ok_or(SuperviseError::BadEnvelope)?;
    if payload.token.is_empty() {
        return Err(SuperviseError::BadEnvelope);
    }
    Ok(DaemonInfo {
        port: payload.port.get(),
        token: payload.token,
        pid,
        workspace: payload.workspace,
    })
}

/// The argument list for `hr serve`: factored into a pure function so argument additions/removals
/// (like `--exit-with-parent`) can be pinned down by unit tests.
///
/// `--exit-with-parent` is only added for daemons **spawned by us** (`adopted` has no child and
/// never goes through here): a `hr serve` someone runs by hand is not our child, and its parent
/// disappearing should not mean it must shut down.
/// What is passed to `--home` is always the shell's own app-data directory (not `$HOME`),
/// otherwise it would overwrite the user's own `daemon.json`.
fn serve_args(doc_id: &str, workspace: &Path, home: &Path, port: Option<u16>) -> Vec<String> {
    vec![
        "serve".to_string(),
        doc_id.to_string(),
        "--workspace".to_string(),
        workspace.to_string_lossy().into_owned(),
        "--home".to_string(),
        home.to_string_lossy().into_owned(),
        "--json".to_string(),
        "--exit-with-parent".to_string(),
        "--port".to_string(),
        port.unwrap_or(0).to_string(),
    ]
}

fn wait_ready(info: &DaemonInfo, timeout: Duration) -> Result<(), SuperviseError> {
    let deadline = Instant::now()
        .checked_add(timeout)
        .unwrap_or_else(Instant::now);
    while Instant::now() < deadline {
        if SystemProbe.health_pid(info.port) == Some(info.pid) {
            return Ok(());
        }
        std::thread::sleep(READY_INTERVAL);
    }
    Err(SuperviseError::NotReady(info.port))
}

/// Locate the bundled `@hreader/app/dist` static-asset directory (enables the full typesetting UI).
pub fn default_app_dir() -> Option<PathBuf> {
    if let Some(from_env) = std::env::var_os("HREADER_APP_DIR") {
        let path = PathBuf::from(from_env);
        if path.join("index.html").is_file() {
            return Some(path);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            for rel in [
                "../Resources/resources/app",
                "../Resources/app",
                "resources/app",
            ] {
                let bundled = exe_dir.join(rel);
                if bundled.join("index.html").is_file() {
                    return Some(bundled);
                }
            }
        }
    }
    #[cfg(target_os = "linux")]
    for sys_dir in [
        "/usr/lib/hReader/resources/app",
        "/usr/lib/hreader-desktop/resources/app",
    ] {
        let candidate = Path::new(sys_dir);
        if candidate.join("index.html").is_file() {
            return Some(candidate.to_path_buf());
        }
    }
    let repo_app = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../app/dist");
    if repo_app.join("index.html").is_file() {
        return repo_app.canonicalize().ok().or(Some(repo_app));
    }
    None
}

/// Fill in the Node install paths commonly needed when the desktop shell is launched via Finder / Start Menu / AppImage.
pub fn enriched_path_env() -> OsString {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|raw| std::env::split_paths(&raw).collect())
        .unwrap_or_default();
    #[cfg(unix)]
    {
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            let nvm_dir = home.join(".nvm/versions/node");
            if let Ok(entries) = std::fs::read_dir(&nvm_dir) {
                let mut versions: Vec<PathBuf> = entries
                    .flatten()
                    .map(|e| e.path().join("bin"))
                    .filter(|p| p.is_dir())
                    .collect();
                versions.sort();
                versions.reverse();
                dirs.extend(versions);
            }
            for rel in [".fnm/aliases/default/bin", ".volta/bin"] {
                let candidate = home.join(rel);
                if candidate.is_dir() {
                    dirs.push(candidate);
                }
            }
        }
        for fixed in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
            let path = PathBuf::from(fixed);
            if !dirs.contains(&path) {
                dirs.push(path);
            }
        }
    }
    #[cfg(windows)]
    {
        for var in ["ProgramFiles", "ProgramW6432"] {
            if let Some(root) = std::env::var_os(var) {
                let candidate = PathBuf::from(root).join("nodejs");
                if candidate.is_dir() && !dirs.contains(&candidate) {
                    dirs.push(candidate);
                }
            }
        }
        if let Some(appdata) = std::env::var_os("APPDATA") {
            let candidate = PathBuf::from(appdata).join("npm");
            if candidate.is_dir() && !dirs.contains(&candidate) {
                dirs.push(candidate);
            }
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let candidate = PathBuf::from(local).join("Programs/nodejs");
            if candidate.is_dir() && !dirs.contains(&candidate) {
                dirs.push(candidate);
            }
        }
    }
    std::env::join_paths(dirs).unwrap_or_default()
}

/// Run one short CLI subcommand synchronously (`style` / `pdf` / `png` / `export` / `template`).
/// `&[impl AsRef<str>]` accepts both `&["a","b"]` literals and `Vec<String>` (dynamically built argv).
pub fn run_cli_task(
    cli: &Path,
    workspace: &Path,
    args: &[impl AsRef<str>],
) -> Result<String, String> {
    let output = cli_command(cli)
        .args(args.iter().map(|arg| arg.as_ref()))
        .current_dir(workspace)
        .env("PATH", enriched_path_env())
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("无法执行 CLI：{error}"))?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Err(if !stderr.is_empty() { stderr } else { stdout })
}

/// Stop the shell's own old daemon (used on workspace switch or session rebuild).
pub fn stop_pid(pid: u32) {
    #[cfg(unix)]
    let _ = Command::new("kill")
        .arg("-TERM")
        .arg(pid.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    #[cfg(windows)]
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_daemon_is_started_with_exit_with_parent() {
        let args = serve_args("doc.html", Path::new("/ws"), Path::new("/appdata"), None);
        assert!(
            args.iter().any(|arg| arg == "--exit-with-parent"),
            "a daemon spawned by us must watch the shell: {args:?}"
        );
        assert_eq!(args.first().map(String::as_str), Some("serve"));
        assert_eq!(args[1], "doc.html");
        let port = args.iter().position(|arg| arg == "--port").expect("--port");
        assert_eq!(
            args[port + 1],
            "0",
            "0 must be passed explicitly when no port is given (lets the system pick)"
        );
    }

    #[test]
    fn home_argument_is_the_shell_home_not_a_guess() {
        let args = serve_args(
            "doc.html",
            Path::new("/ws"),
            Path::new("/appdata"),
            Some(8123),
        );
        let home = args.iter().position(|arg| arg == "--home").expect("--home");
        assert_eq!(args[home + 1], "/appdata");
        assert_eq!(args.iter().filter(|arg| *arg == "--home").count(), 1);
        let port = args.iter().position(|arg| arg == "--port").expect("--port");
        assert_eq!(args[port + 1], "8123");
    }

    #[test]
    fn cli_command_wraps_js_scripts_with_node() {
        for ext in ["mjs", "js", "cjs", "MJS", "JS", "CJS"] {
            let mjs = cli_command(Path::new(&format!("/tmp/cli.{ext}")));
            assert_eq!(mjs.get_program(), "node", "{ext} must be launched via node");
        }

        let native = cli_command(Path::new("/usr/local/bin/hr"));
        assert_eq!(native.get_program(), "/usr/local/bin/hr");
        assert_eq!(native.get_args().count(), 0);
    }

    /// A fake `hr`: a shell script that only uses stdout. The following cases only hold on unix.
    #[cfg(unix)]
    mod fake_cli {
        use super::*;

        struct Fixture {
            root: PathBuf,
            cli: PathBuf,
            ws: PathBuf,
            home: PathBuf,
        }

        impl Fixture {
            fn new(tag: &str, script: &str) -> Self {
                let root =
                    std::env::temp_dir().join(format!("hr-spawn-{tag}-{}", std::process::id()));
                let _ = std::fs::remove_dir_all(&root);
                let ws = root.join("ws");
                let home = root.join("home");
                std::fs::create_dir_all(&ws).expect("ws");
                std::fs::create_dir_all(&home).expect("home");
                let cli = root.join("fake-hr");
                crate::exec_guard::write_executable(&cli, format!("#!/bin/sh\n{script}"))
                    .expect("fake cli");
                Self {
                    root,
                    cli,
                    ws,
                    home,
                }
            }

            /// Overwrite `fake-hr` in place: truncating keeps the inode, so
            /// each round reopens a write fd on a path that sibling threads
            /// may be exec'ing — the exact ETXTBSY race surface — without
            /// paying the first-exec penalty of a brand-new file.
            fn rewrite(&self, script: &str) {
                crate::exec_guard::write_executable(&self.cli, format!("#!/bin/sh\n{script}"))
                    .expect("rewrite fake cli");
            }

            fn spawn(&self, envelope_ms: u64, ready_ms: u64) -> Result<Daemon, SuperviseError> {
                // The fork lives inside `Daemon::spawn_inner`, so the fixture
                // holds the read half of the exec guard around the whole call.
                let _exec_guard = crate::exec_guard::spawn_guard();
                Daemon::spawn_inner(
                    &self.cli,
                    "doc.html",
                    &self.ws,
                    &self.home,
                    Some(1),
                    None,
                    SpawnTimeouts {
                        envelope: Duration::from_millis(envelope_ms),
                        ready: Duration::from_millis(ready_ms),
                    },
                )
            }
        }

        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }

        #[test]
        fn a_daemon_that_never_prints_is_reaped_after_the_envelope_timeout() {
            // `sleep 60` never writes a byte: envelope reading must have a timeout, or the shell stays stuck in startup forever.
            let fixture = Fixture::new("hang", "sleep 60\n");
            let error = fixture
                .spawn(400, 100)
                .err()
                .expect("a daemon that never writes the envelope must time out with an error");
            assert!(
                matches!(error, SuperviseError::EnvelopeTimeout),
                "{error:?}"
            );
        }

        #[test]
        fn a_daemon_that_exits_silently_is_no_envelope() {
            let fixture = Fixture::new("silent", "exit 3\n");
            let error = fixture
                .spawn(2000, 100)
                .err()
                .expect("a silent exit must report an error");
            assert!(matches!(error, SuperviseError::NoEnvelope), "{error:?}");
        }

        #[test]
        fn an_endless_first_line_is_bounded_not_slurped() {
            // Endless output without a newline: the old `read_line` would buffer forever. Bounded reading must decide quickly.
            let fixture = Fixture::new(
                "flood",
                "while :; do printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; done\n",
            );
            let error = fixture
                .spawn(8000, 100)
                .err()
                .expect("a newline-less flood must be judged bad");
            assert!(
                matches!(
                    error,
                    SuperviseError::BadEnvelope | SuperviseError::NoEnvelope
                ),
                "{error:?}"
            );
        }

        #[test]
        fn a_daemon_that_never_serves_is_reported_not_ready() {
            // The envelope gives a port but nobody ever listens on it: wait_ready must close out within its own timeout.
            let fixture = Fixture::new(
                "noready",
                "printf '%s\\n' '{\"ok\":true,\"data\":{\"port\":1,\"token\":\"t\",\"workspace\":\"/ws\"}}'\nsleep 60\n",
            );
            let error = fixture
                .spawn(2000, 300)
                .err()
                .expect("not becoming ready must report an error");
            assert!(matches!(error, SuperviseError::NotReady(1)), "{error:?}");
        }

        /// Regression test for the ETXTBSY flake seen on CI (`ubuntu-latest`):
        /// `cargo test` runs cases on parallel threads inside one process, so
        /// a `fake-hr` still open for writing in one thread could be inherited
        /// across a fork in another; the writer's `execve` then fails with
        /// "Text file busy" (rust-lang/rust#114554, golang/go#22315).
        /// The padded script keeps the write fd open longer so an unguarded
        /// run fails reliably instead of once in a blue moon.
        #[test]
        fn concurrent_fixture_spawns_never_hit_etxtbsy() {
            const THREADS: usize = 8;
            // 480 write x spawn rounds still collide near-certainly on Linux
            // when unguarded, and keep each pass under a few seconds.
            const ROUNDS: usize = 60;

            std::thread::scope(|scope| {
                let mut handles = Vec::new();
                for thread in 0..THREADS {
                    handles.push(scope.spawn(move || {
                        let tag = format!("stress-{thread}");
                        let script = format!("# {}\nexit 0\n", "x".repeat(16 * 1024));
                        let fixture = Fixture::new(&tag, &script);
                        for _round in 0..ROUNDS {
                            fixture.rewrite(&script);
                            match fixture.spawn(2000, 100) {
                                Err(SuperviseError::NoEnvelope) => {}
                                Err(error) => panic!(
                                    "thread {thread}: spawn must fail fast with NoEnvelope, got {error:?}"
                                ),
                                Ok(_) => panic!(
                                    "thread {thread}: a script that exits silently must not produce a daemon"
                                ),
                            }
                        }
                    }));
                }
                for handle in handles {
                    handle.join().expect("stress thread panicked");
                }
            });
        }
    }
}
