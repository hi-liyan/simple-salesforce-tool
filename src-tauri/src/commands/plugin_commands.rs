use tauri::Manager;

use crate::app_state::{ensure_data_dir, AppState, PluginToolBridgeSignal};
use crate::error::AppError;
use crate::services::plugin_package_service::{
    validate_plugin_id, PluginPackageInspection, PluginPackageService, RegisteredPluginMcpTool,
};
use crate::services::plugin_service::PluginService;
use crate::storage::plugin_repo::{self, InstalledPluginRecord};

/// 获取外部插件安装根目录 `{app_data_dir}/plugins`。
fn resolve_plugins_root(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let data_dir = ensure_data_dir(app)?;
    Ok(data_dir.join("plugins"))
}

/// 校验插件是否已安装、已启用且拥有 `storage` 权限。
fn ensure_plugin_storage_permission(state: &AppState, plugin_id: &str) -> Result<(), AppError> {
    validate_plugin_id(plugin_id)?;
    let record = state
        .storage
        .read(|conn| plugin_repo::get_installed_plugin(conn, plugin_id))?
        .ok_or_else(|| AppError::Biz(format!("未找到已安装插件: {plugin_id}")))?;
    if !record.enabled {
        return Err(AppError::Biz(format!("插件已禁用: {plugin_id}")));
    }
    let granted: Vec<String> =
        serde_json::from_str(&record.granted_permissions).unwrap_or_default();
    if !granted.iter().any(|p| p == "storage") {
        return Err(AppError::Biz(format!(
            "插件 {plugin_id} 未获得 storage 权限"
        )));
    }
    Ok(())
}

