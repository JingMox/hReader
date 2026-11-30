//! Test-only guard against the ETXTBSY race between writing an executable and
//! spawning a process.
//!
//! `cargo test` runs cases on parallel threads inside one process. When one
//! thread holds a freshly written executable open for writing while another
//! thread forks to spawn a child, the child inherits that write file
//! descriptor: `O_CLOEXEC` drops it only at `execve`, so for a window the file
//! stays open for writing inside a sibling child. An `execve` of that same
//! path landing in the window fails with `ETXTBSY` (os error 26) — the flake
//! once seen on `desktop (ubuntu-latest)`. Same mechanism as
//! rust-lang/rust#114554 and golang/go#22315; Go fixes it with a process-wide
//! `syscall.ForkLock` and this module is the same idea.
//!
//! The race becomes structurally impossible when two rules hold:
//!
//! - [`write_executable`] creates, writes, closes and `chmod`s the file while
//!   holding the WRITE half of [`EXEC_WRITE_LOCK`], so an executable is never
//!   open for writing while any guarded code forks.
//! - Every spawn in tests — `Command::spawn`/`status`/`output`, including a
//!   spawn hidden inside the code under test such as `Daemon::spawn_inner`,
//!   `connect_with`, or `Daemon::drop`'s `kill` for an owned child — runs
//!   while holding [`spawn_guard`]'s READ half.
//!
//! Writers wait for readers and readers wait for writers, but readers never
//! block each other, so the suite stays parallel.
//!
//! `#[cfg(test)]` items are invisible to `tests/` integration binaries, so
//! the module is gated on `any(test, debug_assertions)`: present in every
//! test/debug build, absent from release. Lock poisoning is ignored on
//! purpose — the protected value is `()`, so a panicking test must not
//! cascade failures into siblings. Never acquire the write half while
//! holding the read half: `RwLock` does not upgrade and that would
//! self-deadlock.

use std::path::Path;
use std::sync::{RwLock, RwLockReadGuard};

/// One lock per test process: serializes "an executable is open for writing"
/// (exclusive) against "a thread is about to fork" (shared).
static EXEC_WRITE_LOCK: RwLock<()> = RwLock::new(());

/// Write `contents` to `path` and mark it executable (0755 on unix), holding
/// the write half of [`EXEC_WRITE_LOCK`] for the whole create → write →
/// close → chmod sequence. Any fork while a write fd is open would leak it
/// into the child, so no guarded spawn may run until this returns.
pub fn write_executable(path: &Path, contents: impl AsRef<[u8]>) -> std::io::Result<()> {
    let _guard = EXEC_WRITE_LOCK
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    std::fs::write(path, contents)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

/// Hold while spawning a process in a test — `Command::spawn`/`status`/
/// `output`, or a helper that spawns internally (`Daemon::spawn_inner`,
/// `connect_with`, `Daemon::drop`'s `kill` for an owned child). The read
/// half waits only while a [`write_executable`] call is in flight, so
/// guarded spawns still run in parallel with each other.
pub fn spawn_guard() -> RwLockReadGuard<'static, ()> {
    EXEC_WRITE_LOCK
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

// Every test below is unix-only, so the module itself must not exist on
// Windows — an empty module would leave `use super::*` unused and trip
// `-D unused-imports`.
#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// `ETXTBSY` is 26 on Linux and macOS (`sys/errno.h`); only Linux
    /// enforces it at `execve` (verified: macOS happily execs a file that is
    /// still open for writing), so this demo runs there only.
    #[cfg(target_os = "linux")]
    const ETXTBSY: i32 = 26;

    /// Proof of the failure mode the lock prevents: while a path is open for
    /// writing anywhere in the system, `execve` of it fails with `ETXTBSY`.
    /// Handing the write fd to a child as stdin bypasses `O_CLOEXEC`, so the
    /// child holds the path open for its whole life and the second spawn
    /// fails deterministically instead of racing a fork/exec window.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_write_fd_held_by_a_child_fails_execve_with_etxtbsy() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::{Command, Stdio};

        let dir = std::env::temp_dir().join(format!("hr-exec-guard-mech-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create mechanism dir");
        let victim = dir.join("victim");

        let file = std::fs::File::create(&victim).expect("create victim");
        // ETXTBSY needs the file to be executable at all, or EACCES wins.
        std::fs::set_permissions(&victim, std::fs::Permissions::from_mode(0o755))
            .expect("chmod victim");
        // Both forks below must hold the read half like every other spawn in
        // tests, or one could inherit a sibling's open write fd and reintroduce
        // the race. The victim fd travels via the explicit `Stdio::from`
        // handoff, which the lock does not affect, so ETXTBSY stays
        // deterministic.
        let _exec_guard = spawn_guard();
        let mut holder = Command::new("sleep")
            .arg("60")
            .stdin(Stdio::from(file))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("holder child");

        let error = Command::new(&victim)
            .spawn()
            .expect_err("execve of a file still open for writing must fail");
        assert_eq!(
            error.raw_os_error(),
            Some(ETXTBSY),
            "expected ETXTBSY, got {error}"
        );

        let _ = holder.kill();
        let _ = holder.wait();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The stress half of the regression: hammer both lock halves from many
    /// threads. With the lock, no fork can overlap an open write fd, so zero
    /// ETXTBSY is structural rather than lucky. If the guard calls were
    /// removed, the same loop reproduces the race on Linux: every round
    /// keeps a fresh executable open for writing while sibling threads fork
    /// underneath it (see the mechanism test above). Rewriting one path per
    /// thread keeps the inode, so the write fd -> fork -> execve surface is
    /// replayed every round without the first-exec cost of a new file
    /// (macOS Gatekeeper charges ~300ms per brand-new executable).
    #[cfg(unix)]
    #[test]
    fn concurrent_executable_writes_and_spawns_never_hit_etxtbsy() {
        use std::process::Command;

        const THREADS: usize = 8;
        // 480 write-fd-open x fork overlaps still fail near-certainly on
        // Linux without the lock, and keep a loaded run under a few seconds.
        const ROUNDS: usize = 60;

        let root =
            std::env::temp_dir().join(format!("hr-exec-guard-stress-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("create stress root");

        std::thread::scope(|scope| {
            let mut handles = Vec::new();
            for thread in 0..THREADS {
                let dir = root.join(format!("t{thread}"));
                handles.push(scope.spawn(move || {
                    std::fs::create_dir_all(&dir).expect("create thread dir");
                    let cli = dir.join("fake-hr");
                    // A multi-KB comment keeps the write fd open long enough
                    // that unguarded runs collide with concurrent forks
                    // reliably instead of passing by luck.
                    let script = format!("#!/bin/sh\n# {}\nexit 0\n", "x".repeat(16 * 1024));
                    for round in 0..ROUNDS {
                        write_executable(&cli, &script).expect("write fake cli");
                        let status = {
                            let _guard = spawn_guard();
                            Command::new(&cli).status().unwrap_or_else(|error| {
                                panic!("thread {thread} round {round}: spawn failed: {error}")
                            })
                        };
                        assert!(
                            status.success(),
                            "thread {thread} round {round}: child exited {status}"
                        );
                    }
                }));
            }
            for handle in handles {
                handle.join().expect("stress thread panicked");
            }
        });

        let _ = std::fs::remove_dir_all(&root);
    }
}
