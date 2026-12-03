//! SIGTERM/SIGINT → graceful shutdown. When the shell is killed the daemon must also have a fate,
//! or the port stays held forever by an unmanaged process (`Child`'s Drop does not kill for you).
//!
//! Platform: on Unix the safe high-level `flag::register` interface of `signal-hook` writes an
//! atomic flag, and the real shutdown runs on a background thread; Windows has no such mechanism,
//! so a no-op stub is used and `hr serve --exit-with-parent`'s parent watchdog is the fallback.

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

/// The product of `watch()`, also the argument to `connect_with`: without it the daemon-connecting
/// step cannot be called.
///
/// Why a type instead of relying on tests: `watch()` must come before `connect()` — `connect`
/// contains the "spawned but not yet owned" window (up to `READY_TIMEOUT`) during which reaping
/// is needed. Once the ordering is a type, "connect before watch" simply does not compile.
/// The field is private: only this module's `watch()`/`watch_with()` can construct one, so no
/// forgeable token exists outside.
pub struct SignalSubscription {
    installed: bool,
}

impl SignalSubscription {
    fn new(installed: bool) -> Self {
        Self { installed }
    }

    /// Whether it installed must be assertable: `--hold` verification cannot rest on "should have installed".
    pub fn installed(&self) -> bool {
        self.installed
    }
}

/// Platform registrar: hands "signal → atomic flag" to the OS; `Err` means it did not install this time (caller rolls back and warns).
pub type Registrar = dyn Fn(i32, Arc<AtomicBool>) -> Result<(), String>;

#[cfg(unix)]
mod platform {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, LazyLock};
    use std::time::Duration;

    use signal_hook::consts::signal::{SIGINT, SIGTERM};

    /// All mutable state of signal shutdown. Production uses the `GLOBAL` singleton; tests each
    /// build a private fixture, so cases share no state and need no reset afterwards.
    pub(super) struct Hub {
        stopped: Arc<AtomicBool>,
        watched: AtomicBool,
        failed: AtomicBool,
        announced: AtomicBool,
    }

    impl Hub {
        pub(super) fn new() -> Self {
            Self {
                stopped: Arc::new(AtomicBool::new(false)),
                watched: AtomicBool::new(false),
                failed: AtomicBool::new(false),
                announced: AtomicBool::new(false),
            }
        }

        pub fn stopped(&self) -> bool {
            self.stopped.load(Ordering::Relaxed)
        }

        /// Idempotent: both `run()` and `window::run()` call it, and repeated registration only installs once.
        pub fn watch(&self) -> super::SignalSubscription {
            match self.watch_with(&register) {
                Ok(subscription) => subscription,
                Err(reason) => {
                    // Do not block startup: without signal shutdown, the exit fallback is the
                    // `--exit-with-parent` parent watchdog.
                    // Warn only once: the failure is already recorded in `failed`; shouting again at every call site only turns the log into noise.
                    if !self.announced.swap(true, Ordering::SeqCst) {
                        eprintln!(
                            "装不上信号处理器（{reason}）：退出收尾交给 --exit-with-parent 看门狗"
                        );
                    }
                    super::SignalSubscription::new(false)
                }
            }
        }

        /// What was registered and whether it took must both be accountable: a registration
        /// failure must roll back and is never retried — rollback + retry would make every call
        /// site fail once and warn once each, while the registrar has no reason why "one more try" would help.
        pub fn watch_with(
            &self,
            registrar: &super::Registrar,
        ) -> Result<super::SignalSubscription, String> {
            if self.failed.load(Ordering::SeqCst) {
                return Err("signal handler registration already failed; not retrying".to_string());
            }
            if self.watched.swap(true, Ordering::SeqCst) {
                return Ok(super::SignalSubscription::new(true));
            }
            for signal in [SIGTERM, SIGINT] {
                if let Err(reason) = registrar(signal, Arc::clone(&self.stopped)) {
                    self.watched.store(false, Ordering::SeqCst);
                    self.failed.store(true, Ordering::SeqCst);
                    return Err(reason);
                }
            }
            Ok(super::SignalSubscription::new(true))
        }
    }

    impl Default for Hub {
        fn default() -> Self {
            Self::new()
        }
    }

    /// The production singleton: the one that really hooks OS signals.
    pub(super) static GLOBAL: LazyLock<Hub> = LazyLock::new(Hub::new);

    const POLL: Duration = Duration::from_millis(50);

    fn register(signal: i32, flag: Arc<AtomicBool>) -> Result<(), String> {
        signal_hook::flag::register(signal, flag)
            .map(|_id| ())
            .map_err(|error| error.to_string())
    }

    pub fn stopped() -> bool {
        GLOBAL.stopped()
    }

    pub fn watch() -> super::SignalSubscription {
        GLOBAL.watch()
    }

    pub fn watch_with(registrar: &super::Registrar) -> Result<super::SignalSubscription, String> {
        GLOBAL.watch_with(registrar)
    }

    /// Call `on_stop` once when a signal arrives (runs on a normal thread, so it may safely touch the tauri event loop).
    pub fn on_stop(on_stop: impl FnOnce() + Send + 'static) {
        std::thread::spawn(move || {
            while !stopped() {
                std::thread::sleep(POLL);
            }
            on_stop();
        });
    }

    /// Windowless mode (`--hold`): wait for a signal or the timeout; after returning, the caller's `Drop` reaps.
    pub fn wait_or_timeout(timeout: Duration) {
        // The options layer already caps --hold at 86400s; checked_add is the fallback here — an overflow closes as "immediate timeout" instead of panicking.
        let deadline = std::time::Instant::now()
            .checked_add(timeout)
            .unwrap_or_else(std::time::Instant::now);
        while !stopped() && std::time::Instant::now() < deadline {
            std::thread::sleep(POLL);
        }
    }
}

