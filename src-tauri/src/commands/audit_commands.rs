use tauri::{Manager, State};

use crate::app_state::AppState;
use crate::drivers::ProviderCapabilities;
use crate::error::AppError;
use crate::services::audit_service::AuditService;
use crate::services::plugin_audit_service::PluginAuditService;
use crate::services::sql_guard::{evaluate_sql_safety, SqlGuardContext, SqlGuardDecision};
use crate::storage::audit_repo::SqlExecutionAuditEntry;
use crate::storage::plugin_audit_repo::{PluginAuditEntry, PluginAuditInsert};

/// 列出全部已注册数据源驱动及其能力声明矩阵。
#[tauri::command]
pub fn list_driver_capabilities(state: State<'_, AppState>) -> Vec<(String, ProviderCapabilities)> {
    state.driver_registry.list_capabilities()
}

/// 在执行控制台 SQL 前调用后端安全网关进行风险评估。
#[tauri::command]
pub fn check_sql_safety(
    sql: String,
    environment: String,
    read_only: bool,
    confirmed: bool,
) -> SqlGuardDecision {
    evaluate_sql_safety(
        &sql,
        &SqlGuardContext {
            environment,
            read_only,
            confirmed,
        },
    )
}

/// 查询 SQL 执行审计日志（异步线程池执行）。
#[tauri::command]
pub async fn list_sql_execution_audits(
    app: tauri::AppHandle,
    source_id: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<SqlExecutionAuditEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        AuditService::new(&state.storage)
            .list_sql_audits(source_id.as_deref(), limit.unwrap_or(100))
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("查询 SQL 审计线程失败: {e}"))?
}

/// 记录一条插件权限审计事件（异步线程池执行）。
#[tauri::command]
pub async fn record_plugin_audit_event(
    app: tauri::AppHandle,
    record: PluginAuditInsert,
) -> Result<i64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        PluginAuditService::new(&state.storage)
            .record(&record)
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("写入插件审计线程失败: {e}"))?
}

/// 查询插件权限审计日志（异步线程池执行）。
#[tauri::command]
pub async fn list_plugin_audit_logs(
    app: tauri::AppHandle,
    plugin_id: Option<String>,
    permission: Option<String>,
    status: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<PluginAuditEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        PluginAuditService::new(&state.storage)
            .list(
                plugin_id.as_deref(),
                permission.as_deref(),
                status.as_deref(),
                limit.unwrap_or(200),
            )
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("查询插件审计线程失败: {e}"))?
}

/// 清空插件权限审计日志（异步线程池执行）。
#[tauri::command]
pub async fn clear_plugin_audit_logs(
    app: tauri::AppHandle,
    plugin_id: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        PluginAuditService::new(&state.storage)
            .clear(plugin_id.as_deref())
            .map_err(AppError::to_string_error)
    })
    .await
    .map_err(|e| format!("清空插件审计线程失败: {e}"))?
}
