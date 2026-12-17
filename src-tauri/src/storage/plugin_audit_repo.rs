use chrono::Utc;
use rusqlite::{params, Connection, Transaction};
use serde::{Deserialize, Serialize};

use crate::error::AppError;

/// 新增插件权限审计记录的输入结构。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginAuditInsert {
    /// 触发操作的插件 ID。
    pub plugin_id: String,
    /// 插件显示名称。
    pub plugin_name: String,
    /// 关联权限标识（如 `cli:exec`、`terminal:send`、`workspace:write`）。
    pub permission: String,
    /// 具体动作标识（如 `cli:start`、`terminal:fill-new-tab`、`rpc:denied`）。
    pub action: String,
    /// 风险等级（`low` / `medium` / `high`）。
    pub risk_level: String,
    /// 列表展示摘要（如执行的命令或操作目标）。
    pub target_summary: String,
    /// 输入详情（已截断与脱敏）。
    pub input_detail: String,
    /// 输出详情（已截断与脱敏）。
    pub output_detail: String,
    /// 执行状态（`running` / `success` / `failed` / `stopped` / `denied` / `cancelled`）。
    pub status: String,
    /// CLI 进程退出码（可选）。
    pub exit_code: Option<i32>,
    /// 执行耗时（毫秒）。
    pub duration_ms: i64,
    /// 错误说明（可选）。
    pub error_message: String,
}

/// 查询返回的插件权限审计记录。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginAuditEntry {
    /// 自增主键。
    pub id: i64,
    /// 插件 ID。
    pub plugin_id: String,
    /// 插件名称。
    pub plugin_name: String,
    /// 关联权限标识。
    pub permission: String,
    /// 具体动作标识。
    pub action: String,
    /// 风险等级。
    pub risk_level: String,
    /// 列表展示摘要。
    pub target_summary: String,
    /// 输入详情。
    pub input_detail: String,
    /// 输出详情。
    pub output_detail: String,
    /// 执行状态。
    pub status: String,
    /// 退出码。
    pub exit_code: Option<i32>,
    /// 耗时（毫秒）。
    pub duration_ms: i64,
    /// 错误信息。
    pub error_message: String,
    /// 创建时间（RFC3339）。
    pub created_at: String,
    /// 最近更新时间（RFC3339）。
    pub updated_at: String,
}

/// 插入一条插件权限审计记录并返回自增主键。
pub fn insert_plugin_audit(
    tx: &Transaction<'_>,
    record: &PluginAuditInsert,
) -> Result<i64, AppError> {
    let now = Utc::now().to_rfc3339();
    tx.execute(
        "INSERT INTO plugin_audit_logs (
            plugin_id, plugin_name, permission, action, risk_level,
            target_summary, input_detail, output_detail, status,
            exit_code, duration_ms, error_message, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        params![
            record.plugin_id,
            record.plugin_name,
            record.permission,
            record.action,
            record.risk_level,
            record.target_summary,
            record.input_detail,
            record.output_detail,
            record.status,
            record.exit_code,
            record.duration_ms,
            record.error_message,
            now,
            now,
        ],
    )?;
    Ok(tx.last_insert_rowid())
}

/// 更新受控 CLI 审计记录的最终输出、状态、退出码与耗时。
pub fn finish_plugin_audit(
    tx: &Transaction<'_>,
    id: i64,
    output_detail: &str,
    status: &str,
    exit_code: Option<i32>,
    duration_ms: i64,
    error_message: &str,
) -> Result<(), AppError> {
    let now = Utc::now().to_rfc3339();
    tx.execute(
        "UPDATE plugin_audit_logs
         SET output_detail = ?2,
             status = ?3,
             exit_code = ?4,
             duration_ms = ?5,
             error_message = ?6,
             updated_at = ?7
         WHERE id = ?1",
        params![
            id,
            output_detail,
            status,
            exit_code,
            duration_ms,
            error_message,
            now
        ],
    )?;
    Ok(())
}

/// 按插件 ID、权限或状态筛选查询最近的插件权限审计记录。
pub fn list_plugin_audits(
    connection: &Connection,
    plugin_id: Option<&str>,
    permission: Option<&str>,
    status: Option<&str>,
    limit: i64,
) -> Result<Vec<PluginAuditEntry>, AppError> {
    let mut stmt = connection.prepare(
        "SELECT id, plugin_id, plugin_name, permission, action, risk_level,
                target_summary, input_detail, output_detail, status,
                exit_code, duration_ms, error_message, created_at, updated_at
         FROM plugin_audit_logs
         WHERE (?1 IS NULL OR ?1 = '' OR plugin_id = ?1)
           AND (?2 IS NULL OR ?2 = '' OR permission = ?2)
           AND (?3 IS NULL OR ?3 = '' OR status = ?3)
         ORDER BY created_at DESC, id DESC
         LIMIT ?4",
    )?;
    let rows = stmt.query_map(
        params![plugin_id, permission, status, limit.clamp(1, 500)],
        |row| {
            Ok(PluginAuditEntry {
                id: row.get(0)?,
                plugin_id: row.get(1)?,
                plugin_name: row.get(2)?,
                permission: row.get(3)?,
                action: row.get(4)?,
                risk_level: row.get(5)?,
                target_summary: row.get(6)?,
                input_detail: row.get(7)?,
                output_detail: row.get(8)?,
                status: row.get(9)?,
                exit_code: row.get(10)?,
                duration_ms: row.get(11)?,
                error_message: row.get(12)?,
                created_at: row.get(13)?,
                updated_at: row.get(14)?,
            })
        },
    )?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

/// 清空插件权限审计记录（可选按插件 ID 清理）。
pub fn clear_plugin_audits(tx: &Transaction<'_>, plugin_id: Option<&str>) -> Result<(), AppError> {
    if let Some(pid) = plugin_id.filter(|v| !v.trim().is_empty()) {
        tx.execute(
            "DELETE FROM plugin_audit_logs WHERE plugin_id = ?1",
            params![pid],
        )?;
    } else {
        tx.execute("DELETE FROM plugin_audit_logs", [])?;
    }
    Ok(())
}
