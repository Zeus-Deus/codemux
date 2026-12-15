use crate::automations::recurrence;
use crate::database::automation_triggers::AutomationTrigger;
use crate::database::{AutomationRecord, AutomationRunRecord, DatabaseStore};
use chrono::{DateTime, SecondsFormat, Timelike, Utc};

pub const TICK_INTERVAL_SECS: u64 = 60;

/// Floor an instant to the start of its minute and format it as the
/// canonical `scheduled_for` dedup key — RFC 3339, UTC, second
/// precision. `record_automation_run`'s `UNIQUE(automation_id,
/// scheduled_for)` constraint then makes a re-delivered tick within the
/// same minute a no-op insert.
pub fn fire_key(at: DateTime<Utc>) -> String {
    at.with_second(0)
        .and_then(|t| t.with_nanosecond(0))
        .unwrap_or(at)
        .to_rfc3339_opts(SecondsFormat::Secs, true)
}

pub fn is_due(automation: &AutomationRecord, now: DateTime<Utc>) -> bool {
    if !automation.enabled || automation.trigger_type != AutomationTrigger::Schedule {
        return false;
    }
    match automation.next_run_at.as_deref().and_then(parse_utc) {
        Some(next) => next <= now,
        None => false,
    }
}

/// Parse an RFC 3339 timestamp to `DateTime<Utc>`, returning `None` on
/// any malformed value rather than panicking the scheduler loop.
fn parse_utc(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

fn has_active_run(db: &DatabaseStore, automation_id: i64) -> bool {
    db.list_automation_runs(automation_id, 20)
        .iter()
        .any(|run| run.status == "scheduled" || run.status == "running")
}

pub fn tick(
    db: &DatabaseStore,
    now: DateTime<Utc>,
    local_only: bool,
) -> Vec<AutomationRunRecord> {
    let mut fired = Vec::new();

    for automation in db.list_automations() {
        if local_only && automation.host_id.is_some() {
            continue;
        }
        if !is_due(&automation, now) {
            continue;
        }

        let key = fire_key(now);
        let busy = has_active_run(db, automation.id);
        let status = if busy { "skipped_busy" } else { "scheduled" };

        match db.record_automation_run(automation.id, status, &key, automation.host_id, None) {
            Ok(Some(run)) => {
                if busy {
                    eprintln!(
                        "[codemux::scheduler] automation {} skipped: previous run still active",
                        automation.id
                    );
                } else {
                    fired.push(run);
                }
            }
            Ok(None) => {}
            Err(error) => {
                eprintln!(
                    "[codemux::scheduler] failed to record run for automation {}: {error}",
                    automation.id
                );
            }
        }

        match recurrence::next_occurrence(&automation.schedule, now) {
            Ok(next) => {
                let next_str = next.map(|dt| dt.to_rfc3339());
                if let Err(error) =
                    db.set_automation_next_run(automation.id, next_str.as_deref())
                {
                    eprintln!(
                        "[codemux::scheduler] failed to advance automation {}: {error}",
                        automation.id
                    );
                }
            }
            Err(error) => {
                eprintln!(
                    "[codemux::scheduler] invalid schedule on automation {}: {error} \
                     — clearing next run so it stops re-firing",
                    automation.id
                );
                if let Err(clear_error) =
                    db.set_automation_next_run(automation.id, None)
                {
                    eprintln!(
                        "[codemux::scheduler] failed to clear next run for automation {}: {clear_error}",
                        automation.id
                    );
                }
            }
        }
    }

    fired
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn automation(enabled: bool, next_run_at: Option<&str>) -> AutomationRecord {
        AutomationRecord {
            id: 1,
            server_id: None,
            name: "Test".to_string(),
            prompt: "do the thing".to_string(),
            agent: "claude".to_string(),
            schedule: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY".to_string(),
            timezone: "UTC".to_string(),
            host_id: None,
            project_path: None,
            project_remote: None,
            enabled,
            retention_limit: 10,
            last_run_at: None,
            next_run_at: next_run_at.map(str::to_string),
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            deleted_at: None,
            dirty: false,
            trigger_type: Default::default(),
            webhook_id: None,
            webhook_token: None,
            webhook_signature: None,
            webhook_secret_ref: None,
        }
    }

    #[test]
    fn fire_key_floors_to_the_minute() {
        let at = Utc.with_ymd_and_hms(2026, 1, 2, 9, 7, 43).unwrap();
        assert_eq!(fire_key(at), "2026-01-02T09:07:00Z");
    }

    #[test]
    fn fire_key_is_stable_across_a_minute() {
        let early = Utc.with_ymd_and_hms(2026, 1, 2, 9, 7, 1).unwrap();
        let late = Utc.with_ymd_and_hms(2026, 1, 2, 9, 7, 59).unwrap();
        assert_eq!(fire_key(early), fire_key(late));
    }

    #[test]
    fn due_when_enabled_and_next_run_has_arrived() {
        let now = Utc.with_ymd_and_hms(2026, 1, 2, 9, 0, 0).unwrap();
        let a = automation(true, Some("2026-01-02T09:00:00+00:00"));
        assert!(is_due(&a, now));

        let earlier = automation(true, Some("2026-01-02T08:00:00+00:00"));
        assert!(is_due(&earlier, now));
    }

    #[test]
    fn not_due_when_next_run_is_in_the_future() {
        let now = Utc.with_ymd_and_hms(2026, 1, 2, 9, 0, 0).unwrap();
        let a = automation(true, Some("2026-01-02T10:00:00+00:00"));
        assert!(!is_due(&a, now));
    }

    #[test]
    fn not_due_when_paused_even_if_next_run_has_arrived() {
        let now = Utc.with_ymd_and_hms(2026, 1, 2, 9, 0, 0).unwrap();
        let a = automation(false, Some("2026-01-02T09:00:00+00:00"));
        assert!(!is_due(&a, now));
    }

    #[test]
    fn not_due_when_recurrence_is_exhausted() {
        let now = Utc.with_ymd_and_hms(2026, 1, 2, 9, 0, 0).unwrap();
        let a = automation(true, None);
        assert!(!is_due(&a, now));
    }

    #[test]
    fn webhook_automation_is_never_due() {
        let now = Utc.with_ymd_and_hms(2026, 1, 2, 9, 0, 0).unwrap();
        let mut a = automation(true, Some("2026-01-02T09:00:00+00:00"));
        a.trigger_type = AutomationTrigger::Webhook;
        assert!(!is_due(&a, now));
    }

    #[test]
    fn not_due_when_next_run_is_malformed() {
        let now = Utc::now();
        let a = automation(true, Some("not-a-timestamp"));
        assert!(!is_due(&a, now));
    }

    fn insert_due(db: &DatabaseStore, next_run: Option<&str>) -> AutomationRecord {
        let a = db
            .insert_automation(&crate::database::AutomationInput {
                name: "Test".to_string(),
                prompt: "do the thing".to_string(),
                agent: "claude".to_string(),
                schedule: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY".to_string(),
                timezone: "UTC".to_string(),
                host_id: None,
                project_path: None,
                project_remote: None,
                retention_limit: 10,
                trigger_type: None,
            })
            .unwrap();
        db.set_automation_next_run(a.id, next_run).unwrap();
        db.get_automation(a.id).unwrap()
    }

    #[test]
    fn tick_fires_a_due_automation_and_advances_it() {
        let db = crate::database::init_test_database();
        let now = Utc.with_ymd_and_hms(2026, 1, 2, 9, 0, 0).unwrap();
        let a = insert_due(&db, Some("2026-01-02T09:00:00+00:00"));

        let fired = tick(&db, now, false);
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].automation_id, a.id);
        assert_eq!(fired[0].status, "scheduled");

        let advanced = db.get_automation(a.id).unwrap();
        assert!(advanced.next_run_at.is_some());
        assert_ne!(
            advanced.next_run_at.as_deref(),
            Some("2026-01-02T09:00:00+00:00")
        );
    }

    #[test]
    fn tick_ignores_an_automation_whose_next_run_is_in_the_future() {
        let db = crate::database::init_test_database();
        let now = Utc.with_ymd_and_hms(2026, 1, 2, 9, 0, 0).unwrap();
        insert_due(&db, Some("2026-01-02T10:00:00+00:00"));

        assert!(tick(&db, now, false).is_empty());
    }

    #[test]
    fn tick_does_not_refire_the_same_slot() {
        let db = crate::database::init_test_database();
        let now = Utc.with_ymd_and_hms(2026, 1, 2, 9, 0, 0).unwrap();
        let a = insert_due(&db, Some("2026-01-02T09:00:00+00:00"));

        assert_eq!(tick(&db, now, false).len(), 1);
        assert!(tick(&db, now, false).is_empty());
        assert_eq!(db.list_automation_runs(a.id, 10).len(), 1);
    }

    #[test]
    fn tick_clears_next_run_on_an_unparseable_schedule() {
        // A schedule the recurrence engine can't parse must not pin the
        // automation at a past `next_run_at` — that would re-fire it on
        // every tick, once a minute, forever. `tick` clears
        // `next_run_at` instead, so the automation fires at most once
        // and then goes dormant.
        let db = crate::database::init_test_database();
        let now = Utc.with_ymd_and_hms(2026, 1, 2, 9, 0, 0).unwrap();
        let a = db
            .insert_automation(&crate::database::AutomationInput {
                name: "Broken".to_string(),
                prompt: "p".to_string(),
                agent: "claude".to_string(),
                schedule: "this is not a valid RRULE".to_string(),
                timezone: "UTC".to_string(),
                host_id: None,
                project_path: None,
                project_remote: None,
                retention_limit: 10,
                trigger_type: None,
            })
            .unwrap();
        db.set_automation_next_run(a.id, Some("2026-01-02T09:00:00+00:00"))
            .unwrap();

        assert_eq!(tick(&db, now, false).len(), 1);
        assert!(db.get_automation(a.id).unwrap().next_run_at.is_none());

        let later = Utc.with_ymd_and_hms(2026, 1, 2, 9, 1, 0).unwrap();
        assert!(tick(&db, later, false).is_empty());
        assert_eq!(db.list_automation_runs(a.id, 10).len(), 1);
    }

    #[test]
    fn tick_records_skipped_busy_when_a_previous_run_is_still_active() {
        let db = crate::database::init_test_database();
        let now = Utc.with_ymd_and_hms(2026, 1, 2, 9, 0, 0).unwrap();
        let a = insert_due(&db, Some("2026-01-02T09:00:00+00:00"));

        db.record_automation_run(a.id, "running", "2026-01-01T09:00:00Z", None, None)
            .unwrap();

        let fired = tick(&db, now, false);
        assert!(fired.is_empty());
        let runs = db.list_automation_runs(a.id, 10);
        assert!(runs.iter().any(|r| r.status == "skipped_busy"));
    }

    #[test]
    fn tick_skips_a_paused_automation() {
        let db = crate::database::init_test_database();
        let now = Utc.with_ymd_and_hms(2026, 1, 2, 9, 0, 0).unwrap();
        let a = insert_due(&db, Some("2026-01-02T09:00:00+00:00"));
        db.set_automation_enabled(a.id, false).unwrap();

        assert!(tick(&db, now, false).is_empty());
        assert_eq!(db.list_automation_runs(a.id, 10).len(), 0);
    }

    #[test]
    fn tick_local_only_skips_host_assigned_automations() {
        let db = crate::database::init_test_database();
        let now = Utc.with_ymd_and_hms(2026, 1, 2, 9, 0, 0).unwrap();
        let a = db
            .insert_automation(&crate::database::AutomationInput {
                name: "Remote".to_string(),
                prompt: "p".to_string(),
                agent: "claude".to_string(),
                schedule: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY".to_string(),
                timezone: "UTC".to_string(),
                host_id: Some(7),
                project_path: None,
                project_remote: None,
                retention_limit: 10,
                trigger_type: None,
            })
            .unwrap();
        db.set_automation_next_run(a.id, Some("2026-01-02T09:00:00+00:00"))
            .unwrap();

        assert!(tick(&db, now, true).is_empty());
        assert_eq!(tick(&db, now, false).len(), 1);
    }
}
