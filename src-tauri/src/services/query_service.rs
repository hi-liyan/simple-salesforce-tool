use std::time::Instant;

use serde::Serialize;

use crate::drivers::DriverRegistry;
use crate::error::AppError;
use crate::models::{
    MutationExecutionResult, MutationPreviewSqlItem, QueryResult, RecordSaveWithDeletePayload,
};
use crate::providers::preview_save_records_with_deletes_items;
use crate::services::audit_service::AuditService;
use crate::services::metadata_service::MetadataService;
use crate::services::mutation_plan_service::MutationPlanCache;
use crate::services::source_service::SourceService;
use crate::services::sql_guard::{
    authorize_mutation_execution, authorize_sql_execution, evaluate_mutation_safety,
    evaluate_sql_safety, resolve_source_environment, resolve_source_read_only, SqlGuardContext,
    SqlGuardDecision, SqlRiskLevel,
};
use crate::storage::audit_repo::SqlExecutionAuditRecord;
use crate::storage::Storage;

/// 两阶段变更计划预览响应：包含唯一 planId、内容摘要 planHash 与统一安全门禁判定。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedMutationPlanDto {
    /// 计划 ID。
    pub plan_id: String,
    /// 计划摘要哈希。
    pub plan_hash: String,
    /// 预览 SQL 条目。
    pub preview_items: Vec<MutationPreviewSqlItem>,
    /// 统一安全门禁判定（如 prod 环境下返回 RequireConfirmation）。
    pub guard_decision: SqlGuardDecision,
}

/// 受安全网关保护的查询执行响应。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardedQueryResponse {
    /// 状态："executed" | "confirmation_required"。
    pub status: String,
    /// 安全网关判定详情。
    pub guard_decision: SqlGuardDecision,
    /// 实际下发给数据源的完整 SQL/SOQL。
    pub executed_sql: String,
    /// 执行耗时（毫秒）。
    pub duration_ms: i64,
    /// 查询结果（仅 status == "executed" 时有值）。
    pub result: Option<QueryResult>,
}

/// 统一查询与变更领域服务：收口驱动路由、安全网关、两阶段提交与强制审计。
pub struct QueryService<'a> {
    storage: &'a Storage,
    driver_registry: &'a DriverRegistry,
}

impl<'a> QueryService<'a> {
    /// 创建查询服务实例。
    pub fn new(storage: &'a Storage, driver_registry: &'a DriverRegistry) -> Self {
        Self {
            storage,
            driver_registry,
        }
    }

    /// 执行受安全网关保护的查询，并强制记录 `sql_execution_audit`。
    pub async fn execute_guarded_query(
        &self,
        source_id: &str,
        query_text: &str,
        object_name: Option<&str>,
        confirmed: bool,
    ) -> Result<GuardedQueryResponse, AppError> {
        self.execute_guarded_query_with_session(source_id, query_text, object_name, confirmed, None)
            .await
    }

    /// 执行受安全网关保护的查询（支持绑定控制台事务会话 ID），并强制记录 `sql_execution_audit`。
    pub async fn execute_guarded_query_with_session(
        &self,
        source_id: &str,
        query_text: &str,
        object_name: Option<&str>,
        confirmed: bool,
        session_id: Option<&str>,
    ) -> Result<GuardedQueryResponse, AppError> {
        self.execute_guarded_query_with_session_and_raw(
            source_id,
            query_text,
            None,
            object_name,
            confirmed,
            session_id,
        )
        .await
    }

