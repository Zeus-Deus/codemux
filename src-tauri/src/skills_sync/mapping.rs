use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const MAPPING_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MappingEntry {
    pub local_path: PathBuf,
    pub remote_id: String,
    pub name: String,
    pub provider: String,
    pub scope: String,
    pub last_synced_at_millis: u128,
    pub server_updated_at_millis: u128,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillMapping {
    pub version: u32,
    #[serde(default)]
    pub skills: Vec<MappingEntry>,
    /// One-time flag for the E2E→server-side migration. Mappings
    /// written before skills moved to plaintext server-side storage
    /// deserialize this to `false` (serde default), which tells the
    /// engine to force a single re-push of every mapped skill so the
    /// server rows are rewritten from ciphertext to plaintext **in
    /// place** (PUT to the existing `remote_id` — no duplicate rows,
    /// no data loss). The engine sets it `true` after the migrating
    /// cycle. Fresh installs start `true` via `Default`.
    #[serde(default)]
    pub plaintext_migrated: bool,
}

impl Default for SkillMapping {
    fn default() -> Self {
        Self {
            version: MAPPING_SCHEMA_VERSION,
            skills: Vec::new(),
            plaintext_migrated: true,
        }
    }
}

impl SkillMapping {
    pub fn find_by_path(&self, path: &Path) -> Option<&MappingEntry> {
        self.skills.iter().find(|e| e.local_path == path)
    }

    pub fn find_by_remote_id(&self, remote_id: &str) -> Option<&MappingEntry> {
        self.skills.iter().find(|e| e.remote_id == remote_id)
    }

    pub fn upsert(&mut self, entry: MappingEntry) {
        if let Some(existing) = self
            .skills
            .iter_mut()
            .find(|e| e.remote_id == entry.remote_id)
        {
            *existing = entry;
        } else {
            self.skills.push(entry);
        }
    }

    pub fn remove_by_remote_id(&mut self, remote_id: &str) {
        self.skills.retain(|e| e.remote_id != remote_id);
    }
}

pub fn account_mapping_path(home: &Path, account_id: &str) -> PathBuf {
    let account: String = account_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .collect();
    home.join(format!(".codemux/sync/skills-mapping-{account}.json"))
}

pub fn load_mapping(path: &Path) -> SkillMapping {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return SkillMapping::default();
        }
        Err(err) => {
            eprintln!(
                "[skills_sync] mapping read failed at {}: {err} — starting fresh",
                path.display()
            );
            return SkillMapping::default();
        }
    };

    match serde_json::from_slice::<SkillMapping>(&bytes) {
        Ok(m) if m.version == MAPPING_SCHEMA_VERSION => m,
        Ok(other) => {
            eprintln!(
                "[skills_sync] mapping file at {} has unknown version {} — starting fresh",
                path.display(),
                other.version
            );
            preserve_corrupted(path);
            SkillMapping::default()
        }
        Err(err) => {
            eprintln!(
                "[skills_sync] mapping file at {} is corrupted ({err}) — starting fresh",
                path.display()
            );
            preserve_corrupted(path);
            SkillMapping::default()
        }
    }
}

