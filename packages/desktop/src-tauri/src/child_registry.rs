//! Bookkeeping of child-process ownership: only a pid this process `own`ed may be killed.
//!
//! The pid in `daemon.json` may be a daemon **the user** started themselves (reused after a shell
//! restart) — that is not the shell's child. Without this ledger, exit would kill the user's
//! process by mistake — the single most important entry.

#[derive(Debug, Default)]
pub struct ChildRegistry {
    own: Vec<u32>,
    external: Vec<u32>,
}

impl ChildRegistry {
    pub fn own(&mut self, pid: u32) {
        if !self.own.contains(&pid) {
            self.own.push(pid);
        }
    }

    /// Recorded but not owned: a pid read from `daemon.json` goes through here and never enters the kill list (first-come-first-served, no demotion).
    pub fn adopt_external(&mut self, pid: u32) {
        if !self.own.contains(&pid) && !self.external.contains(&pid) {
            self.external.push(pid);
        }
    }

    pub fn should_kill(&self, pid: u32) -> bool {
        self.own.contains(&pid)
    }

    pub fn owned(&self) -> &[u32] {
        &self.own
    }

    pub fn external(&self) -> &[u32] {
        &self.external
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spawned_child_is_killable() {
        let mut registry = ChildRegistry::default();
        registry.own(1);
        assert!(registry.should_kill(1));
    }

    #[test]
    fn adopted_external_is_never_killable() {
        let mut registry = ChildRegistry::default();
        registry.adopt_external(2);
        assert!(!registry.should_kill(2));
        assert_eq!(registry.external(), [2]);
        assert!(registry.owned().is_empty());
    }

    #[test]
    fn repeated_own_is_idempotent() {
        let mut registry = ChildRegistry::default();
        registry.own(1);
        registry.own(1);
        assert_eq!(registry.owned(), [1]);
    }

    #[test]
    fn own_then_adopt_does_not_downgrade() {
        let mut registry = ChildRegistry::default();
        registry.own(1);
        registry.adopt_external(1);
        assert!(registry.should_kill(1));
        assert!(registry.external().is_empty());
    }

    #[test]
    fn unknown_pid_is_not_killable() {
        let registry = ChildRegistry::default();
        assert!(!registry.should_kill(9));
    }
}
