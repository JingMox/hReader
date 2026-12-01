//! The pure decision of "should I spawn the daemon": each of the four states maps to exactly one outcome.
//!
//! The probing ability is injected via `Probe` — unit tests use fakes, and the real implementation
//! (TCP / `kill -0` / `GET /healthz`) lives in `supervisor.rs`. Probing and deciding are split so
//! a scene that is hard to reproduce on a real machine — "the port is held by someone else" — stays unit-testable.

use crate::daemon_file::{DaemonInfo, DaemonState};

pub trait Probe {
    fn port_open(&self, port: u16) -> bool;
    fn process_alive(&self, pid: u32) -> bool;
    /// The pid inside the `/healthz` reply (`None` when it is not hReader or unreachable).
    /// Take the pid, not just "alive": when another process holds the port, the reply pid does not match the file's pid — that is exactly the third state's criterion.
    fn health_pid(&self, port: u16) -> Option<u32>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// The daemon the file points to is alive and healthy: reuse it, do not spawn again (and never kill).
    Reuse(DaemonInfo),
    /// Ours to spawn; `stale` means the file holds dead residue that must be cleaned first.
    Spawn { stale: bool },
    /// What sits on the port is not an hReader daemon: neither kill nor overwrite — fail out.
    Conflicted(Conflict),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Conflict {
    /// The pid in the file is dead, yet something is listening on the port.
    PortOwnedByOther,
    /// The pid in the file is alive, but `/healthz` is not answered by hReader.
    NotAnHreaderDaemon,
}

impl Conflict {
    /// Key for the human-readable message (the translation lives in the presentation layer; assert on the key, not the assembled sentence).
    pub fn message_key(self) -> &'static str {
        match self {
            Conflict::PortOwnedByOther => "port_taken",
            Conflict::NotAnHreaderDaemon => "daemon_unrecognized",
        }
    }
}

pub fn decide(state: &DaemonState, probe: &dyn Probe) -> Decision {
    match state {
        DaemonState::Absent => Decision::Spawn { stale: false },
        DaemonState::Present(info) => present(info, probe),
    }
}

/// Verdict of the pre-navigation recheck: after `decide` says "reuse" and before `connect` really
/// goes, the port may already have been snatched; whoever grabbed it receives the first request
/// bearing `?t=` (which is stealing the token). So only "still the same hReader" is allowed through.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RecheckError {
    Conflicted(Conflict),
    /// At recheck time even the port is unreachable: the daemon exited while we were preparing to navigate.
    Gone,
}

pub fn recheck(info: &DaemonInfo, probe: &dyn Probe) -> Result<(), RecheckError> {
    match decide(&DaemonState::Present(info.clone()), probe) {
        Decision::Reuse(_) => Ok(()),
        Decision::Conflicted(conflict) => Err(RecheckError::Conflicted(conflict)),
        Decision::Spawn { .. } => Err(RecheckError::Gone),
    }
}

