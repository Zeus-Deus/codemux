use super::*;

pub(super) fn create_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS agent_chat_context_handoffs (
            thread_id TEXT NOT NULL REFERENCES agent_chat_sessions(thread_id) ON DELETE CASCADE,
            failed_turn TEXT NOT NULL,
            provider TEXT NOT NULL,
            generation INTEGER NOT NULL,
            retry_nonce TEXT NOT NULL UNIQUE,
            epoch TEXT NOT NULL,
            phase TEXT NOT NULL DEFAULT 'pending',
            PRIMARY KEY (thread_id, failed_turn)
        );",
    )
    .map_err(|error| error.to_string())
}

#[derive(Debug)]
pub(crate) struct Handoff {
    pub thread_id: String,
    pub failed_turn: String,
    pub provider: String,
    pub generation: u64,
    pub retry_nonce: String,
    pub phase: String,
}

fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Handoff> {
    Ok(Handoff {
        thread_id: row.get(0)?,
        failed_turn: row.get(1)?,
        provider: row.get(2)?,
        generation: row.get(3)?,
        retry_nonce: row.get(4)?,
        phase: row.get(5)?,
    })
}

const COLUMNS: &str = "thread_id, failed_turn, provider, generation, retry_nonce, phase";

impl DatabaseStore {
    pub(crate) fn needs_fresh_context_session(&self, thread: &str) -> bool {
        self.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM agent_chat_provider_switch_seeds s
             JOIN agent_chat_messages m ON m.thread_id=s.thread_id AND m.id>s.anchor_id
             WHERE s.thread_id=?1 AND json_extract(m.payload,'$.type')='context_handoff')",
                [thread],
                |row| row.get(0),
            )
            .unwrap_or(false)
    }

    /// Record the failure before publishing it. The retry's independent message
    /// identity links it to the existing journal at the native write boundary.
    pub(crate) fn record_context_handoff(
        &self,
        thread: &str,
        turn: &str,
        epoch: &str,
    ) -> Result<bool, String> {
        self.conn.lock().unwrap().execute(
            "INSERT OR IGNORE INTO agent_chat_context_handoffs
                (thread_id, failed_turn, provider, generation, retry_nonce, epoch)
             SELECT thread_id, ?2, provider,
                COALESCE((SELECT generation FROM agent_thread_delivery_state WHERE thread_id=?1),0), ?3, ?4
             FROM agent_chat_sessions
             WHERE thread_id=?1 AND provider IN ('claude','codex','opencode','cursor','grok','antigravity','acp')
               AND NOT EXISTS (
                   SELECT 1 FROM agent_message_deliveries d
                   JOIN agent_chat_context_handoffs h ON h.retry_nonce=d.message_id
                   WHERE d.thread_id=?1 AND d.turn_id=?2
               )",
            params![thread, turn, uuid::Uuid::new_v4().to_string(), epoch],
        ).map(|changed| changed == 1).map_err(|error| error.to_string())
    }

    pub(crate) fn context_handoff(
        &self,
        thread: &str,
        turn: &str,
    ) -> Result<Option<Handoff>, String> {
        self.conn.lock().unwrap().query_row(
            &format!("SELECT {COLUMNS} FROM agent_chat_context_handoffs WHERE thread_id=?1 AND failed_turn=?2"),
            params![thread, turn], read,
        ).optional().map_err(|error| error.to_string())
    }

    pub(crate) fn pending_context_handoffs(&self, epoch: &str) -> Result<Vec<Handoff>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM agent_chat_context_handoffs WHERE phase IN ('pending','prepared') AND epoch<>?1"
        )).map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([epoch], read)
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<_, _>>()
            .map_err(|error| error.to_string())
    }

    pub(crate) fn finish_context_handoff(&self, handoff: &Handoff) -> Result<(), String> {
        self.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE agent_chat_context_handoffs SET phase='finished' WHERE retry_nonce=?1",
                [&handoff.retry_nonce],
            )
            .map(drop)
            .map_err(|error| error.to_string())
    }

    pub(crate) fn context_retry_prompt(
        &self,
        thread: &str,
        turn: &str,
    ) -> Result<Option<(i64, String, String)>, String> {
        self.conn.lock().unwrap().query_row(
            "SELECT u.id, u.message_id, u.payload
             FROM agent_chat_messages u JOIN agent_chat_messages c ON c.thread_id=u.thread_id
             WHERE u.thread_id=?1 AND u.message_id IS NOT NULL AND u.created_by='user'
               AND json_extract(c.payload,'$.type')='native_user_control'
               AND json_extract(c.payload,'$.turn_id')=?2 AND json_extract(c.payload,'$.steered')=0
               AND json_extract(c.payload,'$.user_message_id')=u.id
               AND NOT EXISTS (SELECT 1 FROM agent_chat_messages n WHERE n.thread_id=?1
                    AND n.id>u.id AND json_extract(n.payload,'$.type')='user_message')
               AND NOT EXISTS (SELECT 1 FROM agent_chat_messages g WHERE g.thread_id=?1
                    AND json_extract(g.payload,'$.type')='native_user_control'
                    AND json_extract(g.payload,'$.turn_id')=?2 AND json_extract(g.payload,'$.steered')=1)
             LIMIT 1",
            params![thread, turn], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).optional().map_err(|error| error.to_string())
    }

    /// The native receipt can be committed before the visible envelope.
    /// Recover that exact prompt if a crash interrupted its transcript write.
    pub(crate) fn unwritten_context_prompt(
        &self,
        thread: &str,
        turn: &str,
    ) -> Result<Option<String>, String> {
        self.conn.lock().unwrap().query_row(
            "SELECT d.message_id FROM agent_message_deliveries d
             JOIN agent_chat_messages r ON r.thread_id=d.thread_id
               AND json_extract(r.payload,'$.type')='native_prompt_accepted'
               AND json_extract(r.payload,'$.delivery_id')=d.id
               AND json_extract(r.payload,'$.turn_id')=?2
             WHERE d.thread_id=?1 AND d.turn_id=?2 AND json_extract(d.payload,'$.origin')='user'
               AND NOT EXISTS (SELECT 1 FROM agent_chat_messages u WHERE u.thread_id=?1
                    AND (u.message_id=d.message_id OR (u.id>r.id AND json_extract(u.payload,'$.type')='user_message')))
               AND NOT EXISTS (SELECT 1 FROM agent_chat_context_handoffs h WHERE h.retry_nonce=d.message_id)
             ORDER BY r.id DESC LIMIT 1",
            params![thread, turn], |row| row.get(0),
        ).optional().map_err(|error| error.to_string())
    }

    pub(crate) fn context_handoff_history(
        &self,
        thread: &str,
        before: i64,
    ) -> Result<Vec<AgentChatVisibleMessage>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT role, content FROM agent_chat_search WHERE thread_id=?1 AND rowid<?2 ORDER BY rowid"
        ).map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(params![thread, before], |row| {
                Ok(AgentChatVisibleMessage {
                    role: row.get(0)?,
                    content: row.get(1)?,
                })
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<_, _>>()
            .map_err(|error| error.to_string())
    }

    /// The new native session identity, seed and divider must survive together.
    pub(crate) fn prepare_context_handoff(
        &self,
        thread: &str,
        provider: &str,
        seed: &str,
        divider: &str,
        retry_nonce: Option<&str>,
    ) -> Result<i64, String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let changed = tx
            .execute(
                "UPDATE agent_chat_sessions SET sdk_session_id=NULL, codex_tool_catalog_key=NULL
             WHERE thread_id=?1 AND provider=?2",
                params![thread, provider],
            )
            .map_err(|error| error.to_string())?;
        if changed != 1 {
            return Err("The conversation changed before it could continue.".into());
        }
        let anchor = tx
            .query_row(
                "SELECT COALESCE(MAX(id),0) FROM agent_chat_messages WHERE thread_id=?1",
                [thread],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|error| error.to_string())?;
        super::provider_switch::put_seed(&tx, thread, provider, seed, anchor)?;
        tx.execute(
            "DELETE FROM agent_chat_restart_resumes WHERE thread_id=?1",
            [thread],
        )
        .map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT INTO agent_chat_messages (thread_id,payload) VALUES (?1,?2)",
            params![thread, divider],
        )
        .map_err(|error| error.to_string())?;
        let row_id = tx.last_insert_rowid();
        if let Some(nonce) = retry_nonce {
            tx.execute(
                "UPDATE agent_chat_context_handoffs SET phase='prepared' WHERE retry_nonce=?1 AND phase='pending'",
                [nonce],
            ).map_err(|error| error.to_string())?;
        } else {
            // An explicit recovery can win the lifecycle lock ahead of the
            // automatic task. The next send belongs to the user in that case.
            tx.execute(
                "UPDATE agent_chat_context_handoffs SET phase='finished'
                 WHERE thread_id=?1 AND failed_turn=json_extract(?2,'$.failed_turn') AND phase='pending'",
                params![thread, divider],
            ).map_err(|error| error.to_string())?;
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(row_id)
    }

    /// Startup may claim a recovered delivery only while the journal proves
    /// it never crossed the provider write boundary.
    pub(crate) fn claim_recovered_context_retry(
        &self,
        retry: &str,
        epoch: &str,
    ) -> Result<bool, String> {
        self.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE agent_message_deliveries SET state='preparing', dispatch_owned=1,
                    attempt_count=attempt_count+1, epoch=?2, hold_reason=NULL, error=NULL
             WHERE message_id=?1 AND attempted=0
               AND generation=COALESCE((SELECT generation FROM agent_thread_delivery_state
                                      WHERE thread_id=agent_message_deliveries.thread_id),0)
               AND (state='pending' OR (state='held' AND hold_reason='recovery'))",
                params![retry, epoch],
            )
            .map(|changed| changed == 1)
            .map_err(|error| error.to_string())
    }

    pub(crate) fn context_retry_is_turn(&self, thread: &str, turn: &str) -> Result<bool, String> {
        self.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_chat_context_handoffs h
             JOIN agent_message_deliveries d ON d.message_id=h.retry_nonce AND d.thread_id=h.thread_id
             WHERE h.thread_id=?1 AND d.turn_id=?2)",
            params![thread, turn], |row| row.get(0),
        ).map_err(|error| error.to_string())
    }

    pub(crate) fn context_retry_answered(&self, thread: &str, nonce: &str, anchor: i64) -> bool {
        self.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_chat_context_handoffs h
             JOIN agent_message_deliveries d ON d.message_id=h.retry_nonce AND d.thread_id=h.thread_id
             JOIN agent_chat_messages m ON m.thread_id=d.thread_id AND m.id>?3
                AND json_extract(m.payload,'$.type')='turn_completed'
                AND json_extract(m.payload,'$.turn_id')=d.turn_id
                AND json_extract(m.payload,'$.status.kind')='success'
             WHERE h.thread_id=?1 AND h.retry_nonce=?2)",
            params![thread, nonce, anchor], |row| row.get(0),
        ).unwrap_or(false)
    }

    pub(crate) fn latest_context_failure(&self, thread: &str, turn: &str) -> Result<bool, String> {
        self.conn.lock().unwrap().query_row(
            "SELECT COALESCE((SELECT json_extract(payload,'$.type')='turn_completed'
                            AND json_extract(payload,'$.turn_id')=?2
                            AND json_extract(payload,'$.status.subtype') IN ('context_exhausted','context_handoff_failed')
                       FROM agent_chat_messages WHERE thread_id=?1
                         AND json_extract(payload,'$.type') IN ('turn_completed','context_handoff','user_message')
                       ORDER BY id DESC LIMIT 1),0)",
            params![thread, turn], |row| row.get(0),
        ).map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn store() -> DatabaseStore {
        let db = DatabaseStore::new_in_memory();
        db.upsert_agent_chat_session("chat", "workspace", None, "codex")
            .unwrap();
        db
    }

    fn admit_retry(db: &DatabaseStore, retry: &str) {
        db.admit_message_delivery(
            "retry-delivery",
            "chat",
            retry,
            &json!({"origin":"user","provider":"codex"}),
            "old-epoch",
            0,
            None,
            true,
        )
        .unwrap();
    }

    #[test]
    fn context_handoff_retry_cannot_start_another_handoff() {
        let db = store();
        assert!(db
            .record_context_handoff("chat", "overflow", "old-epoch")
            .unwrap());
        assert!(!db
            .record_context_handoff("chat", "overflow", "old-epoch")
            .unwrap());
        let handoff = db.context_handoff("chat", "overflow").unwrap().unwrap();
        admit_retry(&db, &handoff.retry_nonce);
        db.message_delivery_submitting("retry-delivery").unwrap();
        db.accept_message_delivery_prompt("retry-delivery", "retry-turn")
            .unwrap();
        assert!(db.context_retry_is_turn("chat", "retry-turn").unwrap());
        assert!(!db
            .record_context_handoff("chat", "retry-turn", "old-epoch")
            .unwrap());
        assert!(db
            .record_context_handoff("chat", "different-turn", "old-epoch")
            .unwrap());
    }

    #[test]
    fn context_handoff_recovers_an_accepted_prompt_without_an_envelope() {
        let db = store();
        admit_retry(&db, "initial-message");
        db.message_delivery_submitting("retry-delivery").unwrap();
        db.accept_message_delivery_prompt("retry-delivery", "overflow")
            .unwrap();
        assert_eq!(
            db.unwritten_context_prompt("chat", "overflow")
                .unwrap()
                .as_deref(),
            Some("initial-message"),
        );
        let envelope =
            r#"{"type":"user_message","text":"Keep going","message_id":"initial-message"}"#;
        db.control_append_user_message("chat", envelope, "overflow", false)
            .unwrap();
        assert_eq!(
            db.unwritten_context_prompt("chat", "overflow").unwrap(),
            None
        );
    }

    #[test]
    fn context_handoff_recovers_the_seed_and_original_prompt_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("chat.sqlite");
        let (prompt_row, nonce, divider_row) = {
            let db = DatabaseStore::test_file(&path);
            db.upsert_agent_chat_session("chat", "workspace", None, "codex")
                .unwrap();
            db.set_agent_chat_native_cursor("chat", "old-native", Some("catalog"))
                .unwrap();
            let prompt = r#"{"type":"user_message","text":"Keep going","message_id":"message","client_nonce":"original"}"#;
            let prompt_row = db
                .control_append_user_message("chat", prompt, "overflow", false)
                .unwrap()
                .unwrap();
            db.mark_restart_turn_running("chat", "overflow", "old-epoch", 0, 1)
                .unwrap();
            assert!(db
                .record_context_handoff("chat", "overflow", "old-epoch")
                .unwrap());
            let nonce = db
                .context_handoff("chat", "overflow")
                .unwrap()
                .unwrap()
                .retry_nonce;
            let divider =
                r#"{"type":"context_handoff","thread_id":"chat","failed_turn":"overflow"}"#;
            let divider_row = db
                .prepare_context_handoff("chat", "codex", "recent history", divider, Some(&nonce))
                .unwrap();
            admit_retry(&db, &nonce);
            (prompt_row, nonce, divider_row)
        };

        let db = DatabaseStore::test_file(&path);
        let pending = db.pending_context_handoffs("new-epoch").unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].phase, "prepared");
        assert_eq!(pending[0].retry_nonce, nonce);
        assert!(db.get_restart_turn("chat").is_none());
        assert!(db
            .get_agent_chat_session("chat")
            .unwrap()
            .sdk_session_id
            .is_none());
        assert!(db.needs_fresh_context_session("chat"));
        assert_eq!(
            db.provider_switch_seed("chat", "codex").unwrap().content,
            "recent history"
        );
        assert_eq!(db.max_agent_chat_message_id("chat"), Some(divider_row));
        let (id, _, envelope) = db
            .context_retry_prompt("chat", "overflow")
            .unwrap()
            .unwrap();
        assert_eq!(id, prompt_row);
        db.recover_message_deliveries("new-epoch").unwrap();
        assert!(db
            .claim_recovered_context_retry(&nonce, "new-epoch")
            .unwrap());
        assert!(!db
            .claim_recovered_context_retry(&nonce, "new-epoch")
            .unwrap());
        db.message_delivery_submitting("retry-delivery").unwrap();
        assert_eq!(
            db.control_append_user_message("chat", &envelope, "retry-turn", false)
                .unwrap(),
            Some(prompt_row)
        );
        assert_eq!(
            db.list_agent_chat_visible_messages("chat").unwrap().len(),
            1
        );
        drop(db);

        let db = DatabaseStore::test_file(&path);
        db.recover_message_deliveries("third-epoch").unwrap();
        assert!(
            !db.claim_recovered_context_retry(&nonce, "new-epoch")
                .unwrap(),
            "the native writer might have sent the prompt"
        );
    }
}
