use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillPathInfo {
    pub provider: String,
    pub scope: String,
    pub is_syncable: bool,
}

pub fn detect_skill_path(path: &Path, home: &Path) -> Option<SkillPathInfo> {
    detect_with_project_root(path, home, None)
}

pub fn detect_with_project_root(
    path: &Path,
    home: &Path,
    project_root: Option<&Path>,
) -> Option<SkillPathInfo> {
    for (subdir, provider) in USER_SCOPE_PROVIDERS {
        let root = home.join(subdir);
        if let Ok(rel) = path.strip_prefix(&root) {
            if is_skill_md_layout(rel) {
                return Some(SkillPathInfo {
                    provider: (*provider).to_string(),
                    scope: "user".into(),
                    is_syncable: true,
                });
            }
        }
    }

    if let Some(root) = project_root {
        for subdir in PROJECT_SCOPE_SUBDIRS {
            let project_skills_root = root.join(subdir);
            if let Ok(rel) = path.strip_prefix(&project_skills_root) {
                if is_skill_md_layout(rel) {
                    return Some(SkillPathInfo {
                        provider: provider_from_project_subdir(subdir).to_string(),
                        scope: "project".into(),
                        is_syncable: false,
                    });
                }
            }
        }
    }

    None
}

pub fn destination_path_after_pull(name: &str, home: &Path) -> PathBuf {
    home.join(".codemux/skills").join(name).join("SKILL.md")
}

pub fn user_skill_root_for(path: &Path, home: &Path) -> Option<PathBuf> {
    USER_SCOPE_PROVIDERS.iter().find_map(|(subdir, _)| {
        let root = home.join(subdir);
        let rel = path.strip_prefix(&root).ok()?;
        is_skill_md_layout(rel).then_some(root)
    })
}

pub fn is_skill_dir_name(name: &str) -> bool {
    use std::path::Component;
    // The name must work as a folder on every device the account syncs to,
    // so Windows' rules apply everywhere: none of `<>:"/\\|?*` or control
    // characters, no trailing dot or space, no reserved device name.
    if name.is_empty()
        || name.len() > 255
        || name.chars().any(|c| c.is_control() || r#"<>:"/\|?*"#.contains(c))
        || name.ends_with(['.', ' '])
        || is_windows_device_name(name)
    {
        return false;
    }
    let mut components = Path::new(name).components();
    matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
}

fn is_windows_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end().to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    let Some(digit) = stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")) else {
        return false;
    };
    let mut chars = digit.chars();
    matches!((chars.next(), chars.next()), (Some('1'..='9' | '¹' | '²' | '³'), None))
}

/// User-scope skill roots. Order matters only for diagnostic
/// messages — paths are mutually disjoint by construction.
///
/// Must stay in lockstep with `crate::skills::paths::enumerate_scan_paths`
/// — the push pipeline walks that enumeration and classifies each hit
/// here, so a root present there but missing here is silently dropped
/// from sync. `skills_sync::tests::user_scope_table_covers_every_scan_root`
/// pins the two lists together.
const USER_SCOPE_PROVIDERS: &[(&str, &str)] = &[
    (".codemux/skills", "codemux"),
    (".claude/skills", "claude"),
    (".codex/skills", "codex"),
    (".agents/skills", "codex"),
    (".opencode/skills", "opencode"),
    (".config/opencode/skills", "opencode"),
];

const PROJECT_SCOPE_SUBDIRS: &[&str] = &[
    ".codemux/skills",
    ".claude/skills",
    ".codex/skills",
    ".agents/skills",
    ".opencode/skills",
];

fn provider_from_project_subdir(subdir: &str) -> &'static str {
    match subdir {
        ".codemux/skills" => "codemux",
        ".claude/skills" => "claude",
        ".codex/skills" | ".agents/skills" => "codex",
        ".opencode/skills" => "opencode",
        _ => "unknown",
    }
}

