use super::*;

pub(super) fn create_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS pr_watches (
            thread_id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            pr_number INTEGER NOT NULL,
            pr_url TEXT,
            status TEXT NOT NULL,
            generation INTEGER NOT NULL,
            max_attempts INTEGER NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            comment_streak INTEGER NOT NULL DEFAULT 0,
            head_sha TEXT,
            baselined INTEGER NOT NULL DEFAULT 0,
            failure_pending_since_ms INTEGER,
            last_checked_at_ms INTEGER,
            last_wake_at_ms INTEGER,
            last_wake_summary TEXT,
            last_error TEXT,
            stop_reason TEXT,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pr_watch_seen (
            thread_id TEXT NOT NULL,
            event_key TEXT NOT NULL,
            seen_at_ms INTEGER NOT NULL,
            PRIMARY KEY (thread_id, event_key)
        );",
    )
    .map_err(|e| format!("Failed to create PR watch tables: {e}"))?;
    if let Err(e) = conn.execute(
        "ALTER TABLE pr_watches ADD COLUMN wake_on_green INTEGER NOT NULL DEFAULT 0",
        [],
    ) {
        if !e.to_string().contains("duplicate column name") {
            return Err(format!("Failed to migrate PR watch tables: {e}"));
        }
    }
    Ok(())
}

pub(crate) fn finished_reason(state: &str) -> String {
    format!("{FINISHED_PREFIX}{}", state.to_ascii_lowercase())
}

const FINISHED_PREFIX: &str = "Pull request was ";