    /// 执行受安全网关保护的查询（支持会话事务绑定与原始占位符模板审计），并强制记录 `sql_execution_audit`。
    pub async fn execute_guarded_query_with_session_and_raw(
        &self,
        source_id: &str,
        query_text: &str,
        raw_sql: Option<&str>,
        object_name: Option<&str>,
        confirmed: bool,
        session_id: Option<&str>,
    ) -> Result<GuardedQueryResponse, AppError> {
        // 行内注释：若未显式传入带占位符的原始模板，则以实际执行文本作为审计 raw_sql。
        let audit_raw_sql = raw_sql
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(query_text);
        let source = SourceService::new(self.storage).get_runtime_source(source_id)?;
        let driver = self.driver_registry.get(&source.source_type)?;
        let environment = resolve_source_environment(&source);
        let read_only = resolve_source_read_only(&source);

        let decision = evaluate_sql_safety(
            query_text,
            &SqlGuardContext {
                environment: environment.clone(),
                read_only,
                confirmed,
            },
        );
        // 行内注释：通过统一授权函数签发不可伪造的 ExecutionPermit，Deny 会强制落审计并返回错误。
        let permit = match authorize_sql_execution(
            self.storage,
            &source,
            "console",
            audit_raw_sql,
            query_text,
            confirmed,
        )? {
            Ok(permit) => permit,
            Err(confirm_decision) => {
                return Ok(GuardedQueryResponse {
                    status: "confirmation_required".to_string(),
                    guard_decision: confirm_decision,
                    executed_sql: String::new(),
                    duration_ms: 0,
                    result: None,
                });
            }
        };

        let audit_service = AuditService::new(self.storage);
        let statement_type = permit.statement_type().to_string();
        let risk_level = permit.risk_level().clone();
        let describe = object_name
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .and_then(|obj| {
                MetadataService::new(self.storage)
                    .get_cached_describe(source_id, obj)
                    .ok()
                    .flatten()
            });

        let started = Instant::now();
        let exec_res =
            if let Some(sid) = session_id.map(str::trim).filter(|value| !value.is_empty()) {
                driver
                    .execute_console_query(&source, sid, &permit, query_text, describe.as_ref())
                    .await
            } else {
                driver
                    .query_records(&source, query_text, describe.as_ref())
                    .await
            };
        let duration_ms = started.elapsed().as_millis() as i64;
        let risk_text = match risk_level {
            SqlRiskLevel::Low => "low",
            SqlRiskLevel::Medium => "medium",
            SqlRiskLevel::High => "high",
        };

        match exec_res {
            Ok(mut result) => {
                // 行内注释：若数据源开启了只读锁定，强制覆盖结果集为不可编辑，确保前后端安全边界一致。
                if read_only {
                    if let Some(meta) = result.result_meta.as_mut() {
                        meta.editable = false;
                        meta.readonly_reason =
                            Some("当前数据源已开启只读锁定，禁止行内编辑。".to_string());
                    }
                }
                let actual_executed_sql = result
                    .executed_sql
                    .clone()
                    .unwrap_or_else(|| query_text.to_string());
                let actual_rows_affected = result.rows_affected.unwrap_or(0);
                // 行内注释：审计记录直接采用驱动回传的 executed_sql（含 COUNT 改写）与真实 rows_affected；失败即报错，禁止静默吞错。
                audit_service.record_sql_execution(&SqlExecutionAuditRecord {
                    source_id: source.id.clone(),
                    source_name: source.name.clone(),
                    environment,
                    operation_source: "console".to_string(),
                    raw_sql: audit_raw_sql.to_string(),
                    executed_sql: actual_executed_sql.clone(),
                    statement_type: statement_type.clone(),
                    risk_level: risk_text.to_string(),
                    plan_hash: String::new(),
                    rows_affected: actual_rows_affected,
                    rows_returned: result.total_size as i64,
                    duration_ms,
                    success: true,
                    error_message: String::new(),
                })?;
                Ok(GuardedQueryResponse {
                    status: "executed".to_string(),
                    guard_decision: decision,
                    executed_sql: actual_executed_sql,
                    duration_ms,
                    result: Some(result),
                })
            }
            Err(err) => {
                let msg = err.to_string();
                audit_service.record_sql_execution(&SqlExecutionAuditRecord {
                    source_id: source.id.clone(),
                    source_name: source.name.clone(),
                    environment,
                    operation_source: "console".to_string(),
                    raw_sql: audit_raw_sql.to_string(),
                    executed_sql: query_text.to_string(),
                    statement_type: statement_type.clone(),
                    risk_level: risk_text.to_string(),
                    plan_hash: String::new(),
                    rows_affected: 0,
                    rows_returned: 0,
                    duration_ms,
                    success: false,
                    error_message: msg.clone(),
                })?;
                Err(AppError::Biz(msg))
            }
        }
    }

