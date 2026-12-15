use std::path::Path;

#[tauri::command]
pub fn check_claude_available() -> bool {
    crate::ai::claude_available()
}

#[tauri::command]
pub async fn generate_ai_commit_message(
    path: String,
    cli: Option<String>,
    model: Option<String>,
) -> Result<String, String> {
    let cli = cli.as_deref().unwrap_or("claude");
    crate::ai::generate_commit_message(Path::new(&path), cli, model.as_deref()).await
}

#[tauri::command]
pub async fn generate_ai_pr_description(
    path: String,
    base: String,
    template: Option<String>,
    cli: Option<String>,
    model: Option<String>,
) -> Result<crate::ai::PrDescriptionDraft, String> {
    let cli = cli.as_deref().unwrap_or("claude");
    crate::ai::generate_pr_description(
        Path::new(&path),
        &base,
        template.as_deref(),
        cli,
        model.as_deref(),
    )
    .await
}