fn is_skill_md_layout(rel: &Path) -> bool {
    let mut comps = rel.components();
    let _name = match comps.next() {
        Some(std::path::Component::Normal(n)) if !n.is_empty() => n,
        _ => return false,
    };
    let last = match comps.next() {
        Some(std::path::Component::Normal(n)) => n,
        _ => return false,
    };
    if comps.next().is_some() {
        return false;
    }
    last == "SKILL.md"
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn fake_home() -> PathBuf {
        PathBuf::from("/home/zeus")
    }

    /// `SkillPathInfo::provider` is documented to mirror
    /// `SkillProvider`'s serde output, so compare through serde rather
    /// than hand-maintaining a second mapping in the test.
    fn provider_str(p: &crate::skills::SkillProvider) -> String {
        serde_json::to_value(p)
            .unwrap()
            .as_str()
            .expect("SkillProvider serializes to a string")
            .to_string()
    }

    #[test]
    fn user_paths_are_syncable_per_provider() {
        let home = fake_home();
        for (rel, provider) in [
            (".codemux/skills/my-skill/SKILL.md", "codemux"),
            (".claude/skills/foo/SKILL.md", "claude"),
            (".codex/skills/bar/SKILL.md", "codex"),
            (".agents/skills/bar/SKILL.md", "codex"),
            (".opencode/skills/baz/SKILL.md", "opencode"),
        ] {
            let info = detect_skill_path(&home.join(rel), &home).unwrap_or_else(|| panic!("{rel}"));
            assert_eq!((info.provider.as_str(), info.scope.as_str()), (provider, "user"), "{rel}");
            assert!(info.is_syncable, "{rel}");
        }
    }

    #[test]
    fn user_scope_table_covers_every_scan_root() {
        let home = fake_home();
        let scan = crate::skills::paths::enumerate_scan_paths_with_home(None, false, Some(&home));

        for (root, provider) in &scan.user_paths {
            let probe = root.join("probe/SKILL.md");
            let info = detect_skill_path(&probe, &home).unwrap_or_else(|| {
                panic!(
                    "scan root {} is not classified by path_detection — it would be \
                     silently dropped from sync",
                    root.display()
                )
            });
            assert_eq!(info.scope, "user", "root {}", root.display());
            assert_eq!(
                info.provider,
                provider_str(provider),
                "provider mismatch for {}",
                root.display()
            );
        }
    }

    #[test]
    fn project_scope_table_covers_every_scan_root() {
        let home = fake_home();
        let project = PathBuf::from("/repo/myproj");
        let scan = crate::skills::paths::enumerate_scan_paths_with_home(
            Some(&project),
            false,
            Some(&home),
        );

        for (root, provider) in &scan.project_paths {
            let probe = root.join("probe/SKILL.md");
            let info = detect_with_project_root(&probe, &home, Some(&project)).unwrap_or_else(
                || {
                    panic!(
                        "project scan root {} is not classified by path_detection",
                        root.display()
                    )
                },
            );
            assert_eq!(info.scope, "project", "root {}", root.display());
            assert_eq!(
                info.provider,
                provider_str(provider),
                "provider mismatch for {}",
                root.display()
            );
        }
    }

    #[test]
    fn project_paths_are_recognized_but_not_syncable() {
        let home = fake_home();
        let project = PathBuf::from("/repo/myproj");
        for (rel, provider) in [(".codemux/skills/proj-skill/SKILL.md", "codemux"), (".claude/skills/x/SKILL.md", "claude")] {
            let info = detect_with_project_root(&project.join(rel), &home, Some(&project)).unwrap();
            assert_eq!((info.provider.as_str(), info.scope.as_str()), (provider, "project"), "{rel}");
            assert!(!info.is_syncable, "project skills are not syncable in v1");
        }
    }

    #[test]
    fn unknown_or_malformed_skill_paths_return_none() {
        let home = fake_home();
        for path in [
            PathBuf::from("/usr/share/somecli-plugin/skills/p/SKILL.md"),
            PathBuf::from("/tmp/random/file.txt"),
            home.clone(),
            home.join(".codemux/skills/foo/sub/SKILL.md"),
            home.join(".codemux/skills/foo/README.md"),
            home.join(".codemux/skills/SKILL.md"),
        ] {
            assert!(detect_skill_path(&path, &home).is_none(), "{}", path.display());
        }
    }

    #[test]
    fn destination_is_canonical_codemux_skills_root() {
        let home = fake_home();
        let dest = destination_path_after_pull("my-skill", &home);
        assert_eq!(dest, home.join(".codemux/skills/my-skill/SKILL.md"));
    }

    #[test]
    fn only_a_single_ordinary_component_names_a_skill_dir() {
        for ok in ["my-skill", "My_Skill", "skill v2", "a.b", "..hidden-ish", "console", "com10", "lpt0", "com⁴"] {
            assert!(is_skill_dir_name(ok), "{ok:?}");
        }
        for bad in [
            "", ".", "..", "../x", "../../projects/repo/.claude/skills/x", "/etc",
            "a/b", "a\\b", "C:\\x", "C:", "x\0", "./x",
            "what?", "a*b", "a<b", "a>b", "a|b", "say \"hi\"", "tab\there",
            "trailing.", "trailing ", "CON", "nul", "Com1", "lpt9.txt", "aux.md",
            "COM¹", "lpt².txt", "com³",
        ] {
            assert!(!is_skill_dir_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn destination_does_not_use_origin_provider() {
        let home = fake_home();
        let dest = destination_path_after_pull("from-claude", &home);
        assert!(dest.starts_with(home.join(".codemux/skills")));
        assert!(!dest.starts_with(home.join(".claude/skills")));
    }
}