    /// 两阶段提交 Phase 1：编译并缓存不可变变更计划，返回 planId + planHash 与预览 SQL。
    pub async fn prepare_mutation_plan(
        &self,
        cache: &MutationPlanCache,
        payload: RecordSaveWithDeletePayload,
    ) -> Result<PreparedMutationPlanDto, AppError> {
        let source = SourceService::new(self.storage).get_runtime_source(&payload.source_id)?;
        let environment = resolve_source_environment(&source);
        let read_only = resolve_source_read_only(&source);
        let summary_sql = format!(
            "PREPARE MUTATION ON {} (create={}, update={}, delete={})",
            payload.object_name,
            payload.creates.len(),
            payload.updates.len(),
            payload.deletes.len()
        );
        // 行内注释：统一评估只读锁与 prod 环境二次确认语义；Deny 立刻写审计并拒绝。
        let guard_decision = evaluate_mutation_safety(
            &payload.object_name,
            payload.creates.len(),
            payload.updates.len(),
            payload.deletes.len(),
            &SqlGuardContext {
                environment,
                read_only,
                confirmed: false,
            },
        );
        if matches!(guard_decision, SqlGuardDecision::Deny { .. }) {
            let _ = authorize_mutation_execution(
                self.storage,
                &source,
                "datagrid_prepare",
                &payload.object_name,
                payload.creates.len(),
                payload.updates.len(),
                payload.deletes.len(),
                &summary_sql,
                false,
            )?;
        }
        let driver = self.driver_registry.get(&source.source_type)?;
        if !driver.capabilities().supports_mutation_preview {
            return Err(AppError::Biz(format!(
                "数据源类型 {} 暂不支持两阶段变更预览。",
                driver.kind()
            )));
        }

        let compiled_statements = driver
            .compile_mutation_statements(
                &source,
                &payload.object_name,
                payload.creates.clone(),
                payload.updates.clone(),
                payload.deletes.clone(),
            )
            .await?;
        let preview_items = match &compiled_statements {
            Some(stmts) => stmts.iter().map(|s| s.to_preview_item()).collect(),
            None => {
                preview_save_records_with_deletes_items(
                    &source,
                    &payload.object_name,
                    payload.creates.clone(),
                    payload.updates.clone(),
                    payload.deletes.clone(),
                )
                .await?
            }
        };

        let (plan_id, plan_hash) = cache.store_plan(
            &payload.source_id,
            &payload.object_name,
            payload.creates,
            payload.updates,
            payload.deletes,
            preview_items.clone(),
            compiled_statements,
        )?;

        Ok(PreparedMutationPlanDto {
            plan_id,
            plan_hash,
            preview_items,
            guard_decision,
        })
    }

