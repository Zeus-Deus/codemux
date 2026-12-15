use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::skills_sync::api_client::{self, SkillUpload};

pub const EXPORT_FORMAT_VERSION: u32 = 1;

/// Product tag — used so a Vexis export can't accidentally be
/// imported into Codemux (or vice versa) and silently produce
/// gibberish.
pub const EXPORT_PRODUCT: &str = "codemux";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillsExportFile {
    pub version: u32,
    /// ISO-8601 UTC. The exporter's wall clock; informational
    /// only (no security boundary depends on it).
    pub exported_at: String,
    pub user_email: String,
    pub product: String,
    pub skill_count: usize,
    pub skills: Vec<ExportedSkill>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportedSkill {
    pub name: String,
    pub content: String,
    pub provider: String,
    pub scope: String,
    #[serde(default)]
    pub origin_path: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSummary {
    pub path: PathBuf,
    pub skill_count: usize,
    pub bytes_written: u64,
    pub failed_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    pub queued_count: usize,
    pub failed_count: usize,
    pub mismatched_email: bool,
}

pub fn recommended_export_filename() -> String {
    let today = chrono::Utc::now().format("%Y-%m-%d");
    format!("codemux-skills-export-{today}.json")
}

pub async fn export_all_synced_skills(
    token: &str,
    output_path: &Path,
    user_email: &str,
) -> Result<ExportSummary, String> {
    let remote = api_client::list_skills(token).await?;
    let mut skills = Vec::with_capacity(remote.len());
    let mut failed_count = 0usize;

    for wire in remote {
        if wire.name.is_empty() {
            failed_count += 1;
            continue;
        }
        skills.push(wire_to_exported(&wire));
    }

    let exported_at = chrono::Utc::now().to_rfc3339();
    let envelope = SkillsExportFile {
        version: EXPORT_FORMAT_VERSION,
        exported_at,
        user_email: user_email.to_string(),
        product: EXPORT_PRODUCT.to_string(),
        skill_count: skills.len(),
        skills,
    };

    let bytes = atomic_write_json(output_path, &envelope)?;
    Ok(ExportSummary {
        path: output_path.to_path_buf(),
        skill_count: envelope.skill_count,
        bytes_written: bytes,
        failed_count,
    })
}

pub async fn import_exported_skills(
    token: &str,
    file_path: &Path,
    current_user_email: &str,
) -> Result<ImportSummary, String> {
    let bytes = fs::read(file_path)
        .map_err(|e| format!("read export file: {e}"))?;
    let envelope: SkillsExportFile = serde_json::from_slice(&bytes)
        .map_err(|e| format!("parse export file: {e}"))?;

    if envelope.version != EXPORT_FORMAT_VERSION {
        return Err(format!(
            "Export file version {} not supported (expected {EXPORT_FORMAT_VERSION})",
            envelope.version
        ));
    }
    if envelope.product != EXPORT_PRODUCT {
        return Err(format!(
            "Export file is from a different product ({}) — not importable into Codemux",
            envelope.product
        ));
    }

    let mismatched_email = !user_emails_match(&envelope.user_email, current_user_email);
    let mut queued_count = 0usize;
    let mut failed_count = 0usize;

    for skill in envelope.skills {
        if !super::path_detection::is_skill_dir_name(&skill.name) {
            eprintln!("[skills_sync/import] skipping skill with an unusable name {:?}", skill.name);
            failed_count += 1;
            continue;
        }
        match push_one_skill(token, &skill).await {
            Ok(()) => queued_count += 1,
            Err(err) => {
                eprintln!(
                    "[skills_sync/import] push '{}' failed: {err}",
                    skill.name
                );
                failed_count += 1;
            }
        }
    }

    Ok(ImportSummary {
        queued_count,
        failed_count,
        mismatched_email,
    })
}

fn wire_to_exported(wire: &api_client::SkillWire) -> ExportedSkill {
    ExportedSkill {
        name: wire.name.clone(),
        content: wire.content.clone(),
        provider: wire.provider.clone(),
        scope: wire.scope.clone(),
        origin_path: None,
        updated_at: wire.updated_at.clone(),
    }
}

async fn push_one_skill(token: &str, skill: &ExportedSkill) -> Result<(), String> {
    let upload = SkillUpload {
        name: skill.name.clone(),
        content: skill.content.clone(),
        provider: skill.provider.clone(),
        scope: skill.scope.clone(),
    };
    api_client::create_skill(token, &upload).await?;
    Ok(())
}

fn user_emails_match(a: &str, b: &str) -> bool {
    a.trim().to_lowercase() == b.trim().to_lowercase()
}

fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<u64, String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("create export dir: {e}"))?;
        }
    }
    let json = serde_json::to_vec_pretty(value)
        .map_err(|e| format!("serialize export: {e}"))?;
    let bytes = json.len() as u64;

    let tmp = path.with_extension("tmp");
    fs::write(&tmp, &json).map_err(|e| format!("write tmp export: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("rename export: {e}"))?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn sample_export_file(skills: Vec<ExportedSkill>, email: &str) -> SkillsExportFile {
        SkillsExportFile {
            version: EXPORT_FORMAT_VERSION,
            exported_at: chrono::Utc::now().to_rfc3339(),
            user_email: email.to_string(),
            product: EXPORT_PRODUCT.to_string(),
            skill_count: skills.len(),
            skills,
        }
    }

    fn skill_row(name: &str, content: &str) -> ExportedSkill {
        ExportedSkill {
            name: name.into(),
            content: content.into(),
            provider: "codemux".into(),
            scope: "user".into(),
            origin_path: None,
            updated_at: "2026-04-29T20:00:00Z".into(),
        }
    }

    #[test]
    fn recommended_filename_includes_today() {
        let name = recommended_export_filename();
        assert!(name.starts_with("codemux-skills-export-"));
        assert!(name.ends_with(".json"));
        let date = name
            .trim_start_matches("codemux-skills-export-")
            .trim_end_matches(".json");
        assert_eq!(date.len(), 10, "expected YYYY-MM-DD, got '{date}'");
    }

    #[test]
    fn atomic_write_creates_parent_dirs() {
        let dir = TempDir::new().unwrap();
        let dest = dir.path().join("nested/sub/export.json");
        let envelope = sample_export_file(
            vec![skill_row("a", "alpha")],
            "user@example.com",
        );
        let bytes = atomic_write_json(&dest, &envelope).unwrap();
        assert!(dest.exists());
        assert!(bytes > 0);
        assert!(!dest.with_extension("tmp").exists());
    }

    #[test]
    fn atomic_write_overwrites_existing_file() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("export.json");

        let v1 = sample_export_file(
            vec![skill_row("a", "first")],
            "user@example.com",
        );
        atomic_write_json(&p, &v1).unwrap();
        let v2 = sample_export_file(
            vec![skill_row("a", "second")],
            "user@example.com",
        );
        atomic_write_json(&p, &v2).unwrap();

        let recovered: SkillsExportFile =
            serde_json::from_slice(&fs::read(&p).unwrap()).unwrap();
        assert_eq!(recovered.skills[0].content, "second");
    }

    fn plain_wire(name: &str, content: &str, remote_id: &str) -> api_client::SkillWire {
        api_client::SkillWire {
            remote_id: remote_id.into(),
            name: name.into(),
            content: content.into(),
            provider: "codemux".into(),
            scope: "user".into(),
            updated_at: "2026-04-29T20:00:00Z".into(),
        }
    }

    #[test]
    fn wire_to_exported_copies_plaintext_fields() {
        let wire = plain_wire("demo", "# Demo\nbody", "1");
        let skill = wire_to_exported(&wire);
        assert_eq!(skill.name, "demo");
        assert_eq!(skill.content, "# Demo\nbody");
        assert_eq!(skill.provider, "codemux");
        assert_eq!(skill.scope, "user");
        assert_eq!(skill.updated_at, "2026-04-29T20:00:00Z");
    }

    #[test]
    fn export_file_serializes_with_expected_top_level_fields() {
        let envelope = sample_export_file(
            vec![skill_row("foo", "bar")],
            "user@example.com",
        );
        let json = serde_json::to_value(&envelope).unwrap();
        let obj = json.as_object().unwrap();
        assert_eq!(obj.get("version").unwrap().as_u64().unwrap(), 1);
        assert_eq!(obj.get("product").unwrap().as_str().unwrap(), "codemux");
        assert_eq!(obj.get("user_email").unwrap().as_str().unwrap(), "user@example.com");
        assert_eq!(obj.get("skill_count").unwrap().as_u64().unwrap(), 1);
        assert!(obj.contains_key("exported_at"));
        assert!(obj.contains_key("skills"));
    }

    #[tokio::test]
    async fn import_rejects_unknown_version() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("bad.json");
        let envelope = serde_json::json!({
            "version": 999,
            "exported_at": "2026-04-29T00:00:00Z",
            "user_email": "user@example.com",
            "product": EXPORT_PRODUCT,
            "skill_count": 0,
            "skills": [],
        });
        fs::write(&p, envelope.to_string()).unwrap();

        let res = import_exported_skills("ignored-token", &p, "user@example.com").await;
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("version"));
    }

    #[tokio::test]
    async fn import_rejects_wrong_product() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("vexis.json");
        let envelope = serde_json::json!({
            "version": EXPORT_FORMAT_VERSION,
            "exported_at": "2026-04-29T00:00:00Z",
            "user_email": "user@example.com",
            "product": "vexis",
            "skill_count": 0,
            "skills": [],
        });
        fs::write(&p, envelope.to_string()).unwrap();

        let res = import_exported_skills("ignored-token", &p, "user@example.com").await;
        assert!(res.is_err());
        let msg = res.unwrap_err();
        assert!(msg.contains("different product") || msg.contains("vexis"));
    }

    #[tokio::test]
    async fn import_rejects_malformed_json() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("garbage.json");
        fs::write(&p, b"not valid json {").unwrap();

        let res = import_exported_skills("ignored-token", &p, "user@example.com").await;
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("parse"));
    }

    #[tokio::test]
    async fn import_rejects_missing_file() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("does-not-exist.json");

        let res = import_exported_skills("ignored-token", &p, "user@example.com").await;
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("read"));
    }

    #[test]
    fn user_emails_match_is_case_and_whitespace_insensitive() {
        assert!(user_emails_match("user@example.com", "user@example.com"));
        assert!(user_emails_match("USER@example.com", "user@example.com"));
        assert!(user_emails_match("  user@example.com ", "user@example.com"));
        assert!(!user_emails_match("user@example.com", "other@example.com"));
    }

    #[test]
    fn export_summary_serializes_camelcase() {
        let summary = ExportSummary {
            path: PathBuf::from("/tmp/x.json"),
            skill_count: 3,
            bytes_written: 512,
            failed_count: 0,
        };
        let json = serde_json::to_value(&summary).unwrap();
        assert!(json.get("skillCount").is_some());
        assert!(json.get("bytesWritten").is_some());
        assert!(json.get("failedCount").is_some());
    }

    #[test]
    fn import_summary_serializes_camelcase() {
        let summary = ImportSummary {
            queued_count: 5,
            failed_count: 1,
            mismatched_email: true,
        };
        let json = serde_json::to_value(&summary).unwrap();
        assert!(json.get("queuedCount").is_some());
        assert!(json.get("failedCount").is_some());
        assert!(json.get("mismatchedEmail").is_some());
    }

    #[test]
    fn write_and_read_roundtrip_preserves_skills() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("roundtrip.json");

        let original = sample_export_file(
            vec![
                skill_row("a", "alpha body"),
                skill_row("b", "beta body"),
                skill_row("c", "gamma body with newlines\nand things"),
            ],
            "user@example.com",
        );
        atomic_write_json(&p, &original).unwrap();

        let raw = fs::read(&p).unwrap();
        let recovered: SkillsExportFile = serde_json::from_slice(&raw).unwrap();
        assert_eq!(recovered.version, EXPORT_FORMAT_VERSION);
        assert_eq!(recovered.product, EXPORT_PRODUCT);
        assert_eq!(recovered.user_email, "user@example.com");
        assert_eq!(recovered.skill_count, 3);
        assert_eq!(recovered.skills.len(), 3);
        assert_eq!(recovered.skills[2].content, "gamma body with newlines\nand things");
    }

    #[test]
    fn empty_export_is_valid_json_not_error() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("empty.json");
        let envelope = sample_export_file(vec![], "user@example.com");
        atomic_write_json(&p, &envelope).unwrap();

        let recovered: SkillsExportFile =
            serde_json::from_slice(&fs::read(&p).unwrap()).unwrap();
        assert_eq!(recovered.skill_count, 0);
        assert!(recovered.skills.is_empty());
    }
}
