//! Saved side-chat transcripts. Provider sessions remain disposable.

use super::*;
use crate::agent_provider::side_chat::{SideChatStarted, SideChatUpdate};

pub(super) fn create_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS agent_side_chats (
            side_id TEXT PRIMARY KEY,
            parent_thread_id TEXT NOT NULL REFERENCES agent_chat_sessions(thread_id) ON DELETE CASCADE,
            provider TEXT NOT NULL,
            model TEXT,
            effort TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_agent_side_chats_parent
            ON agent_side_chats(parent_thread_id);
        CREATE TABLE IF NOT EXISTS agent_side_chat_turns (
            id INTEGER PRIMARY KEY,
            side_id TEXT NOT NULL REFERENCES agent_side_chats(side_id) ON DELETE CASCADE,
            question TEXT NOT NULL,
            answer TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'streaming',
            error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_agent_side_chat_turns_side
            ON agent_side_chat_turns(side_id, id);",
    ).map_err(|error| error.to_string())
}

pub(super) fn move_to_thread(
    conn: &Connection,
    merged: &[String],
    survivor: &str,
) -> Result<(), String> {
    for old in merged {
        conn.execute(
            "UPDATE agent_side_chats SET parent_thread_id = ?2 WHERE parent_thread_id = ?1",
            params![old, survivor],
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct SavedSideChat {
    side_id: String,
    provider: String,
    model: Option<String>,
    effort: Option<String>,
    turns: Vec<SavedSideTurn>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedSideTurn {
    question: String,
    answer: String,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl DatabaseStore {
    pub(crate) fn create_side_chat(
        &self,
        id: &str,
        parent: &str,
        provider: &str,
        model: Option<&str>,
        effort: Option<&str>,
        question: &str,
    ) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT INTO agent_side_chats (side_id, parent_thread_id, provider, model, effort)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, parent, provider, model, effort],
        )
        .map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT INTO agent_side_chat_turns (side_id, question) VALUES (?1, ?2)",
            params![id, question],
        )
        .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())
    }

    pub(crate) fn add_side_chat_turn(&self, id: &str, question: &str) -> Result<(), String> {
        let inserted = self.conn.lock().unwrap().execute(
            "INSERT INTO agent_side_chat_turns (side_id, question)
             SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM agent_side_chats WHERE side_id = ?1)
               AND NOT EXISTS (SELECT 1 FROM agent_side_chat_turns WHERE side_id = ?1 AND status = 'streaming')",
            params![id, question],
        ).map_err(|error| error.to_string())?;
        if inserted == 0 {
            return Err("Wait for the current side question to finish.".into());
        }
        Ok(())
    }

    pub(crate) fn set_side_chat_model(
        &self,
        id: &str,
        started: &SideChatStarted,
    ) -> Result<(), String> {
        self.conn.lock().unwrap().execute(
            "UPDATE agent_side_chats SET model = COALESCE(?2, model), effort = COALESCE(?3, effort)
             WHERE side_id = ?1",
            params![id, started.model, started.effort],
        ).map(|_| ()).map_err(|error| error.to_string())
    }

    pub(crate) fn update_side_chat(&self, id: &str, update: &SideChatUpdate) -> Result<(), String> {
        let (delta, final_answer, status, error) = match update {
            SideChatUpdate::Delta { text } => (text.as_str(), None, "streaming", None),
            SideChatUpdate::TurnCompleted { text } => ("", text.as_deref(), "done", None),
            SideChatUpdate::Failed { message } => ("", None, "error", Some(message.as_str())),
            SideChatUpdate::Closed => (
                "",
                None,
                "error",
                Some("The side chat ended before it answered."),
            ),
        };
        self.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE agent_side_chat_turns
             SET answer = CASE WHEN answer = '' THEN COALESCE(?3, ?2) ELSE answer || ?2 END,
                 status = ?4, error = ?5
             WHERE side_id = ?1 AND status = 'streaming'",
                params![id, delta, final_answer, status, error],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    pub fn list_side_chats(&self, parent: &str) -> Result<Vec<SavedSideChat>, String> {
        let conn = self.conn.lock().unwrap();
        let mut chats = conn
            .prepare(
                "SELECT side_id, provider, model, effort FROM agent_side_chats
             WHERE parent_thread_id = ?1 ORDER BY rowid DESC",
            )
            .map_err(|error| error.to_string())?;
        let mut turns = conn
            .prepare(
                "SELECT question, answer, status, error FROM agent_side_chat_turns
             WHERE side_id = ?1 ORDER BY id",
            )
            .map_err(|error| error.to_string())?;
        let chats = chats
            .query_map([parent], |row| {
                Ok(SavedSideChat {
                    side_id: row.get(0)?,
                    provider: row.get(1)?,
                    model: row.get(2)?,
                    effort: row.get(3)?,
                    turns: Vec::new(),
                })
            })
            .map_err(|error| error.to_string())?;
        chats
            .map(|chat| {
                let mut chat = chat.map_err(|error| error.to_string())?;
                chat.turns = turns
                    .query_map([&chat.side_id], |row| {
                        let status: String = row.get(2)?;
                        let error: Option<String> = row.get(3)?;
                        // A saved transcript can outlive an interrupted process.
                        let (status, error) = if status == "streaming" {
                            (
                                "error".into(),
                                Some("The side chat ended before it answered.".into()),
                            )
                        } else {
                            (status, error)
                        };
                        Ok(SavedSideTurn {
                            question: row.get(0)?,
                            answer: row.get(1)?,
                            status,
                            error,
                        })
                    })
                    .map_err(|error| error.to_string())?
                    .collect::<Result<_, _>>()
                    .map_err(|error| error.to_string())?;
                Ok(chat)
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_side_chats_survive_restart_with_parent_scope_and_turn_status() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("chats.sqlite");
        let db = DatabaseStore::test_file(&path);
        db.upsert_agent_chat_session("parent", "ws", Some("/repo"), "cursor")
            .unwrap();
        db.upsert_agent_chat_session("other", "ws", Some("/repo"), "cursor")
            .unwrap();
        db.create_side_chat("side", "parent", "cursor", Some("test-model"), None, "Why?")
            .unwrap();
        assert!(db.add_side_chat_turn("side", "Too soon").is_err());
        db.update_side_chat(
            "side",
            &SideChatUpdate::Delta {
                text: "One ".into(),
            },
        )
        .unwrap();
        db.update_side_chat(
            "side",
            &SideChatUpdate::Delta {
                text: "answer.".into(),
            },
        )
        .unwrap();
        db.update_side_chat(
            "side",
            &SideChatUpdate::TurnCompleted {
                text: Some("One answer.".into()),
            },
        )
        .unwrap();
        db.add_side_chat_turn("side", "And then?").unwrap();
        db.update_side_chat(
            "side",
            &SideChatUpdate::Delta {
                text: "Partial".into(),
            },
        )
        .unwrap();
        drop(db);

        let db = DatabaseStore::test_file(&path);
        let chats = db.list_side_chats("parent").unwrap();
        assert_eq!(chats.len(), 1);
        assert_eq!(chats[0].model.as_deref(), Some("test-model"));
        assert_eq!(chats[0].turns[0].question, "Why?");
        assert_eq!(chats[0].turns[0].answer, "One answer.");
        assert_eq!(chats[0].turns[0].status, "done");
        assert_eq!(chats[0].turns[1].answer, "Partial");
        assert_eq!(chats[0].turns[1].status, "error");
        assert!(db.list_side_chats("other").unwrap().is_empty());

        move_to_thread(&db.conn.lock().unwrap(), &["parent".into()], "other").unwrap();
        db.delete_agent_chat_session("parent").unwrap();
        assert_eq!(db.list_side_chats("other").unwrap()[0].side_id, "side");
        db.delete_agent_chat_session("other").unwrap();
        assert!(db.list_side_chats("other").unwrap().is_empty());
    }
}