fn present(info: &DaemonInfo, probe: &dyn Probe) -> Decision {
    if !probe.port_open(info.port) {
        return Decision::Spawn { stale: true };
    }
    match probe.health_pid(info.port) {
        Some(pid) if pid == info.pid => Decision::Reuse(info.clone()),
        Some(_) => Decision::Conflicted(Conflict::NotAnHreaderDaemon),
        None if probe.process_alive(info.pid) => Decision::Conflicted(Conflict::NotAnHreaderDaemon),
        None => Decision::Conflicted(Conflict::PortOwnedByOther),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Fake {
        port_open: bool,
        pid_alive: bool,
        health_pid: Option<u32>,
    }

    impl Probe for Fake {
        fn port_open(&self, _port: u16) -> bool {
            self.port_open
        }
        fn process_alive(&self, _pid: u32) -> bool {
            self.pid_alive
        }
        fn health_pid(&self, _port: u16) -> Option<u32> {
            self.health_pid
        }
    }

    fn info() -> DaemonInfo {
        DaemonInfo {
            port: 8123,
            token: "tok".to_string(),
            pid: 42,
            workspace: PathBuf::from("/ws"),
        }
    }

    fn probe(port_open: bool, pid_alive: bool, health_pid: Option<u32>) -> Fake {
        Fake {
            port_open,
            pid_alive,
            health_pid,
        }
    }

    fn state() -> DaemonState {
        DaemonState::Present(info())
    }

    #[test]
    fn absent_file_means_spawn_without_stale_cleanup() {
        assert_eq!(
            decide(&DaemonState::Absent, &probe(true, true, Some(42))),
            Decision::Spawn { stale: false }
        );
    }

    #[test]
    fn dead_port_means_spawn_after_cleaning_the_residue() {
        assert_eq!(
            decide(&state(), &probe(false, false, None)),
            Decision::Spawn { stale: true }
        );
    }

    #[test]
    fn live_healthy_daemon_is_reused() {
        assert_eq!(
            decide(&state(), &probe(true, true, Some(42))),
            Decision::Reuse(info())
        );
    }

    #[test]
    fn port_open_with_dead_pid_is_conflicted() {
        assert_eq!(
            decide(&state(), &probe(true, false, None)),
            Decision::Conflicted(Conflict::PortOwnedByOther)
        );
        // The port is listened on, but the reply carries someone else's pid: same "not my daemon" category.
        assert_eq!(
            decide(&state(), &probe(true, false, Some(7))),
            Decision::Conflicted(Conflict::NotAnHreaderDaemon)
        );
    }

    #[test]
    fn port_open_pid_alive_but_health_fails_is_conflicted() {
        assert_eq!(
            decide(&state(), &probe(true, true, None)),
            Decision::Conflicted(Conflict::NotAnHreaderDaemon)
        );
    }

    #[test]
    fn conflict_keys_are_stable() {
        assert_eq!(Conflict::PortOwnedByOther.message_key(), "port_taken");
        assert_eq!(
            Conflict::NotAnHreaderDaemon.message_key(),
            "daemon_unrecognized"
        );
    }

    /// A probe that changes per step: still ours at `decide` time, already swapped after `advance` (= before real navigation).
    struct Scripted {
        steps: Vec<(bool, bool, Option<u32>)>,
        at: std::cell::Cell<usize>,
    }

    impl Scripted {
        fn new(steps: &[(bool, bool, Option<u32>)]) -> Self {
            Self {
                steps: steps.to_vec(),
                at: std::cell::Cell::new(0),
            }
        }

        fn current(&self) -> (bool, bool, Option<u32>) {
            self.steps[self.at.get().min(self.steps.len() - 1)]
        }

        fn advance(&self) {
            self.at.set(self.at.get() + 1);
        }
    }

    impl Probe for Scripted {
        fn port_open(&self, _port: u16) -> bool {
            self.current().0
        }
        fn process_alive(&self, _pid: u32) -> bool {
            self.current().1
        }
        fn health_pid(&self, _port: u16) -> Option<u32> {
            self.current().2
        }
    }

    #[test]
    fn recheck_rejects_a_squatter_that_took_the_port_after_reuse() {
        let probe = Scripted::new(&[(true, true, Some(42)), (true, true, Some(7))]);
        assert_eq!(decide(&state(), &probe), Decision::Reuse(info()));
        probe.advance();
        assert_eq!(
            recheck(&info(), &probe),
            Err(RecheckError::Conflicted(Conflict::NotAnHreaderDaemon))
        );
    }

    #[test]
    fn recheck_rejects_when_health_stops_answering() {
        let probe = Scripted::new(&[(true, true, Some(42)), (true, true, None)]);
        assert_eq!(decide(&state(), &probe), Decision::Reuse(info()));
        probe.advance();
        assert_eq!(
            recheck(&info(), &probe),
            Err(RecheckError::Conflicted(Conflict::NotAnHreaderDaemon))
        );
    }

    #[test]
    fn recheck_reports_a_daemon_that_died_before_navigation() {
        let probe = Scripted::new(&[(true, true, Some(42)), (false, false, None)]);
        assert_eq!(decide(&state(), &probe), Decision::Reuse(info()));
        probe.advance();
        assert_eq!(recheck(&info(), &probe), Err(RecheckError::Gone));
    }

    #[test]
    fn recheck_passes_when_the_same_daemon_still_answers() {
        let probe = Scripted::new(&[(true, true, Some(42))]);
        assert_eq!(recheck(&info(), &probe), Ok(()));
    }
}