/// 读取插件隔离键值存储（异步化，不阻塞 Tauri 主线程）。
#[tauri::command]
pub async fn get_plugin_kv(
    app: tauri::AppHandle,
    plugin_id: String,
    key: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        ensure_plugin_storage_permission(&state, &plugin_id).map_err(AppError::to_string_error)?;
        PluginService::new(&state.storage)
            .get_kv(&plugin_id, &key)
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 写入插件隔离键值存储（异步化）。
#[tauri::command]
pub async fn set_plugin_kv(
    app: tauri::AppHandle,
    plugin_id: String,
    key: String,
    value_json: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        ensure_plugin_storage_permission(&state, &plugin_id).map_err(AppError::to_string_error)?;
        PluginService::new(&state.storage)
            .set_kv(&plugin_id, &key, &value_json)
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 删除插件隔离键值存储（异步化）。
#[tauri::command]
pub async fn delete_plugin_kv(
    app: tauri::AppHandle,
    plugin_id: String,
    key: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        ensure_plugin_storage_permission(&state, &plugin_id).map_err(AppError::to_string_error)?;
        PluginService::new(&state.storage)
            .delete_kv(&plugin_id, &key)
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 预览解析本地 `.sstplugin` 插件包（支持前端传入二进制字节流），返回 `manifest.json` 供用户审批权限。
#[tauri::command]
pub async fn inspect_plugin_package_bytes(
    app: tauri::AppHandle,
    bytes: Vec<u8>,
) -> Result<PluginPackageInspection, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let plugins_root = resolve_plugins_root(&app)?;
        PluginPackageService::new(&state.storage, plugins_root)
            .inspect_package_bytes(&bytes)
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 安装或升级 `.sstplugin` 插件包（字节流），支持传入用户实际批准的权限列表。
#[tauri::command]
pub async fn install_plugin_package_bytes(
    app: tauri::AppHandle,
    bytes: Vec<u8>,
    approved_permissions: Option<Vec<String>>,
) -> Result<InstalledPluginRecord, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let plugins_root = resolve_plugins_root(&app)?;
        let record = PluginPackageService::new(&state.storage, plugins_root)
            .install_package_bytes(&bytes, approved_permissions)
            .map_err(AppError::to_string_error)?;
        // 升级或重新授权后，旧版本的任务不再继续运行。
        state.plugin_cli_tasks.stop_owner(Some(&record.plugin_id));
        Ok(record)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 从本地文件路径安装 `.sstplugin` 插件包。
#[tauri::command]
pub async fn install_plugin_package(
    app: tauri::AppHandle,
    package_path: String,
    approved_permissions: Option<Vec<String>>,
) -> Result<InstalledPluginRecord, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let plugins_root = resolve_plugins_root(&app)?;
        let record = PluginPackageService::new(&state.storage, plugins_root)
            .install_package_file(&package_path, approved_permissions)
            .map_err(AppError::to_string_error)?;
        // 文件路径安装与字节安装采用相同的任务撤销规则。
        state.plugin_cli_tasks.stop_owner(Some(&record.plugin_id));
        Ok(record)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 列出全部已安装的外部插件。
#[tauri::command]
pub async fn list_installed_plugins(
    app: tauri::AppHandle,
) -> Result<Vec<InstalledPluginRecord>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let plugins_root = resolve_plugins_root(&app)?;
        PluginPackageService::new(&state.storage, plugins_root)
            .list_installed()
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 列出所有已启用且授予 `ai:provider` 权限的插件 MCP 工具。
#[tauri::command]
pub async fn list_plugin_mcp_tools(
    app: tauri::AppHandle,
) -> Result<Vec<RegisteredPluginMcpTool>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let plugins_root = resolve_plugins_root(&app)?;
        PluginPackageService::new(&state.storage, plugins_root)
            .list_enabled_mcp_tools()
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 切换已安装外部插件的启用/禁用状态。
#[tauri::command]
pub async fn set_installed_plugin_enabled(
    app: tauri::AppHandle,
    plugin_id: String,
    enabled: bool,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let plugins_root = resolve_plugins_root(&app)?;
        PluginPackageService::new(&state.storage, plugins_root)
            .set_enabled(&plugin_id, enabled)
            .map_err(AppError::to_string_error)?;
        if !enabled {
            state.plugin_cli_tasks.stop_owner(Some(&plugin_id));
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 卸载外部插件并清理安装目录；`keep_data` 为 `true` 时保留隔离 KV 数据。
#[tauri::command]
pub async fn uninstall_plugin(
    app: tauri::AppHandle,
    plugin_id: String,
    keep_data: Option<bool>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let plugins_root = resolve_plugins_root(&app)?;
        PluginPackageService::new(&state.storage, plugins_root)
            .uninstall(&plugin_id, keep_data.unwrap_or(false))
            .map_err(AppError::to_string_error)?;
        state.plugin_cli_tasks.stop_owner(Some(&plugin_id));
        Ok(())
    })
    .await
    .map_err(|e| format!("后台任务执行失败: {e}"))?
}

/// 前端 `PluginMcpBridge` 回传插件 MCP 工具长任务进度心跳（重置后台等待超时）。
#[tauri::command]
pub async fn renew_plugin_tool_timeout(
    app: tauri::AppHandle,
    call_id: String,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let sender = state
        .plugin_tool_waiters
        .lock()
        .map_err(|_| "插件工具等待队列锁不可用".to_string())?
        .get(&call_id)
        .cloned();
    if let Some(tx) = sender {
        let _ = tx.send(PluginToolBridgeSignal::Progress);
    }
    Ok(())
}

/// 前端 `PluginMcpBridge` 回传插件 MCP 工具执行结果给等待中的 AI Agent Loop。
#[tauri::command]
pub async fn submit_plugin_tool_result(
    app: tauri::AppHandle,
    call_id: String,
    ok: bool,
    content: String,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let sender = state
        .plugin_tool_waiters
        .lock()
        .map_err(|_| "插件工具等待队列锁不可用".to_string())?
        .remove(&call_id);
    if let Some(tx) = sender {
        let _ = tx.send(PluginToolBridgeSignal::Finished { ok, content });
    }
    Ok(())
}
