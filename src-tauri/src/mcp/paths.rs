use std::path::{Path, PathBuf};

use super::McpConfigSource;

pub struct McpScanPaths {
    pub paths: Vec<(PathBuf, McpConfigSource)>,
}

pub fn enumerate_mcp_paths(project_root: Option<&Path>) -> McpScanPaths {
    enumerate_mcp_paths_with_home(project_root, dirs::home_dir().as_deref())
}

pub fn enumerate_mcp_paths_with_home(
    project_root: Option<&Path>,
    home: Option<&Path>,
) -> McpScanPaths {
    let mut all: Vec<(PathBuf, McpConfigSource)> = Vec::new();

    if let Some(home) = home {
        all.push((home.join(".codemux").join("mcp.json"), McpConfigSource::CodemuxUser));
        all.push((home.join(".claude.json"), McpConfigSource::ClaudeUser));
        all.push((home.join(".cursor").join("mcp.json"), McpConfigSource::CursorUser));
        all.push((home.join(".codex").join("config.toml"), McpConfigSource::CodexUser));
        all.push((
            home.join(".config").join("opencode").join("opencode.json"),
            McpConfigSource::OpenCodeUser,
        ));
        all.push((
            home.join(".config").join("opencode").join("opencode.jsonc"),
            McpConfigSource::OpenCodeUser,
        ));
    }

    if let Some(root) = project_root {
        all.push((root.join(".codemux").join("mcp.json"), McpConfigSource::CodemuxProject));
        all.push((root.join(".mcp.json"), McpConfigSource::ClaudeProject));
        all.push((root.join(".cursor").join("mcp.json"), McpConfigSource::CursorProject));
        all.push((root.join("opencode.json"), McpConfigSource::OpenCodeProject));
        all.push((root.join("opencode.jsonc"), McpConfigSource::OpenCodeProject));
        all.push((root.join(".opencode").join("opencode.json"), McpConfigSource::OpenCodeProject));
        all.push((root.join(".opencode").join("opencode.jsonc"), McpConfigSource::OpenCodeProject));
    }

    all.retain(|(p, _)| p.exists());

    McpScanPaths { paths: all }
}

pub fn is_claude_wrapped_path(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|n| n == ".claude.json")
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn write_empty_json(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, "{}").unwrap();
    }

    #[test]
    fn missing_paths_silently_skipped() {
        let home = TempDir::new().unwrap();
        let paths = enumerate_mcp_paths_with_home(None, Some(home.path()));
        assert!(paths.paths.is_empty());
    }

    #[test]
    fn user_paths_present_when_files_exist() {
        let home = TempDir::new().unwrap();
        write_empty_json(&home.path().join(".codemux/mcp.json"));
        write_empty_json(&home.path().join(".claude.json"));
        write_empty_json(&home.path().join(".cursor/mcp.json"));

        let paths = enumerate_mcp_paths_with_home(None, Some(home.path()));
        let sources: Vec<_> = paths.paths.iter().map(|(_, s)| *s).collect();

        assert!(sources.contains(&McpConfigSource::CodemuxUser));
        assert!(sources.contains(&McpConfigSource::ClaudeUser));
        assert!(sources.contains(&McpConfigSource::CursorUser));
        assert_eq!(paths.paths.len(), 3);
    }

    #[test]
    fn project_paths_only_when_root_given() {
        let home = TempDir::new().unwrap();
        let project = TempDir::new().unwrap();

        write_empty_json(&project.path().join(".codemux/mcp.json"));
        write_empty_json(&project.path().join(".mcp.json"));
        write_empty_json(&project.path().join(".cursor/mcp.json"));

        let no_project = enumerate_mcp_paths_with_home(None, Some(home.path()));
        assert!(no_project.paths.is_empty());

        let with_project =
            enumerate_mcp_paths_with_home(Some(project.path()), Some(home.path()));
        assert_eq!(with_project.paths.len(), 3);

        let sources: Vec<_> = with_project.paths.iter().map(|(_, s)| *s).collect();
        assert!(sources.contains(&McpConfigSource::CodemuxProject));
        assert!(sources.contains(&McpConfigSource::ClaudeProject));
        assert!(sources.contains(&McpConfigSource::CursorProject));
    }

    #[test]
    fn user_and_project_paths_coexist() {
        let home = TempDir::new().unwrap();
        let project = TempDir::new().unwrap();

        write_empty_json(&home.path().join(".codemux/mcp.json"));
        write_empty_json(&project.path().join(".mcp.json"));

        let paths =
            enumerate_mcp_paths_with_home(Some(project.path()), Some(home.path()));
        assert_eq!(paths.paths.len(), 2);

        let sources: Vec<_> = paths.paths.iter().map(|(_, s)| *s).collect();
        assert!(sources.contains(&McpConfigSource::CodemuxUser));
        assert!(sources.contains(&McpConfigSource::ClaudeProject));
    }

    #[test]
    fn is_claude_wrapped_path_recognizes_dot_claude_json() {
        assert!(is_claude_wrapped_path(Path::new("/home/u/.claude.json")));
        assert!(!is_claude_wrapped_path(Path::new("/home/u/.codemux/mcp.json")));
        assert!(!is_claude_wrapped_path(Path::new("/home/u/.cursor/mcp.json")));
        assert!(!is_claude_wrapped_path(Path::new("/proj/.mcp.json")));
    }
}
