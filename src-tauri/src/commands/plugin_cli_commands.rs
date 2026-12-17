use tauri::Manager;

use crate::app_state::AppState;
use crate::services::plugin_cli_tasks::{
    CliPollResponse, CliStartRequest, CliTaskView, PluginCliTasks,
};

/// 启动通用受控 CLI 任务，校验插件授权、`cliBinaries` 白名单及本地端口。
#[tauri::command]
pub async fn start_plugin_cli_task(
    app: tauri::AppHandle,
    plugin_id: String,
    request: CliStartRequest,
) -> Result<CliTaskView, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state
            .plugin_cli_tasks
            .start(&state.storage, plugin_id, request, Some(app.clone()))
    })
    .await
    .map_err(|_| "后台任务启动失败。".to_string())?
}

/// 轮询调用方自身受控 CLI 任务的最新状态与增量输出行。
#[tauri::command]
pub async fn poll_plugin_cli_task(
    app: tauri::AppHandle,
    plugin_id: String,
    task_id: String,
    cursor: Option<usize>,
) -> Result<CliPollResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        PluginCliTasks::authorize(&state.storage, &plugin_id, None)?;
        state.plugin_cli_tasks.poll(&plugin_id, &task_id, cursor)
    })
    .await
    .map_err(|_| "后台任务轮询失败。".to_string())?
}

/// 读取调用方自己的受控 CLI 任务列表。
#[tauri::command]
pub async fn list_plugin_cli_tasks(
    app: tauri::AppHandle,
    plugin_id: String,
) -> Result<Vec<CliTaskView>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        PluginCliTasks::authorize(&state.storage, &plugin_id, None)?;
        state.plugin_cli_tasks.list(&plugin_id)
    })
    .await
    .map_err(|_| "后台任务查询失败。".to_string())?
}

/// 请求停止调用方自己的受控 CLI 任务，由后台线程回收进程树。
#[tauri::command]
pub async fn stop_plugin_cli_task(
    app: tauri::AppHandle,
    plugin_id: String,
    task_id: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        PluginCliTasks::authorize(&state.storage, &plugin_id, None)?;
        state.plugin_cli_tasks.stop(&plugin_id, &task_id)
    })
    .await
    .map_err(|_| "后台任务停止失败。".to_string())?
}
