//! Tauri commands for the private secret store (`crate::secrets`).

use crate::database::automation_triggers::SecretMeta;
use crate::database::DatabaseStore;
use tauri::State;

#[tauri::command]
pub fn secrets_store(
    db: State<'_, DatabaseStore>,
    label: String,
    value: String,
) -> Result<SecretMeta, String> {
    crate::secrets::store(db.inner(), &label, &value)
}

#[tauri::command]
pub fn secrets_delete(db: State<'_, DatabaseStore>, id: String) -> Result<(), String> {
    db.delete_secret(&id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tauri::Manager;

    #[test]
    fn secrets_store_returns_only_public_metadata() {
        let app = tauri::test::mock_app();
        app.manage(crate::database::init_test_database());
        let meta = secrets_store(app.state(), "Webhook".into(), "private-key".into()).unwrap();
        assert_eq!(
            serde_json::to_value(&meta).unwrap(),
            json!({"id": meta.id, "label": "Webhook", "created_at": meta.created_at})
        );
    }
}
