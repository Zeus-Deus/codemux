#[derive(Debug, Default)]
pub(crate) struct QueueHold {
    held: bool,
    release: Option<String>,
    taken: bool,
}

impl QueueHold {
    pub fn hold(&mut self) {
        self.held = true;
        self.taken = false;
        self.release = None;
    }

    pub fn is_held(&self) -> bool {
        self.held
    }

    pub fn pinned(&self) -> Option<&str> {
        self.release.as_deref().filter(|_| self.held || self.taken)
    }

    pub fn goes_first(&self) -> bool {
        self.held || self.taken
    }

    pub fn admits(&mut self, front: Option<&str>) -> bool {
        if !self.held {
            return true;
        }
        match front {
            None => false,
            Some(id) => self.release.as_deref() == Some(id),
        }
    }

    pub fn can_select(&mut self, id: &str, state: super::types::QueuedDeliveryState) -> bool {
        use super::types::QueuedDeliveryState::*;
        match state {
            Held => { self.hold(); false }
            Blocked => false,
            Disposed => true,
            Ready => self.admits(Some(id)),
        }
    }

    pub fn release_with(&mut self, id: &str) -> Option<String> {
        if self.held || self.taken {
            self.release.replace(id.to_owned())
        } else {
            None
        }
    }

    pub fn revert_release(&mut self, id: &str, previous: Option<String>) {
        if self.release.as_deref() == Some(id) {
            self.release = previous;
        }
    }

    pub fn settle(&mut self, id: &str, started: bool) {
        if self.release.as_deref() == Some(id) {
            self.release = None;
            if started {
                self.held = false;
            }
        }
    }

    pub fn take(&mut self) -> bool {
        let was_held = std::mem::take(&mut self.held);
        if was_held {
            self.taken = true;
        }
        was_held
    }

    pub fn settle_take(&mut self, was_held: bool, started: bool) -> bool {
        if !was_held || !self.taken {
            return false;
        }
        self.taken = false;
        if started {
            self.release = None;
        } else {
            self.held = true;
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unheld_queue_always_drains() {
        let mut hold = QueueHold::default();
        assert!(hold.admits(Some("a")));
        assert!(hold.admits(None));
    }

    #[test]
    fn held_queue_admits_only_the_released_item_until_it_starts() {
        let mut hold = QueueHold::default();
        hold.hold();
        assert!(!hold.admits(Some("a")));
        hold.release_with("b");
        assert!(!hold.admits(Some("a")));
        assert!(hold.admits(Some("b")));
        hold.settle("b", false);
        assert!(!hold.admits(Some("a")));
        hold.release_with("a");
        hold.settle("a", true);
        assert!(hold.admits(Some("c")));
    }

    #[test]
    fn stop_during_a_release_wins() {
        let mut hold = QueueHold::default();
        hold.hold();
        hold.release_with("a");
        hold.hold();
        hold.settle("a", true);
        assert!(hold.is_held());
    }

    #[test]
    fn orchestration_message_empty_queue_retains_stop_hold() {
        let mut hold = QueueHold::default();
        hold.hold();
        assert!(!hold.admits(None));
        assert!(hold.is_held());
    }

    #[test]
    fn failed_manual_send_restores_the_hold() {
        let mut hold = QueueHold::default();
        hold.hold();
        let was_held = hold.take();
        assert!(!hold.is_held());
        hold.settle_take(was_held, false);
        assert!(hold.is_held());
        let mut unheld = QueueHold::default();
        let was_held = unheld.take();
        unheld.settle_take(was_held, false);
        assert!(!unheld.is_held());
    }

    #[test]
    fn restored_hold_keeps_an_earlier_release() {
        let mut hold = QueueHold::default();
        hold.hold();
        hold.release_with("m");
        let was_held = hold.take();
        hold.settle_take(was_held, false);
        assert!(hold.admits(Some("m")));
    }

    #[test]
    fn failed_send_now_returns_the_release_it_replaced() {
        let mut hold = QueueHold::default();
        hold.hold();
        hold.release_with("m");
        let previous = hold.release_with("q");
        hold.revert_release("q", previous);
        assert!(hold.admits(Some("m")));
        let previous = hold.release_with("q");
        hold.hold();
        hold.revert_release("q", previous);
        assert!(!hold.admits(Some("m")));
    }

    #[test]
    fn send_now_during_a_taken_hold_survives_its_restore() {
        let mut hold = QueueHold::default();
        hold.hold();
        let was_held = hold.take();
        hold.release_with("q");
        hold.settle_take(was_held, false);
        assert!(hold.admits(Some("q")));
        let mut hold = QueueHold::default();
        hold.hold();
        let was_held = hold.take();
        hold.release_with("q");
        hold.hold();
        hold.settle_take(was_held, false);
        assert!(!hold.admits(Some("q")));
    }

    #[test]
    fn manual_send_during_a_taken_hold_goes_first_until_the_take_settles() {
        let mut hold = QueueHold::default();
        hold.hold();
        let was_held = hold.take();
        assert!(hold.goes_first());
        hold.release_with("n");
        assert!(hold.settle_take(was_held, false));
        assert!(hold.admits(Some("n")));
        let mut hold = QueueHold::default();
        hold.hold();
        let was_held = hold.take();
        assert!(hold.settle_take(was_held, true));
        assert!(!hold.goes_first());
        assert!(!hold.is_held());
    }

    #[test]
    fn orchestration_message_drain_policy_skips_refused_items_without_releasing_stop() {
        use crate::agent_provider::types::QueuedDeliveryState::*;
        let mut hold=QueueHold::default();
        assert!(!hold.can_select("revoked",Blocked));
        assert!(hold.can_select("next",Ready));
        hold.hold();
        assert!(!hold.can_select("revoked",Blocked));
        assert!(!hold.can_select("next",Ready));
        assert!(hold.can_select("disposed",Disposed));
        hold.release_with("human");
        assert!(hold.can_select("human",Ready));
        hold.settle("human",false);
        assert!(!hold.can_select("next",Ready));
        hold.release_with("human-2");
        hold.settle("human-2",true);
        assert!(hold.can_select("next",Ready));
    }

    #[test]
    fn stop_during_a_taken_hold_drops_the_release() {
        let mut hold = QueueHold::default();
        hold.hold();
        hold.release_with("m");
        let was_held = hold.take();
        hold.hold();
        hold.settle_take(was_held, false);
        assert!(!hold.admits(Some("m")));
    }
}

#[cfg(test)]
#[derive(Debug)]
pub(crate) struct TestCheckpoint {
    pub release: bool,
    pub held: std::sync::atomic::AtomicBool,
}
#[cfg(test)]
#[async_trait::async_trait]
impl crate::agent_provider::TurnDispatchCheckpoint for TestCheckpoint {
    fn native_stop_generation(&self) -> Result<u64, crate::agent_provider::ProviderError> { Ok(0) }

    fn releases_queue_hold(&self) -> bool { self.release }
    fn queued_delivery_state(&self) -> crate::agent_provider::types::QueuedDeliveryState {
        if self.held.load(std::sync::atomic::Ordering::SeqCst) { crate::agent_provider::types::QueuedDeliveryState::Held }
        else { crate::agent_provider::types::QueuedDeliveryState::Ready }
    }
    async fn prepare(&self) {}
    async fn commit(&self) {}
    async fn abort(&self) {}
}
