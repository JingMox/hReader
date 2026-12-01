//! The pre-navigation recheck (TOCTOU): after `decide` says "reuse" and the port gets grabbed, the shell must refuse navigation.
//!
//! This layer tests the **wiring**: `connect_with` really calls `spawn_decision::recheck`.
//! Testing `recheck` alone cannot catch the "forgot to call it inside `connect`" mutation (build the URL right after `decide`).

use std::cell::Cell;
use std::fs;
use std::path::PathBuf;

use hreader_desktop::options::ShellOptions;
use hreader_desktop::spawn_decision::{Conflict, Probe};
use hreader_desktop::{connect_with, StartupError};

/// A probe that varies by phase: the first probe round (`decide`) uses steps[0]; the later round (the pre-navigation recheck) uses steps[1].
/// Both `decide` and `recheck` open with `port_open`, so the "number of rounds opened" is the phase index.
struct Scripted {
    steps: Vec<(bool, bool, Option<u32>)>,
    /// How many probe rounds have been opened (`decide` is one round, the pre-navigation recheck is one round).
    rounds: Cell<usize>,
    /// The phase index used by this round: fixed by this round's `port_open`, shared by all three methods within the round.
    at: Cell<usize>,
}

impl Scripted {
    fn new(steps: &[(bool, bool, Option<u32>)]) -> Self {
        Self {
            steps: steps.to_vec(),
            rounds: Cell::new(0),
            at: Cell::new(0),
        }
    }

    fn current(&self) -> (bool, bool, Option<u32>) {
        self.steps[self.at.get().min(self.steps.len() - 1)]
    }
}

impl Probe for Scripted {
    fn port_open(&self, _port: u16) -> bool {
        self.at.set(self.rounds.get());
        self.rounds.set(self.rounds.get() + 1);
        self.current().0
    }

    fn process_alive(&self, _pid: u32) -> bool {
        self.current().1
    }

    fn health_pid(&self, _port: u16) -> Option<u32> {
        self.current().2
    }
}

struct Fixture {
    root: PathBuf,
}

impl Fixture {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!("hr-desktop-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("home/.hreader")).expect("create home");
        fs::create_dir_all(root.join("ws")).expect("create workspace");
        fs::write(
            root.join("ws/doc.html"),
            "<article data-hr-id=\"a\">x</article>",
        )
        .expect("write doc");
        hreader_desktop::exec_guard::write_executable(&root.join("fake-hr"), "#!/bin/sh\n")
            .expect("write fake CLI");
        fs::write(
            root.join("home/.hreader/daemon.json"),
            format!(
                "{{\"port\":8123,\"token\":\"tok\",\"pid\":42,\"workspace\":{:?}}}",
                root.join("ws").to_string_lossy()
            ),
        )
        .expect("write daemon.json");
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

    fn argv(&self) -> Vec<String> {
        vec![
            "--open".to_string(),
            self.root.join("ws/doc.html").to_string_lossy().into_owned(),
        ]
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn conflict_of(error: StartupError) -> Conflict {
    match error {
        StartupError::Conflict(conflict) => conflict,
        other => panic!("expected a conflict, got {other:?}"),
    }
}

#[test]
fn navigation_is_refused_when_the_port_changes_hands_before_it() {
    let fixture = Fixture::new("recheck");
    // Round one (`decide`) is ourselves; round two (the pre-navigation recheck) has already changed hands.
    // Refusing = no Session = no webview navigation, so whoever grabbed the port never receives the first request bearing `?t=`.
    let probe = Scripted::new(&[(true, true, Some(42)), (true, true, Some(7))]);
    // `connect_with` may spawn a CLI internally; hold the exec guard's read
    // half around the call so a fork can never overlap a fixture's write fd.
    let _exec_guard = hreader_desktop::exec_guard::spawn_guard();
    let Err(error) = connect_with(
        &fixture.argv(),
        &fixture.options(),
        &probe,
        hreader_desktop::signals::watch(),
    ) else {
        panic!("navigation was allowed although the TOCTOU recheck failed");
    };
    assert_eq!(conflict_of(error), Conflict::NotAnHreaderDaemon);
    assert_eq!(
        probe.rounds.get(),
        2,
        "the recheck round must actually have run"
    );
}

#[test]
fn navigation_happens_when_the_same_daemon_still_answers() {
    let fixture = Fixture::new("recheck-ok");
    let probe = Scripted::new(&[(true, true, Some(42))]);
    let _exec_guard = hreader_desktop::exec_guard::spawn_guard();
    let session = connect_with(
        &fixture.argv(),
        &fixture.options(),
        &probe,
        hreader_desktop::signals::watch(),
    )
    .expect("should be allowed");
    assert!(session.url.contains("?t=tok"), "{}", session.url);
    assert_eq!(
        probe.rounds.get(),
        2,
        "even when allowed, the URL is only built after a recheck round"
    );
    session.daemon.reap();
}

#[test]
fn navigation_is_refused_when_the_daemon_died_before_it() {
    let fixture = Fixture::new("recheck-gone");
    let probe = Scripted::new(&[(true, true, Some(42)), (false, false, None)]);
    let _exec_guard = hreader_desktop::exec_guard::spawn_guard();
    let Err(error) = connect_with(
        &fixture.argv(),
        &fixture.options(),
        &probe,
        hreader_desktop::signals::watch(),
    ) else {
        panic!("navigation was allowed although the daemon is already dead");
    };
    assert!(
        matches!(error, StartupError::DaemonGone),
        "the port does not connect either: {error:?}"
    );
}
