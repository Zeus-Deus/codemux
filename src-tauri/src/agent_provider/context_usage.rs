use super::events::{ContextUsageSnapshot, ProviderRuntimeEvent};
use super::types::ThreadId;

#[derive(Debug, Default, Clone)]
pub struct ContextUsageTracker {
    max_tokens: Option<u64>,
    lifetime_total: u64,
    last_emitted: Option<ContextUsageSnapshot>,
    last_live_used: u64,
}

impl ContextUsageTracker {
    pub fn observe_max_tokens(&mut self, max_tokens: Option<u64>) {
        if let Some(max) = max_tokens.filter(|m| *m > 0) {
            self.max_tokens = Some(max);
        }
    }

    pub fn clear_max_tokens(&mut self) {
        self.max_tokens = None;
    }

    pub fn max_tokens(&self) -> Option<u64> {
        self.max_tokens
    }

    /// Add a per-turn processed figure to the lifetime accumulator.
    ///
    /// For providers that do not maintain their own lifetime counter.
    /// Call exactly once per turn (at turn terminus) — calling it per
    /// assistant message would double-count cache reads, which repeat
    /// in full on every iteration of a turn.
    pub fn add_processed(&mut self, tokens: u64) {
        self.lifetime_total = self.lifetime_total.saturating_add(tokens);
    }

    pub fn observe_lifetime_total(&mut self, total: u64) {
        self.lifetime_total = self.lifetime_total.max(total);
    }

    pub fn lifetime_total(&self) -> u64 {
        self.lifetime_total
    }

    pub fn last_live_used(&self) -> u64 {
        self.last_live_used
    }

    pub fn snapshot(
        &mut self,
        used_tokens: u64,
        last_used_tokens: Option<u64>,
        compacts_automatically: Option<bool>,
    ) -> Option<ContextUsageSnapshot> {
        if used_tokens == 0 {
            return None;
        }
        self.snapshot_for_reported_occupancy(used_tokens, last_used_tokens, compacts_automatically)
    }

    pub(super) fn snapshot_for_reported_occupancy(
        &mut self,
        used_tokens: u64,
        last_used_tokens: Option<u64>,
        compacts_automatically: Option<bool>,
    ) -> Option<ContextUsageSnapshot> {
        self.last_live_used = used_tokens;
        let used = match self.max_tokens {
            Some(max) => used_tokens.min(max),
            None => used_tokens,
        };
        let total_processed_tokens = Some(self.lifetime_total).filter(|total| *total > used);
        let snapshot = ContextUsageSnapshot {
            provider: None,
            used_tokens: used,
            total_processed_tokens,
            max_tokens: self.max_tokens,
            last_used_tokens: last_used_tokens.filter(|v| *v > 0),
            compacts_automatically,
        };
        if self.last_emitted.as_ref() == Some(&snapshot) {
            return None;
        }
        self.last_emitted = Some(snapshot.clone());
        Some(snapshot)
    }

    pub fn events(
        &mut self,
        thread_id: &ThreadId,
        used_tokens: u64,
        last_used_tokens: Option<u64>,
        compacts_automatically: Option<bool>,
    ) -> Vec<ProviderRuntimeEvent> {
        match self.snapshot(used_tokens, last_used_tokens, compacts_automatically) {
            Some(usage) => vec![ProviderRuntimeEvent::ContextUsageUpdated {
                thread_id: thread_id.clone(),
                usage,
            }],
            None => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_occupancy_emits_nothing() {
        let mut t = ContextUsageTracker::default();
        assert!(t.snapshot(0, None, Some(true)).is_none());
    }

    #[test]
    fn identical_repeat_snapshot_is_suppressed() {
        let mut t = ContextUsageTracker::default();
        assert!(t.snapshot(100, None, Some(true)).is_some());
        assert!(t.snapshot(100, None, Some(true)).is_none());
        assert!(t.snapshot(101, None, Some(true)).is_some());
    }

    #[test]
    fn window_is_sticky_and_never_clobbered_by_zero_or_none() {
        let mut t = ContextUsageTracker::default();
        t.observe_max_tokens(Some(200_000));
        t.observe_max_tokens(None);
        t.observe_max_tokens(Some(0));
        assert_eq!(t.max_tokens(), Some(200_000));
    }

    #[test]
    fn clear_max_tokens_drops_the_sticky_window_and_the_clamp_with_it() {
        let mut t = ContextUsageTracker::default();
        t.observe_max_tokens(Some(200_000));
        assert_eq!(t.snapshot(250_000, None, None).unwrap().used_tokens, 200_000);
        t.clear_max_tokens();
        assert_eq!(t.max_tokens(), None);
        let snap = t.snapshot(250_000, None, None).unwrap();
        assert!(snap.max_tokens.is_none(), "no denominator to render");
        assert_eq!(snap.used_tokens, 250_000, "nothing left to clamp against");
        assert_eq!(t.lifetime_total(), 0);
        t.observe_max_tokens(Some(400_000));
        assert_eq!(t.snapshot(250_000, None, None).unwrap().max_tokens, Some(400_000));
    }

    #[test]
    fn total_processed_omitted_unless_strictly_greater_than_used() {
        let mut t = ContextUsageTracker::default();
        assert!(t.snapshot(500, None, None).unwrap().total_processed_tokens.is_none());
        t.add_processed(600);
        assert!(t.snapshot(600, None, None).unwrap().total_processed_tokens.is_none());
        t.add_processed(400);
        let snap = t.snapshot(700, None, None).unwrap();
        assert_eq!(snap.total_processed_tokens, Some(1000));
    }

    #[test]
    fn clamped_used_still_reports_the_real_lifetime_figure() {
        let mut t = ContextUsageTracker::default();
        t.observe_max_tokens(Some(200_000));
        t.add_processed(250_000);
        let snap = t.snapshot(250_000, None, None).unwrap();
        assert_eq!(snap.used_tokens, 200_000);
        assert_eq!(snap.max_tokens, Some(200_000));
        assert_eq!(snap.total_processed_tokens, Some(250_000));
    }

    #[test]
    fn lifetime_total_never_regresses() {
        let mut t = ContextUsageTracker::default();
        t.observe_lifetime_total(5_000);
        t.observe_lifetime_total(1_000);
        assert_eq!(t.lifetime_total(), 5_000);
    }

    #[test]
    fn last_used_is_passed_through_unclamped_and_zero_is_dropped() {
        let mut t = ContextUsageTracker::default();
        t.observe_max_tokens(Some(200_000));
        let snap = t.snapshot(20_000, Some(410_000), None).unwrap();
        assert_eq!(snap.last_used_tokens, Some(410_000));
        let snap = t.snapshot(21_000, Some(0), None).unwrap();
        assert!(snap.last_used_tokens.is_none());
    }

    #[test]
    fn events_wraps_snapshot_into_a_thread_scoped_event() {
        let mut t = ContextUsageTracker::default();
        let tid = ThreadId("t1".into());
        let events = t.events(&tid, 42, None, Some(true));
        match events.as_slice() {
            [ProviderRuntimeEvent::ContextUsageUpdated { thread_id, usage }] => {
                assert_eq!(thread_id.0, "t1");
                assert_eq!(usage.used_tokens, 42);
                assert_eq!(usage.compacts_automatically, Some(true));
            }
            other => panic!("expected one ContextUsageUpdated, got {other:?}"),
        }
        assert!(t.events(&tid, 42, None, Some(true)).is_empty());
    }
}