    /// 两阶段提交 Phase 2：校验 planId + planHash 与安全确认状态后直接执行缓存的不可变参数化 IR 并写入强制审计。
    pub async fn commit_mutation_plan(
        &self,
        cache: &MutationPlanCache,
        plan_id: &str,
        plan_hash: &str,
        confirmed: bool,
        session_id: Option<&str>,
    ) -> Result<MutationExecutionResult, AppError> {
        // 行内注释：先 peek 校验再做授权检查，避免 prod 未确认时误消费掉待重试计划。
        let preview_plan = cache.peek_verified_plan(plan_id, plan_hash)?;
        let source =
            SourceService::new(self.storage).get_runtime_source(&preview_plan.source_id)?;
        let environment = resolve_source_environment(&source);
        let preview_sql_joined = preview_plan
            .preview_items
            .iter()
            .map(|item| item.preview_sql.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let permit = match authorize_mutation_execution(
            self.storage,
            &source,
            "datagrid_commit",
            &preview_plan.object_name,
            preview_plan.creates.len(),
            preview_plan.updates.len(),
            preview_plan.deletes.len(),
            &preview_sql_joined,
            confirmed,
        )? {
            Ok(permit) => permit,
            Err(SqlGuardDecision::RequireConfirmation { reason, .. }) => {
                return Err(AppError::Biz(format!(
                    "PROD_CONFIRMATION_REQUIRED:{reason}"
                )));
            }
            Err(_) => {
                return Err(AppError::Biz("变更被安全网关拦截。".to_string()));
            }
        };
        let plan = cache.take_verified_plan(plan_id, plan_hash)?;
        let driver = self.driver_registry.get(&source.source_type)?;
        let risk_text = match permit.risk_level() {
            SqlRiskLevel::Low => "low",
            SqlRiskLevel::Medium => "medium",
            SqlRiskLevel::High => "high",
        };

        let started = Instant::now();
        // 行内注释：优先直接执行预编译参数化 IR，保证预览/执行/审计完全同源（三码合一）。
        let exec_res = if let Some(stmts) = plan.compiled_statements.as_deref() {
            driver
                .execute_compiled_statements(&source, &permit, stmts, session_id)
                .await
        } else {
            driver
                .save_records_with_deletes(
                    &source,
                    &permit,
                    &plan.object_name,
                    plan.creates,
                    plan.updates,
                    plan.deletes,
                )
                .await
        };
        let duration_ms = started.elapsed().as_millis() as i64;
        let audit_service = AuditService::new(self.storage);

        match exec_res {
            Ok(result) => {
                let total_affected = result
                    .items
                    .iter()
                    .map(|item| i64::try_from(item.rows_affected).unwrap_or(0))
                    .sum::<i64>();
                let executed_sql_joined = result
                    .items
                    .iter()
                    .map(|item| item.preview_sql.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                let all_success = result.items.iter().all(|item| item.success);
                audit_service.record_sql_execution(&SqlExecutionAuditRecord {
                    source_id: source.id.clone(),
                    source_name: source.name.clone(),
                    environment,
                    operation_source: "datagrid_commit".to_string(),
                    raw_sql: preview_sql_joined,
                    executed_sql: if executed_sql_joined.is_empty() {
                        String::new()
                    } else {
                        executed_sql_joined
                    },
                    statement_type: permit.statement_type().to_string(),
                    risk_level: risk_text.to_string(),
                    plan_hash: plan.plan_hash,
                    rows_affected: total_affected,
                    rows_returned: 0,
                    duration_ms,
                    success: all_success,
                    error_message: String::new(),
                })?;
                Ok(result)
            }
            Err(err) => {
                let msg = err.to_string();
                audit_service.record_sql_execution(&SqlExecutionAuditRecord {
                    source_id: source.id.clone(),
                    source_name: source.name.clone(),
                    environment,
                    operation_source: "datagrid_commit".to_string(),
                    raw_sql: preview_sql_joined.clone(),
                    executed_sql: preview_sql_joined,
                    statement_type: permit.statement_type().to_string(),
                    risk_level: risk_text.to_string(),
                    plan_hash: plan.plan_hash,
                    rows_affected: 0,
                    rows_returned: 0,
                    duration_ms,
                    success: false,
                    error_message: msg.clone(),
                })?;
                Err(AppError::Biz(msg))
            }
        }
    }

    /// 统一批量保存记录（无预览直提交路径，强制签发 ExecutionPermit 并写入 sql_execution_audit）。
    pub async fn save_records_direct(
        &self,
        source_id: &str,
        object_name: &str,
        creates: Vec<std::collections::HashMap<String, serde_json::Value>>,
        updates: Vec<crate::models::RecordUpdatePayload>,
        confirmed: bool,
    ) -> Result<(), AppError> {
        if creates.is_empty() && updates.is_empty() {
            return Ok(());
        }
        let source = SourceService::new(self.storage).get_runtime_source(source_id)?;
        let environment = resolve_source_environment(&source);
        let summary_sql = format!(
            "SAVE RECORDS ON {object_name} (create={}, update={})",
            creates.len(),
            updates.len()
        );
        let permit = match authorize_mutation_execution(
            self.storage,
            &source,
            "datagrid_direct",
            object_name,
            creates.len(),
            updates.len(),
            0,
            &summary_sql,
            confirmed,
        )? {
            Ok(permit) => permit,
            Err(SqlGuardDecision::RequireConfirmation { reason, .. }) => {
                return Err(AppError::Biz(format!(
                    "PROD_CONFIRMATION_REQUIRED:{reason}"
                )));
            }
            Err(_) => return Err(AppError::Biz("批量保存被安全网关拦截。".to_string())),
        };
        let driver = self.driver_registry.get(&source.source_type)?;
        let risk_text = match permit.risk_level() {
            SqlRiskLevel::Low => "low",
            SqlRiskLevel::Medium => "medium",
            SqlRiskLevel::High => "high",
        };
        let total_rows = (creates.len() + updates.len()) as i64;
        let started = Instant::now();
        let exec_res = driver
            .save_records(&source, &permit, object_name, creates, updates)
            .await;
        let duration_ms = started.elapsed().as_millis() as i64;
        let audit_service = AuditService::new(self.storage);
        match exec_res {
            Ok(()) => {
                audit_service.record_sql_execution(&SqlExecutionAuditRecord {
                    source_id: source.id,
                    source_name: source.name,
                    environment,
                    operation_source: "datagrid_direct".to_string(),
                    raw_sql: summary_sql.clone(),
                    executed_sql: summary_sql,
                    statement_type: permit.statement_type().to_string(),
                    risk_level: risk_text.to_string(),
                    plan_hash: String::new(),
                    rows_affected: total_rows,
                    rows_returned: 0,
                    duration_ms,
                    success: true,
                    error_message: String::new(),
                })?;
                Ok(())
            }
            Err(err) => {
                let msg = err.to_string();
                audit_service.record_sql_execution(&SqlExecutionAuditRecord {
                    source_id: source.id,
                    source_name: source.name,
                    environment,
                    operation_source: "datagrid_direct".to_string(),
                    raw_sql: summary_sql.clone(),
                    executed_sql: summary_sql,
                    statement_type: permit.statement_type().to_string(),
                    risk_level: risk_text.to_string(),
                    plan_hash: String::new(),
                    rows_affected: 0,
                    rows_returned: 0,
                    duration_ms,
                    success: false,
                    error_message: msg.clone(),
                })?;
                Err(AppError::Biz(msg))
            }
        }
    }

    /// 统一删除单条记录（强制签发 ExecutionPermit 并写入 sql_execution_audit）。
    pub async fn delete_record_direct(
        &self,
        source_id: &str,
        object_name: &str,
        record_id: &str,
        confirmed: bool,
    ) -> Result<(), AppError> {
        let source = SourceService::new(self.storage).get_runtime_source(source_id)?;
        let environment = resolve_source_environment(&source);
        let summary_sql = format!("DELETE FROM {object_name} WHERE id = '{record_id}'");
        let permit = match authorize_mutation_execution(
            self.storage,
            &source,
            "datagrid_direct",
            object_name,
            0,
            0,
            1,
            &summary_sql,
            confirmed,
        )? {
            Ok(permit) => permit,
            Err(SqlGuardDecision::RequireConfirmation { reason, .. }) => {
                return Err(AppError::Biz(format!(
                    "PROD_CONFIRMATION_REQUIRED:{reason}"
                )));
            }
            Err(_) => return Err(AppError::Biz("删除记录被安全网关拦截。".to_string())),
        };
        let driver = self.driver_registry.get(&source.source_type)?;
        let risk_text = match permit.risk_level() {
            SqlRiskLevel::Low => "low",
            SqlRiskLevel::Medium => "medium",
            SqlRiskLevel::High => "high",
        };
        let started = Instant::now();
        let exec_res = driver
            .delete_record(&source, &permit, object_name, record_id)
            .await;
        let duration_ms = started.elapsed().as_millis() as i64;
        let audit_service = AuditService::new(self.storage);
        match exec_res {
            Ok(()) => {
                audit_service.record_sql_execution(&SqlExecutionAuditRecord {
                    source_id: source.id,
                    source_name: source.name,
                    environment,
                    operation_source: "datagrid_direct".to_string(),
                    raw_sql: summary_sql.clone(),
                    executed_sql: summary_sql,
                    statement_type: permit.statement_type().to_string(),
                    risk_level: risk_text.to_string(),
                    plan_hash: String::new(),
                    rows_affected: 1,
                    rows_returned: 0,
                    duration_ms,
                    success: true,
                    error_message: String::new(),
                })?;
                Ok(())
            }
            Err(err) => {
                let msg = err.to_string();
                audit_service.record_sql_execution(&SqlExecutionAuditRecord {
                    source_id: source.id,
                    source_name: source.name,
                    environment,
                    operation_source: "datagrid_direct".to_string(),
                    raw_sql: summary_sql.clone(),
                    executed_sql: summary_sql,
                    statement_type: permit.statement_type().to_string(),
                    risk_level: risk_text.to_string(),
                    plan_hash: String::new(),
                    rows_affected: 0,
                    rows_returned: 0,
                    duration_ms,
                    success: false,
                    error_message: msg.clone(),
                })?;
                Err(AppError::Biz(msg))
            }
        }
    }

    /// 统一批量保存（含删除，单事务；强制签发 ExecutionPermit 并写入 sql_execution_audit）。
    pub async fn save_records_with_deletes_direct(
        &self,
        source_id: &str,
        object_name: &str,
        creates: Vec<std::collections::HashMap<String, serde_json::Value>>,
        updates: Vec<crate::models::RecordUpdatePayload>,
        deletes: Vec<String>,
        confirmed: bool,
    ) -> Result<MutationExecutionResult, AppError> {
        if creates.is_empty() && updates.is_empty() && deletes.is_empty() {
            return Ok(MutationExecutionResult {
                create_count: 0,
                update_count: 0,
                delete_count: 0,
                items: Vec::new(),
            });
        }
        let source = SourceService::new(self.storage).get_runtime_source(source_id)?;
        let environment = resolve_source_environment(&source);
        let summary_sql = format!(
            "BATCH MUTATION ON {object_name} (create={}, update={}, delete={})",
            creates.len(),
            updates.len(),
            deletes.len()
        );
        let permit = match authorize_mutation_execution(
            self.storage,
            &source,
            "datagrid_direct",
            object_name,
            creates.len(),
            updates.len(),
            deletes.len(),
            &summary_sql,
            confirmed,
        )? {
            Ok(permit) => permit,
            Err(SqlGuardDecision::RequireConfirmation { reason, .. }) => {
                return Err(AppError::Biz(format!(
                    "PROD_CONFIRMATION_REQUIRED:{reason}"
                )));
            }
            Err(_) => return Err(AppError::Biz("批量保存被安全网关拦截。".to_string())),
        };
        let driver = self.driver_registry.get(&source.source_type)?;
        let risk_text = match permit.risk_level() {
            SqlRiskLevel::Low => "low",
            SqlRiskLevel::Medium => "medium",
            SqlRiskLevel::High => "high",
        };
        let started = Instant::now();
        let exec_res = driver
            .save_records_with_deletes(&source, &permit, object_name, creates, updates, deletes)
            .await;
        let duration_ms = started.elapsed().as_millis() as i64;
        let audit_service = AuditService::new(self.storage);
        match exec_res {
            Ok(result) => {
                let total_affected = result
                    .items
                    .iter()
                    .map(|item| i64::try_from(item.rows_affected).unwrap_or(0))
                    .sum::<i64>();
                let executed_sql = result
                    .items
                    .iter()
                    .map(|item| item.preview_sql.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                let all_success = result.items.iter().all(|item| item.success);
                audit_service.record_sql_execution(&SqlExecutionAuditRecord {
                    source_id: source.id,
                    source_name: source.name,
                    environment,
                    operation_source: "datagrid_direct".to_string(),
                    raw_sql: summary_sql,
                    executed_sql,
                    statement_type: permit.statement_type().to_string(),
                    risk_level: risk_text.to_string(),
                    plan_hash: String::new(),
                    rows_affected: total_affected,
                    rows_returned: 0,
                    duration_ms,
                    success: all_success,
                    error_message: String::new(),
                })?;
                Ok(result)
            }
            Err(err) => {
                let msg = err.to_string();
                audit_service.record_sql_execution(&SqlExecutionAuditRecord {
                    source_id: source.id,
                    source_name: source.name,
                    environment,
                    operation_source: "datagrid_direct".to_string(),
                    raw_sql: summary_sql.clone(),
                    executed_sql: summary_sql,
                    statement_type: permit.statement_type().to_string(),
                    risk_level: risk_text.to_string(),
                    plan_hash: String::new(),
                    rows_affected: 0,
                    rows_returned: 0,
                    duration_ms,
                    success: false,
                    error_message: msg.clone(),
                })?;
                Err(AppError::Biz(msg))
            }
        }
    }
}