fn is_finished(watch: &PrWatchRecord) -> bool {
    watch.status == PR_WATCH_ENDED
        && watch.stop_reason.as_deref().is_some_and(|reason| reason.starts_with(FINISHED_PREFIX))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentWatchStart {
    Started(PrWatchRecord),
    AlreadyWatching(PrWatchRecord),
    Exhausted(PrWatchRecord),
    OtherPullRequest(PrWatchRecord),
}

pub const PR_WATCH_ACTIVE: &str = "active";
pub const PR_WATCH_EXHAUSTED: &str = "exhausted";
pub const PR_WATCH_ENDED: &str = "ended";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrWatchRecord {
    pub thread_id: String,
    pub workspace_id: String,
    pub pr_number: u32,
    pub pr_url: Option<String>,
    pub status: String,
    #[serde(skip)]
    pub generation: i64,
    pub max_attempts: u32,
    pub attempts: u32,
    pub comment_streak: u32,
    pub head_sha: Option<String>,
    #[serde(skip)]
    pub baselined: bool,
    #[serde(skip)]
    pub failure_pending_since_ms: Option<i64>,
    pub last_checked_at_ms: Option<i64>,
    pub last_wake_at_ms: Option<i64>,
    pub last_wake_summary: Option<String>,
    pub last_error: Option<String>,
    pub stop_reason: Option<String>,
    pub wake_on_green: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

const SELECT_COLUMNS: &str = "thread_id, workspace_id, pr_number, pr_url, status, generation,
    max_attempts, attempts, comment_streak, head_sha, baselined, failure_pending_since_ms,
    last_checked_at_ms, last_wake_at_ms, last_wake_summary, last_error, stop_reason,
    created_at_ms, updated_at_ms, wake_on_green";

fn row_to_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<PrWatchRecord> {
    Ok(PrWatchRecord {
        thread_id: row.get(0)?,
        workspace_id: row.get(1)?,
        pr_number: row.get(2)?,
        pr_url: row.get(3)?,
        status: row.get(4)?,
        generation: row.get(5)?,
        max_attempts: row.get(6)?,
        attempts: row.get(7)?,
        comment_streak: row.get(8)?,
        head_sha: row.get(9)?,
        baselined: row.get::<_, i64>(10)? != 0,
        failure_pending_since_ms: row.get(11)?,
        last_checked_at_ms: row.get(12)?,
        last_wake_at_ms: row.get(13)?,
        last_wake_summary: row.get(14)?,
        last_error: row.get(15)?,
        stop_reason: row.get(16)?,
        created_at_ms: row.get(17)?,
        updated_at_ms: row.get(18)?,
        wake_on_green: row.get::<_, i64>(19)? != 0,
    })
}

fn pr_watch(conn: &Connection, thread_id: &str) -> Result<Option<PrWatchRecord>, String> {
    conn.query_row(
        &format!("SELECT {SELECT_COLUMNS} FROM pr_watches WHERE thread_id = ?1"),
        params![thread_id],
        row_to_record,
    )
    .optional()
    .map_err(|e| format!("Failed to read PR watch: {e}"))
}

pub(super) fn move_to_thread(conn: &Connection, merged: &[String], survivor: &str) -> Result<(), String> {
    let mut newest: Option<PrWatchRecord> = None;
    if pr_watch(conn, survivor)?.is_none() {
        for thread in merged {
            if let Some(watch) = pr_watch(conn, thread)?
                .filter(|watch| newest.as_ref().map_or(true, |n| watch.updated_at_ms > n.updated_at_ms))
            {
                newest = Some(watch);
            }
        }
    }
    let move_error = |e: rusqlite::Error| format!("Failed to keep the PR watch: {e}");
    if let Some(watch) = newest {
        conn.execute(
            "UPDATE pr_watches SET thread_id = ?2 WHERE thread_id = ?1",
            params![watch.thread_id, survivor],
        )
        .map_err(move_error)?;
        conn.execute(
            "UPDATE pr_watch_seen SET thread_id = ?2 WHERE thread_id = ?1",
            params![watch.thread_id, survivor],
        )
        .map_err(move_error)?;
    }
    for thread in merged {
        conn.execute("DELETE FROM pr_watch_seen WHERE thread_id = ?1", params![thread])
            .map_err(move_error)?;
        conn.execute("DELETE FROM pr_watches WHERE thread_id = ?1", params![thread])
            .map_err(move_error)?;
    }
    Ok(())
}

fn fresh_generation(existing: Option<&PrWatchRecord>) -> i64 {
    loop {
        let token = uuid::Uuid::new_v4().as_u64_pair().0 as i64;
        if existing.map_or(true, |w| w.generation != token) {
            break token;
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn arm(
    tx: &rusqlite::Transaction<'_>,
    existing: Option<&PrWatchRecord>,
    thread_id: &str,
    workspace_id: &str,
    pr_number: u32,
    pr_url: Option<&str>,
    max_attempts: u32,
    wake_on_green: bool,
    now_ms: i64,
) -> Result<PrWatchRecord, String> {
    let same_pr = existing.is_some_and(|w| w.pr_number == pr_number && w.pr_url.as_deref() == pr_url);
    if !same_pr {
        tx.execute("DELETE FROM pr_watch_seen WHERE thread_id = ?1", params![thread_id])
            .map_err(|e| format!("Failed to reset PR watch history: {e}"))?;
    }
    let generation = fresh_generation(existing);
    let created_at_ms = existing.map_or(now_ms, |w| w.created_at_ms);
    let (head_sha, baselined) = match existing.filter(|_| same_pr) {
        Some(w) => (w.head_sha.clone(), w.baselined),
        None => (None, false),
    };
    tx.execute(
        "INSERT OR REPLACE INTO pr_watches
             (thread_id, workspace_id, pr_number, pr_url, status, generation, max_attempts,
              attempts, comment_streak, head_sha, baselined, failure_pending_since_ms,
              last_checked_at_ms, last_wake_at_ms, last_wake_summary, last_error, stop_reason,
              created_at_ms, updated_at_ms, wake_on_green)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, ?8, ?9, NULL, NULL, NULL, NULL, NULL, NULL, ?10, ?11, ?12)",
        params![
            thread_id,
            workspace_id,
            pr_number,
            pr_url,
            PR_WATCH_ACTIVE,
            generation,
            max_attempts,
            head_sha,
            baselined as i64,
            created_at_ms,
            now_ms,
            wake_on_green as i64
        ],
    )
    .map_err(|e| format!("Failed to save PR watch: {e}"))?;
    pr_watch(tx, thread_id)?.ok_or_else(|| "PR watch vanished while arming".to_string())
}

impl DatabaseStore {
    pub fn arm_pr_watch(
        &self,
        thread_id: &str,
        workspace_id: &str,
        pr_number: u32,
        pr_url: Option<&str>,
        max_attempts: u32,
        now_ms: i64,
    ) -> Result<PrWatchRecord, String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn
            .transaction()
            .map_err(|e| format!("Failed to open PR watch transaction: {e}"))?;
        let existing = pr_watch(&tx, thread_id)?;
        let record = arm(&tx, existing.as_ref(), thread_id, workspace_id, pr_number, pr_url, max_attempts, false, now_ms)?;
        tx.commit()
            .map_err(|e| format!("Failed to commit PR watch: {e}"))?;
        Ok(record)
    }

    pub fn start_pr_watch_for_agent(
        &self,
        thread_id: &str,
        workspace_id: &str,
        pr_number: u32,
        pr_url: &str,
        now_ms: i64,
    ) -> Result<AgentWatchStart, String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn
            .transaction()
            .map_err(|e| format!("Failed to open PR watch transaction: {e}"))?;
        let existing = pr_watch(&tx, thread_id)?;
        let outcome = match existing {
            Some(watch) if watch.status == PR_WATCH_EXHAUSTED => AgentWatchStart::Exhausted(watch),
            Some(watch) if watch.pr_number == pr_number && watch.pr_url.as_deref() == Some(pr_url) => {
                if watch.status == PR_WATCH_ACTIVE {
                    tx.execute(
                        "UPDATE pr_watches SET wake_on_green = 1 WHERE thread_id = ?1",
                        params![thread_id],
                    )
                    .map_err(|e| format!("Failed to update PR watch: {e}"))?;
                    AgentWatchStart::AlreadyWatching(pr_watch(&tx, thread_id)?.ok_or("PR watch vanished")?)
                } else {
                    tx.execute(
                        "UPDATE pr_watches SET status = ?2, generation = ?3, stop_reason = NULL,
                             last_error = NULL, wake_on_green = 1, updated_at_ms = ?4
                         WHERE thread_id = ?1",
                        params![thread_id, PR_WATCH_ACTIVE, fresh_generation(Some(&watch)), now_ms],
                    )
                    .map_err(|e| format!("Failed to resume PR watch: {e}"))?;
                    AgentWatchStart::Started(pr_watch(&tx, thread_id)?.ok_or("PR watch vanished")?)
                }
            }
            Some(watch) if !is_finished(&watch) => AgentWatchStart::OtherPullRequest(watch),
            existing => AgentWatchStart::Started(arm(
                &tx,
                existing.as_ref(),
                thread_id,
                workspace_id,
                pr_number,
                Some(pr_url),
                crate::pr_watch::DEFAULT_MAX_ATTEMPTS,
                true,
                now_ms,
            )?),
        };
        tx.commit()
            .map_err(|e| format!("Failed to commit PR watch: {e}"))?;
        Ok(outcome)
    }

    pub fn end_pr_watch_for_agent(
        &self,
        thread_id: &str,
        reason: &str,
        now_ms: i64,
    ) -> Result<Option<PrWatchRecord>, String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn
            .transaction()
            .map_err(|e| format!("Failed to open PR watch transaction: {e}"))?;
        let Some(watch) = pr_watch(&tx, thread_id)?.filter(|w| w.status == PR_WATCH_ACTIVE) else {
            return Ok(None);
        };
        tx.execute(
            "UPDATE pr_watches SET status = ?2, generation = ?3, stop_reason = ?4,
                 failure_pending_since_ms = NULL, updated_at_ms = ?5
             WHERE thread_id = ?1",
            params![thread_id, PR_WATCH_ENDED, fresh_generation(Some(&watch)), reason, now_ms],
        )
        .map_err(|e| format!("Failed to stop PR watch: {e}"))?;
        let record = pr_watch(&tx, thread_id)?;
        tx.commit()
            .map_err(|e| format!("Failed to commit PR watch: {e}"))?;
        Ok(record)
    }

    pub fn get_pr_watch(&self, thread_id: &str) -> Result<Option<PrWatchRecord>, String> {
        pr_watch(&self.conn.lock().unwrap(), thread_id)
    }

    pub fn active_pr_watches(&self) -> Result<Vec<PrWatchRecord>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {SELECT_COLUMNS} FROM pr_watches WHERE status = ?1 ORDER BY created_at_ms, thread_id"
            ))
            .map_err(|e| format!("Failed to list PR watches: {e}"))?;
        let rows = stmt
            .query_map(params![PR_WATCH_ACTIVE], row_to_record)
            .map_err(|e| format!("Failed to list PR watches: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Failed to read PR watch: {e}"))
    }

    pub fn delete_pr_watch(&self, thread_id: &str) -> Result<bool, String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn
            .transaction()
            .map_err(|e| format!("Failed to open PR watch transaction: {e}"))?;
        tx.execute("DELETE FROM pr_watch_seen WHERE thread_id = ?1", params![thread_id])
            .map_err(|e| format!("Failed to clear PR watch history: {e}"))?;
        let removed = tx
            .execute("DELETE FROM pr_watches WHERE thread_id = ?1", params![thread_id])
            .map_err(|e| format!("Failed to delete PR watch: {e}"))?;
        tx.commit()
            .map_err(|e| format!("Failed to commit PR watch removal: {e}"))?;
        Ok(removed > 0)
    }

    pub fn pr_watch_seen_keys(&self, thread_id: &str) -> Result<HashSet<String>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT event_key FROM pr_watch_seen WHERE thread_id = ?1")
            .map_err(|e| format!("Failed to read PR watch history: {e}"))?;
        let rows = stmt
            .query_map(params![thread_id], |row| row.get::<_, String>(0))
            .map_err(|e| format!("Failed to read PR watch history: {e}"))?;
        rows.collect::<Result<HashSet<_>, _>>()
            .map_err(|e| format!("Failed to read PR watch history: {e}"))
    }

    pub fn save_pr_watch_progress(
        &self,
        record: &PrWatchRecord,
        seen: &[String],
        now_ms: i64,
    ) -> Result<bool, String> {
        self.write_pr_watch(record, seen, &[], now_ms)
    }

    pub fn save_pr_watch_progress_unmarking(
        &self,
        record: &PrWatchRecord,
        untold: &[String],
        now_ms: i64,
    ) -> Result<bool, String> {
        self.write_pr_watch(record, &[], untold, now_ms)
    }

    fn write_pr_watch(
        &self,
        record: &PrWatchRecord,
        seen: &[String],
        untold: &[String],
        now_ms: i64,
    ) -> Result<bool, String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn
            .transaction()
            .map_err(|e| format!("Failed to open PR watch transaction: {e}"))?;
        let updated = tx
            .execute(
                "UPDATE pr_watches SET
                     pr_url = ?3, status = ?4, attempts = ?5, comment_streak = ?6, head_sha = ?7,
                     baselined = ?8, failure_pending_since_ms = ?9, last_checked_at_ms = ?10,
                     last_wake_at_ms = ?11, last_wake_summary = ?12, last_error = ?13,
                     stop_reason = ?14, updated_at_ms = ?15
                 WHERE thread_id = ?1 AND generation = ?2",
                params![
                    record.thread_id,
                    record.generation,
                    record.pr_url,
                    record.status,
                    record.attempts,
                    record.comment_streak,
                    record.head_sha,
                    record.baselined as i64,
                    record.failure_pending_since_ms,
                    record.last_checked_at_ms,
                    record.last_wake_at_ms,
                    record.last_wake_summary,
                    record.last_error,
                    record.stop_reason,
                    now_ms
                ],
            )
            .map_err(|e| format!("Failed to save PR watch progress: {e}"))?;
        if updated == 0 {
            return Ok(false);
        }
        for key in seen {
            tx.execute(
                "INSERT OR IGNORE INTO pr_watch_seen (thread_id, event_key, seen_at_ms)
                 VALUES (?1, ?2, ?3)",
                params![record.thread_id, key, now_ms],
            )
            .map_err(|e| format!("Failed to record PR watch event: {e}"))?;
        }
        for key in untold {
            tx.execute(
                "DELETE FROM pr_watch_seen WHERE thread_id = ?1 AND event_key = ?2",
                params![record.thread_id, key],
            )
            .map_err(|e| format!("Failed to hand back PR watch event: {e}"))?;
        }
        tx.commit()
            .map_err(|e| format!("Failed to commit PR watch progress: {e}"))?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pr_watch_arm_rearm_and_switch_pr() {
        let db = DatabaseStore::new_in_memory();
        let first = db.arm_pr_watch("t1", "ws", 7, Some("u"), 3, 10).unwrap();
        assert_eq!(first.status, PR_WATCH_ACTIVE);

        let mut progress = first.clone();
        progress.attempts = 2;
        progress.status = PR_WATCH_EXHAUSTED.into();
        progress.baselined = true;
        progress.head_sha = Some("abc".into());
        assert!(db
            .save_pr_watch_progress(&progress, &["comment:1".into()], 20)
            .unwrap());

        let rearmed = db.arm_pr_watch("t1", "ws", 7, Some("u"), 5, 30).unwrap();
        assert_ne!(rearmed.generation, first.generation);
        assert_eq!(rearmed.attempts, 0);
        assert_eq!(rearmed.max_attempts, 5);
        assert_eq!(rearmed.status, PR_WATCH_ACTIVE);
        assert!(rearmed.baselined);
        assert_eq!(rearmed.created_at_ms, 10);
        assert!(db.pr_watch_seen_keys("t1").unwrap().contains("comment:1"));
        assert_eq!(db.active_pr_watches().unwrap().len(), 1);

        let switched = db.arm_pr_watch("t1", "ws", 8, None, 3, 40).unwrap();
        assert!(!switched.baselined);
        assert_eq!(switched.head_sha, None);
        assert!(db.pr_watch_seen_keys("t1").unwrap().is_empty());
    }

    #[test]
    fn reopening_from_history_keeps_the_watch_and_what_it_saw() {
        let db = DatabaseStore::new_in_memory();
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at)
                 VALUES ('old', 'sdk-1', 'ws', 'codex', '2025-01-01', '2025-01-01'),
                        ('new', 'sdk-1', 'ws', 'codex', '2025-03-01', '2025-03-01')",
            )
            .unwrap();
        let armed = db.arm_pr_watch("old", "ws", 7, Some("u"), 3, 10).unwrap();
        let mut progress = armed.clone();
        progress.attempts = 2;
        progress.baselined = true;
        assert!(db.save_pr_watch_progress(&progress, &["check:a".into()], 20).unwrap());

        db.collapse_duplicate_agent_chat_sessions("sdk-1").unwrap();

        assert!(db.get_pr_watch("old").unwrap().is_none());
        assert!(db.pr_watch_seen_keys("old").unwrap().is_empty());
        let moved = db.get_pr_watch("new").unwrap().unwrap();
        assert_eq!((moved.pr_number, moved.attempts, moved.baselined), (7, 2, true));
        assert_eq!(moved.generation, armed.generation);
        assert_eq!(db.pr_watch_seen_keys("new").unwrap(), HashSet::from(["check:a".to_string()]));
        assert_eq!(db.active_pr_watches().unwrap().len(), 1);
        assert!(!db.save_pr_watch_progress(&progress, &["check:b".into()], 30).unwrap());
        assert!(db.pr_watch_seen_keys("old").unwrap().is_empty());
    }

    #[test]
    fn pr_watch_stale_generation_writes_nothing() {
        let db = DatabaseStore::new_in_memory();
        let stale = db.arm_pr_watch("t1", "ws", 7, None, 3, 10).unwrap();
        db.arm_pr_watch("t1", "ws", 7, None, 3, 20).unwrap();
        assert!(!db
            .save_pr_watch_progress(&stale, &["check:x".into()], 30)
            .unwrap());
        assert!(db.pr_watch_seen_keys("t1").unwrap().is_empty());

        let current = db.get_pr_watch("t1").unwrap().unwrap();
        assert!(db
            .save_pr_watch_progress(&current, &["check:a".into(), "comment:b".into()], 31)
            .unwrap());
        assert!(db
            .save_pr_watch_progress_unmarking(&current, &["check:a".into()], 32)
            .unwrap());
        assert_eq!(
            db.pr_watch_seen_keys("t1").unwrap(),
            HashSet::from(["comment:b".to_string()])
        );

        assert!(db.delete_pr_watch("t1").unwrap());
        assert!(!db.delete_pr_watch("t1").unwrap());
        assert!(db.get_pr_watch("t1").unwrap().is_none());
        assert!(!db.save_pr_watch_progress(&stale, &[], 40).unwrap());

        let replacement = db.arm_pr_watch("t1", "ws", 8, None, 3, 50).unwrap();
        assert_ne!(replacement.generation, stale.generation);
        assert!(!db.save_pr_watch_progress(&stale, &["check:x".into()], 60).unwrap());
        assert_eq!(db.get_pr_watch("t1").unwrap().unwrap().pr_number, 8);
    }
}
