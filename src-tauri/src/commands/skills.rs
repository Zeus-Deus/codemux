use std::path::{Path, PathBuf};

use tauri::{AppHandle, Runtime, State};

use crate::skills::{
    inventory::SkillInventoryService, watcher::SkillsWatcherState, SkillInventory,
};

#[tauri::command]
pub async fn list_skills(
    inventory: State<'_, SkillInventoryService>,
    opencode_manager: State<'_, std::sync::Arc<crate::agent_provider::opencode::OpenCodeServerManager>>,
    project_root: Option<String>,
    include_plugins: bool,
    force: bool,
) -> Result<SkillInventory, String> {
    inventory
        .list(
            project_root.as_deref().map(Path::new),
            include_plugins,
            force,
            Some(opencode_manager.inner()),
        )
        .await
}

#[tauri::command]
pub async fn start_skills_watcher<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, SkillsWatcherState>,
    project_root: Option<String>,
    include_plugins: bool,
) -> Result<usize, String> {
    let project_path = project_root.map(PathBuf::from);
    state.start(app, project_path, include_plugins)
}
