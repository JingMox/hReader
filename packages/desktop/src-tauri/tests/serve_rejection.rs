//! Wiring of document-level failure: `hr serve`'s rejection envelope must travel through `connect_with`
//! into `StartupError::Supervise(Rejected(code))` — window.rs uses this type to degrade the failure
//! to "just this document" (a notice in the body area + a usable file tree) instead of failing the whole workspace.
//!
//! The fake `hr` is a shell script that only prints a rejection envelope, so this test only runs on unix.

#![cfg(unix)]

use std::fs;
use std::path::PathBuf;

use hreader_desktop::options::ShellOptions;
use hreader_desktop::spawn_decision::Probe;
use hreader_desktop::supervisor::SuperviseError;
use hreader_desktop::{connect_with, StartupError};

/// With `Decision::Absent`, `decide` does not probe a single pin: the probe exists only to satisfy the signature.
struct NeverProbed;

impl Probe for NeverProbed {
    fn port_open(&self, _port: u16) -> bool {
        panic!("the Absent branch must not probe the port")
    }

    fn process_alive(&self, _pid: u32) -> bool {
        panic!("the Absent branch must not probe the process")
    }

    fn health_pid(&self, _port: u16) -> Option<u32> {
        panic!("the Absent branch must not probe healthz")
    }
}

struct Fixture {
    root: PathBuf,
}

impl Fixture {
    /// A foreign document in the workspace plus a fake `hr` that prints `{"ok":false,"code":...}` and exits.
    fn new(tag: &str, envelope: &str) -> Self {
        let root = std::env::temp_dir().join(format!("hr-desktop-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("home")).expect("create home");
        fs::create_dir_all(root.join("ws")).expect("create workspace");
        fs::write(
            root.join("ws/foreign.html"),
            "<html><body><p>no article</p><script>1</script></body></html>",
        )
        .expect("write doc");
        let fake = root.join("fake-hr");
        hreader_desktop::exec_guard::write_executable(
            &fake,
            format!("#!/bin/sh\nprintf '%s\\n' '{envelope}'\nexit 2\n"),
        )
        .expect("write fake CLI");
        Self { root }
    }

    fn options(&self) -> ShellOptions {
        ShellOptions {
            smoke: false,
            home: self.root.join("home"),
            workspace: self.root.join("ws"),
            cli_path: Some(self.root.join("fake-hr")),
            port: None,
            hold: None,
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn serve_rejection_surfaces_as_supervise_error_with_the_code() {
    let fixture = Fixture::new(
        "rejected",
        "{\"ok\":false,\"code\":\"invalid_document\",\"message\":\"no <article>\"}",
    );
    // `connect_with` spawns the fake `hr` internally (`Daemon::spawn_with_app`),
    // so the read half of the exec guard is held around the whole call.
    let _exec_guard = hreader_desktop::exec_guard::spawn_guard();
    let Err(error) = connect_with(
        &[],
        &fixture.options(),
        &NeverProbed,
        hreader_desktop::signals::watch(),
    ) else {
        panic!("an hr serve rejection must make connect fail");
    };
    assert!(
        matches!(
            &error,
            StartupError::Supervise(SuperviseError::Rejected(code)) if code == "invalid_document"
        ),
        "the rejection code must pass through verbatim, got: {error:?}"
    );
    assert!(
        error.to_string().contains("invalid_document"),
        "the body/hint text must receive the rejection code: {error}"
    );
}

#[test]
fn serve_envelope_that_is_not_json_is_a_bad_envelope() {
    let fixture = Fixture::new("badenv", "not-json-at-all");
    // Same spawn path as the case above: hold the exec guard's read half.
    let _exec_guard = hreader_desktop::exec_guard::spawn_guard();
    let Err(error) = connect_with(
        &[],
        &fixture.options(),
        &NeverProbed,
        hreader_desktop::signals::watch(),
    ) else {
        panic!("a bad envelope must make connect fail");
    };
    assert!(
        matches!(&error, StartupError::Supervise(SuperviseError::BadEnvelope)),
        "a non-JSON first line is BadEnvelope, not Rejected: {error:?}"
    );
}
