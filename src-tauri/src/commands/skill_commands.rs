use tauri::Manager;

use crate::app_state::{ensure_data_dir, AppState};
use crate::error::AppError;
use crate::services::skill_service::{
    SkillAgentEnvStatus, SkillDeploymentView, SkillDetail, SkillListItem, SkillService,
    SkillUpsertPayload,
};
use crate::storage::skill_repo::SkillRecord;

/// 解析中央受托管 Skill 库根目录 `{appDataDir}/skills`。
fn resolve_skills_root(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let data_dir = ensure_data_dir(app)?;
    Ok(data_dir.join("skills"))
}

/// 探测本机 Codex / Gemini Skill 环境与目录状态。
#[tauri::command]
pub async fn check_skill_agent_env(app: tauri::AppHandle) -> Result<SkillAgentEnvStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_skills_root(&app)?;
        let state = app.state::<AppState>();
        SkillService::new(&state.storage, root)
            .check_agent_env()
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 列出中央库全部 Skill 及部署状态。
#[tauri::command]
pub async fn list_skills(app: tauri::AppHandle) -> Result<Vec<SkillListItem>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_skills_root(&app)?;
        let state = app.state::<AppState>();
        SkillService::new(&state.storage, root)
            .list_skills()
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 读取单个 Skill 的详情、正文与文件列表。
#[tauri::command]
pub async fn get_skill_detail(
    app: tauri::AppHandle,
    skill_id: String,
) -> Result<SkillDetail, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_skills_root(&app)?;
        let state = app.state::<AppState>();
        SkillService::new(&state.storage, root)
            .get_skill_detail(&skill_id)
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 新增或更新中央库 Skill。
#[tauri::command]
pub async fn upsert_skill(
    app: tauri::AppHandle,
    payload: SkillUpsertPayload,
) -> Result<SkillRecord, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_skills_root(&app)?;
        let state = app.state::<AppState>();
        SkillService::new(&state.storage, root)
            .upsert_skill(payload)
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 读取 Skill 目录内的指定附属文件内容。
#[tauri::command]
pub async fn read_skill_file(
    app: tauri::AppHandle,
    skill_id: String,
    rel_path: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_skills_root(&app)?;
        let state = app.state::<AppState>();
        SkillService::new(&state.storage, root)
            .read_skill_file(&skill_id, &rel_path)
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 保存 Skill 目录内的指定附属文件内容。
#[tauri::command]
pub async fn save_skill_file(
    app: tauri::AppHandle,
    skill_id: String,
    rel_path: String,
    content: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_skills_root(&app)?;
        let state = app.state::<AppState>();
        SkillService::new(&state.storage, root)
            .save_skill_file(&skill_id, &rel_path, &content)
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 删除中央库 Skill。
#[tauri::command]
pub async fn delete_skill(
    app: tauri::AppHandle,
    skill_id: String,
    remove_deployments: bool,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_skills_root(&app)?;
        let state = app.state::<AppState>();
        SkillService::new(&state.storage, root)
            .delete_skill(&skill_id, remove_deployments)
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 同步部署 Skill 到 Codex 或 Gemini 目录。
#[tauri::command]
pub async fn sync_skill_deployment(
    app: tauri::AppHandle,
    skill_id: String,
    target_agent: String,
    scope: String,
    workspace_path: String,
) -> Result<SkillDeploymentView, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_skills_root(&app)?;
        let state = app.state::<AppState>();
        SkillService::new(&state.storage, root)
            .sync_deployment(&skill_id, &target_agent, &scope, &workspace_path)
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 移除指定目标 Agent 的部署目录与记录。
#[tauri::command]
pub async fn remove_skill_deployment(
    app: tauri::AppHandle,
    skill_id: String,
    target_agent: String,
    scope: String,
    workspace_path: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_skills_root(&app)?;
        let state = app.state::<AppState>();
        SkillService::new(&state.storage, root)
            .remove_deployment(&skill_id, &target_agent, &scope, &workspace_path)
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 一键生成标杆示例模板 `engineering-lint-gates`。
#[tauri::command]
pub async fn seed_lint_skill_template(app: tauri::AppHandle) -> Result<SkillRecord, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_skills_root(&app)?;
        let state = app.state::<AppState>();
        SkillService::new(&state.storage, root)
            .seed_lint_template()
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 扫描导入本机 `~/.codex/skills` 与 `~/.gemini/skills` 中的已有 Skill。
#[tauri::command]
pub async fn import_skills_from_agents(app: tauri::AppHandle) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_skills_root(&app)?;
        let state = app.state::<AppState>();
        SkillService::new(&state.storage, root)
            .import_from_agents()
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}