pub fn save_mapping(path: &Path, mapping: &SkillMapping) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create mapping dir: {e}"))?;
    }

    let json = serde_json::to_vec_pretty(mapping)
        .map_err(|e| format!("serialize mapping: {e}"))?;

    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    fs::write(&tmp, &json).map_err(|e| format!("write tmp mapping: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("rename mapping: {e}"))?;
    Ok(())
}

fn preserve_corrupted(path: &Path) {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let preserved = path.with_extension(format!("corrupted-{stamp}"));
    if let Err(err) = fs::rename(path, &preserved) {
        eprintln!(
            "[skills_sync] could not rename corrupted mapping aside ({err}); leaving in place"
        );
    } else {
        eprintln!(
            "[skills_sync] preserved corrupted mapping at {}",
            preserved.display()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn entry(remote_id: &str, name: &str, local_path: &Path) -> MappingEntry {
        MappingEntry {
            local_path: local_path.to_path_buf(),
            remote_id: remote_id.into(),
            name: name.into(),
            provider: "codemux".into(),
            scope: "user".into(),
            last_synced_at_millis: 1_000_000,
            server_updated_at_millis: 999_999,
        }
    }

    #[test]
    fn lookup_upsert_and_remove_key_on_remote_id() {
        let mut m = SkillMapping::default();
        assert_eq!(m.version, MAPPING_SCHEMA_VERSION);
        let original = PathBuf::from("/home/u/.codemux/skills/foo/SKILL.md");
        let renamed = PathBuf::from("/home/u/.codemux/skills/foo-renamed/SKILL.md");

        m.upsert(entry("7", "foo", &original));
        m.upsert(entry("8", "bar", &PathBuf::from("/p2")));
        assert!(m.find_by_path(&original).is_some());
        assert!(m.find_by_path(&PathBuf::from("/nope")).is_none());
        assert_eq!(m.find_by_remote_id("8").unwrap().name, "bar");
        assert!(m.find_by_remote_id("99").is_none());

        let mut updated = entry("7", "foo-renamed", &renamed);
        updated.last_synced_at_millis = 2_000_000;
        m.upsert(updated);
        assert_eq!(m.skills.len(), 2, "upsert should replace, not duplicate");
        let row = m.find_by_remote_id("7").unwrap();
        assert_eq!(row.local_path, renamed);
        assert_eq!(row.last_synced_at_millis, 2_000_000);

        m.remove_by_remote_id("999");
        assert_eq!(m.skills.len(), 2, "removing a missing id is a no-op");
        m.remove_by_remote_id("7");
        assert_eq!(m.skills.len(), 1);
        assert_eq!(m.skills[0].remote_id, "8");
    }

    #[test]
    fn load_missing_file_returns_default() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("missing.json");
        let m = load_mapping(&p);
        assert_eq!(m, SkillMapping::default());
    }

    #[test]
    fn save_creates_parent_dirs_consumes_the_tmp_file_and_roundtrips() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("nested/sub/dirs/m.json");
        let mut original = SkillMapping::default();
        original.upsert(entry("42", "demo", &PathBuf::from("/p")));
        save_mapping(&p, &original).unwrap();

        assert_eq!(load_mapping(&p), original);
        let files: Vec<_> = fs::read_dir(p.parent().unwrap()).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(files, vec![std::ffi::OsString::from("m.json")], "tmp should be consumed by rename");
    }

    #[test]
    fn corrupted_json_treats_as_empty_and_preserves_evidence() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("m.json");
        fs::write(&p, b"{this is not json").unwrap();

        let m = load_mapping(&p);
        assert_eq!(m, SkillMapping::default());

        let preserved: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .contains("corrupted-")
            })
            .collect();
        assert_eq!(preserved.len(), 1);
        assert!(!p.exists());
    }

    #[test]
    fn unknown_version_treats_as_empty() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("m.json");
        fs::write(
            &p,
            br#"{"version":999,"skills":[{"local_path":"/p","remote_id":"1","name":"x","provider":"codemux","scope":"user","last_synced_at_millis":0,"server_updated_at_millis":0}]}"#,
        )
        .unwrap();

        let m = load_mapping(&p);
        assert!(m.skills.is_empty());
        assert_eq!(m.version, MAPPING_SCHEMA_VERSION);
    }

    #[test]
    fn save_multiple_times_retains_latest_only() {
        let dir = TempDir::new().unwrap();
        let p = dir.path().join("m.json");

        let mut m = SkillMapping::default();
        m.upsert(entry("1", "first", &PathBuf::from("/p1")));
        save_mapping(&p, &m).unwrap();

        m.upsert(entry("2", "second", &PathBuf::from("/p2")));
        save_mapping(&p, &m).unwrap();

        let recovered = load_mapping(&p);
        assert_eq!(recovered.skills.len(), 2);
    }
}