/// Windows: no portable SIGTERM shutdown exists — all no-ops. Call sites need no `cfg` (signatures match the Unix version).
#[cfg(not(unix))]
mod platform {
    use std::time::Duration;

    /// There is no signal state on Windows; this type only exists so tests share the "private fixture per case" pattern with the Unix version.
    pub(super) struct Hub;

    impl Hub {
        pub(super) fn new() -> Self {
            Self
        }

        pub fn stopped(&self) -> bool {
            false
        }

        pub fn watch(&self) -> super::SignalSubscription {
            super::SignalSubscription::new(false)
        }

        pub fn watch_with(
            &self,
            _registrar: &super::Registrar,
        ) -> Result<super::SignalSubscription, String> {
            Ok(super::SignalSubscription::new(false))
        }
    }

    impl Default for Hub {
        fn default() -> Self {
            Self::new()
        }
    }

    pub(super) static GLOBAL: Hub = Hub;

    pub fn stopped() -> bool {
        GLOBAL.stopped()
    }

    pub fn watch() -> super::SignalSubscription {
        GLOBAL.watch()
    }

    pub fn watch_with(registrar: &super::Registrar) -> Result<super::SignalSubscription, String> {
        GLOBAL.watch_with(registrar)
    }

    pub fn on_stop(_on_stop: impl FnOnce() + Send + 'static) {}

    /// Only the timeout can be awaited: an early exit for `--hold` does not exist on Windows.
    pub fn wait_or_timeout(timeout: Duration) {
        std::thread::sleep(timeout);
    }
}

pub use platform::{on_stop, stopped, wait_or_timeout, watch, watch_with};

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn watching_twice_is_idempotent() {
        let hub = platform::Hub::new();
        hub.watch();
        hub.watch();
        assert!(!hub.stopped(), "reported stopped before any signal arrived");
    }

    #[cfg(unix)]
    #[test]
    fn register_failure_rolls_back_and_is_not_retried() {
        let hub = platform::Hub::new();
        let failing = |_signal: i32, _flag: Arc<AtomicBool>| -> Result<(), String> {
            Err("boom".to_string())
        };
        match hub.watch_with(&failing) {
            Ok(_) => panic!("a registration failure must bubble up"),
            Err(error) => assert!(
                error.contains("boom"),
                "the reason must be carried verbatim: {error}"
            ),
        }
        let never = |_signal: i32, _flag: Arc<AtomicBool>| -> Result<(), String> {
            panic!("the registrar must not be touched after a failure")
        };
        match hub.watch_with(&never) {
            Ok(_) => panic!("no subscription may be yielded after a failure"),
            Err(error) => assert!(
                error.contains("not retrying"),
                "must say it is a no-retry: {error}"
            ),
        }
    }

    #[cfg(unix)]
    #[test]
    fn installed_reports_a_handler_that_is_really_registered() {
        assert!(
            watch().installed(),
            "this machine must be able to install SIGTERM/SIGINT"
        );
        let hub = platform::Hub::new();
        let accepting = |_signal: i32, _flag: Arc<AtomicBool>| -> Result<(), String> { Ok(()) };
        assert!(hub
            .watch_with(&accepting)
            .expect("must install")
            .installed());
    }

    #[cfg(unix)]
    #[test]
    fn watch_with_reports_each_signal_it_registers() {
        use signal_hook::consts::signal::{SIGINT, SIGTERM};

        let hub = platform::Hub::new();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = seen.clone();
        let registrar = move |signal: i32, _flag: Arc<AtomicBool>| -> Result<(), String> {
            recorded.lock().expect("lock not poisoned").push(signal);
            Ok(())
        };
        hub.watch_with(&registrar).expect("must install");
        let mut signals = seen.lock().expect("lock not poisoned").clone();
        signals.sort_unstable();
        assert_eq!(signals, vec![SIGINT, SIGTERM]);
    }

    #[test]
    fn waiting_returns_after_the_timeout() {
        let started = std::time::Instant::now();
        wait_or_timeout(Duration::from_millis(120));
        assert!(started.elapsed() >= Duration::from_millis(120));
    }
}
