use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::drivers::TransactionMode;
use crate::error::AppError;
use crate::models::SalesforceSource;
use crate::services::audit_service::AuditService;
use crate::storage::audit_repo::SqlExecutionAuditRecord;
use crate::storage::Storage;

/// SQL 安全检查风险等级。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SqlRiskLevel {
    /// 低风险（如只读查询）。
    Low,
    /// 中风险（如带 WHERE 的单表写操作）。
    Medium,
    /// 高风险（如 DROP/TRUNCATE/ALTER、无 WHERE 删改或生产环境写操作）。
    High,
}

/// SQL 安全网关判定结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "camelCase")]
pub enum SqlGuardDecision {
    /// 允许直接执行。
    Allow {
        statement_type: String,
        risk_level: SqlRiskLevel,
    },
    /// 硬拦截（如只读数据源禁止写操作）。
    Deny {
        statement_type: String,
        reason: String,
    },
    /// 高危操作：需要前端弹窗由用户显式二次确认后才允许执行。
    RequireConfirmation {
        statement_type: String,
        risk_level: SqlRiskLevel,
        reason: String,
    },
}

/// SQL 安全检查上下文。
#[derive(Debug, Clone)]
pub struct SqlGuardContext {
    /// 数据源环境（如 default / staging / prod）。
    pub environment: String,
    /// 是否只读数据源。
    pub read_only: bool,
    /// 用户是否已完成高危二次确认。
    pub confirmed: bool,
}

/// 不可伪造的执行授权凭证：字段私有，仅能由 `sql_guard` 在校验通过后签发。
/// 用于在编译期强制所有写操作与控制台 SQL 执行必须先经过统一安全网关。
#[derive(Debug, Clone)]
pub struct ExecutionPermit {
    /// 获准执行的数据源 ID。
    source_id: String,
    /// 获准执行的语句/操作类型。
    statement_type: String,
    /// 安全评估风险等级。
    risk_level: SqlRiskLevel,
    /// 是否已显式完成高危二次确认。
    confirmed: bool,
}

impl ExecutionPermit {
    /// 返回获准执行的数据源 ID。
    pub fn source_id(&self) -> &str {
        &self.source_id
    }

    /// 返回获准执行的语句/操作类型。
    pub fn statement_type(&self) -> &str {
        &self.statement_type
    }

    /// 返回安全评估风险等级。
    pub fn risk_level(&self) -> &SqlRiskLevel {
        &self.risk_level
    }

    /// 返回是否已完成高危二次确认。
    pub fn is_confirmed(&self) -> bool {
        self.confirmed
    }
}

/// 统一结构化变更安全评估（供 DataGrid 两阶段提交与直提交路径共享）。
pub fn evaluate_mutation_safety(
    object_name: &str,
    create_count: usize,
    update_count: usize,
    delete_count: usize,
    ctx: &SqlGuardContext,
) -> SqlGuardDecision {
    let statement_type = if delete_count > 0 && create_count == 0 && update_count == 0 {
        "DELETE".to_string()
    } else if create_count > 0 && update_count == 0 && delete_count == 0 {
        "INSERT".to_string()
    } else if update_count > 0 && create_count == 0 && delete_count == 0 {
        "UPDATE".to_string()
    } else {
        "BATCH_MUTATION".to_string()
    };

    if ctx.read_only {
        return SqlGuardDecision::Deny {
            statement_type,
            reason: "当前数据源已锁定为只读保护模式，禁止执行任何新增、更新、删除或 DDL 操作。"
                .to_string(),
        };
    }

    if ctx.environment.trim().eq_ignore_ascii_case("prod") && !ctx.confirmed {
        return SqlGuardDecision::RequireConfirmation {
            statement_type,
            risk_level: SqlRiskLevel::High,
            reason: format!(
                "当前处于生产环境（prod），即将对 `{object_name}` 执行变更（新增 {create_count} / 更新 {update_count} / 删除 {delete_count}），需要显式二次确认。"
            ),
        };
    }

    let risk_level = if ctx.environment.trim().eq_ignore_ascii_case("prod") || delete_count > 0 {
        SqlRiskLevel::High
    } else {
        SqlRiskLevel::Medium
    };
    SqlGuardDecision::Allow {
        statement_type,
        risk_level,
    }
}

/// 统一授权结构化数据变更：通过时签发 `ExecutionPermit`，拦截时落审计并返回错误。
pub fn authorize_mutation_execution(
    storage: &Storage,
    source: &SalesforceSource,
    operation_source: &str,
    object_name: &str,
    create_count: usize,
    update_count: usize,
    delete_count: usize,
    summary_sql: &str,
    confirmed: bool,
) -> Result<Result<ExecutionPermit, SqlGuardDecision>, AppError> {
    let environment = resolve_source_environment(source);
    let read_only = resolve_source_read_only(source);
    let decision = evaluate_mutation_safety(
        object_name,
        create_count,
        update_count,
        delete_count,
        &SqlGuardContext {
            environment: environment.clone(),
            read_only,
            confirmed,
        },
    );
    finalize_authorization(
        storage,
        source,
        operation_source,
        summary_sql,
        environment,
        confirmed,
        decision,
    )
}

/// 统一授权原始 SQL/SOQL 执行：通过时签发 `ExecutionPermit`，拦截时落审计并返回错误。
pub fn authorize_sql_execution(
    storage: &Storage,
    source: &SalesforceSource,
    operation_source: &str,
    raw_sql: &str,
    sql_to_check: &str,
    confirmed: bool,
) -> Result<Result<ExecutionPermit, SqlGuardDecision>, AppError> {
    let environment = resolve_source_environment(source);
    let read_only = resolve_source_read_only(source);
    let decision = evaluate_sql_safety(
        sql_to_check,
        &SqlGuardContext {
            environment: environment.clone(),
            read_only,
            confirmed,
        },
    );
    finalize_authorization(
        storage,
        source,
        operation_source,
        raw_sql,
        environment,
        confirmed,
        decision,
    )
}

/// 统一处理网关判定结果：Deny 强制写入审计并返回 Err；RequireConfirmation 原样透传；Allow 签发 Permit。
fn finalize_authorization(
    storage: &Storage,
    source: &SalesforceSource,
    operation_source: &str,
    audit_raw_sql: &str,
    environment: String,
    confirmed: bool,
    decision: SqlGuardDecision,
) -> Result<Result<ExecutionPermit, SqlGuardDecision>, AppError> {
    match decision {
        SqlGuardDecision::Deny {
            statement_type,
            reason,
        } => {
            // 行内注释：安全拦截必须可靠写入 sql_execution_audit，禁止静默吞错。
            AuditService::new(storage).record_sql_execution(&SqlExecutionAuditRecord {
                source_id: source.id.clone(),
                source_name: source.name.clone(),
                environment,
                operation_source: operation_source.to_string(),
                raw_sql: audit_raw_sql.to_string(),
                executed_sql: String::new(),
                statement_type,
                risk_level: "blocked".to_string(),
                plan_hash: String::new(),
                rows_affected: 0,
                rows_returned: 0,
                duration_ms: 0,
                success: false,
                error_message: reason.clone(),
            })?;
            Err(AppError::Biz(reason))
        }
        confirm @ SqlGuardDecision::RequireConfirmation { .. } => Ok(Err(confirm)),
        SqlGuardDecision::Allow {
            statement_type,
            risk_level,
        } => Ok(Ok(ExecutionPermit {
            source_id: source.id.clone(),
            statement_type,
            risk_level,
            confirmed,
        })),
    }
}

/// 从数据源配置解析是否开启了只读保护模式（兼容布尔与字符串形态）。
pub fn resolve_source_read_only(source: &SalesforceSource) -> bool {
    match source.config_json.get("readOnly") {
        Some(Value::Bool(flag)) => *flag,
        Some(Value::String(text)) => matches!(
            text.trim().to_ascii_lowercase().as_str(),
            "true" | "1" | "yes" | "on"
        ),
        Some(Value::Number(num)) => num.as_i64().unwrap_or(0) != 0,
        _ => false,
    }
}

/// 从数据源配置解析归一化后的环境标识（prod / staging / default）。
pub fn resolve_source_environment(source: &SalesforceSource) -> String {
    let raw = source
        .config_json
        .get("environment")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .trim()
        .to_ascii_lowercase();
    match raw.as_str() {
        "prod" => "prod".to_string(),
        "staging" => "staging".to_string(),
        _ => "default".to_string(),
    }
}

/// 从数据源配置解析默认事务模式（auto / manual / smart）。
pub fn resolve_source_transaction_mode(source: &SalesforceSource) -> TransactionMode {
    let raw = source
        .config_json
        .get("transactionMode")
        .and_then(Value::as_str)
        .unwrap_or("auto");
    TransactionMode::from_str_lossy(raw)
}

/// 统一写操作只读门禁：若数据源已锁定只读，可靠写入审计日志并硬拦截。
pub fn ensure_source_writable(
    storage: &Storage,
    source: &SalesforceSource,
    operation_source: &str,
    statement_type: &str,
    summary_sql: &str,
) -> Result<(), AppError> {
    if !resolve_source_read_only(source) {
        return Ok(());
    }
    let environment = resolve_source_environment(source);
    let reason = "当前数据源已锁定为只读保护模式，禁止执行任何新增、更新、删除或 DDL 操作。";
    // 行内注释：只读拦截必须可靠写入 sql_execution_audit，禁止静默吞错。
    AuditService::new(storage).record_sql_execution(&SqlExecutionAuditRecord {
        source_id: source.id.clone(),
        source_name: source.name.clone(),
        environment,
        operation_source: operation_source.to_string(),
        raw_sql: summary_sql.to_string(),
        executed_sql: String::new(),
        statement_type: statement_type.to_string(),
        risk_level: "blocked".to_string(),
        plan_hash: String::new(),
        rows_affected: 0,
        rows_returned: 0,
        duration_ms: 0,
        success: false,
        error_message: reason.to_string(),
    })?;
    Err(AppError::Biz(reason.to_string()))
}

/// 检查 SQL/SOQL 语句安全性，防止只读源写入、多语句绕过、注释混淆与无保护高危操作。
pub fn evaluate_sql_safety(sql: &str, ctx: &SqlGuardContext) -> SqlGuardDecision {
    let statements = split_statements_lexer_aware(sql);
    if statements.is_empty() {
        return SqlGuardDecision::Deny {
            statement_type: "EMPTY".to_string(),
            reason: "SQL 语句不能为空".to_string(),
        };
    }

    let mut strictest = SqlGuardDecision::Allow {
        statement_type: "SELECT".to_string(),
        risk_level: SqlRiskLevel::Low,
    };
    let mut has_seen = false;

    for stmt in statements {
        let decision = evaluate_single_statement(&stmt, ctx);
        if !has_seen {
            strictest = decision;
            has_seen = true;
            continue;
        }
        strictest = pick_stricter_decision(strictest, decision);
        if matches!(strictest, SqlGuardDecision::Deny { .. }) {
            return strictest;
        }
    }

    strictest
}

/// 比较两条判定结果，返回风险更高/限制更严格的一条（Deny > RequireConfirmation > Allow(High/Medium/Low)）。
fn pick_stricter_decision(a: SqlGuardDecision, b: SqlGuardDecision) -> SqlGuardDecision {
    let rank = |d: &SqlGuardDecision| match d {
        SqlGuardDecision::Deny { .. } => 100,
        SqlGuardDecision::RequireConfirmation { .. } => 50,
        SqlGuardDecision::Allow { risk_level, .. } => match risk_level {
            SqlRiskLevel::High => 30,
            SqlRiskLevel::Medium => 20,
            SqlRiskLevel::Low => 10,
        },
    };
    if rank(&b) > rank(&a) {
        b
    } else {
        a
    }
}

/// 评估单条 SQL/SOQL 语句的安全性。
fn evaluate_single_statement(tokens: &[String], ctx: &SqlGuardContext) -> SqlGuardDecision {
    let Some(first) = tokens.first() else {
        return SqlGuardDecision::Deny {
            statement_type: "EMPTY".to_string(),
            reason: "SQL 语句不能为空".to_string(),
        };
    };
    if tokens
        .iter()
        .any(|tok| tok == "__MYSQL_CONDITIONAL_COMMENT__")
    {
        return SqlGuardDecision::Deny {
            statement_type: "CONDITIONAL_COMMENT".to_string(),
            reason: "检测到 MySQL 可执行条件注释语法 `/*! ... */`，安全网关已拒绝执行。"
                .to_string(),
        };
    }
    let statement_type = first.clone();
    let is_read_only = is_strictly_read_only_tokens(tokens);

    if ctx.read_only && !is_read_only {
        return SqlGuardDecision::Deny {
            statement_type,
            reason: "当前数据源已锁定为只读保护模式，禁止执行任何写入或 DDL 语句。".to_string(),
        };
    }

    if is_read_only {
        return SqlGuardDecision::Allow {
            statement_type,
            risk_level: SqlRiskLevel::Low,
        };
    }

    // 检查高危 DDL 与权限变更语句。
    if matches!(
        statement_type.as_str(),
        "DROP" | "TRUNCATE" | "ALTER" | "RENAME" | "GRANT" | "REVOKE"
    ) {
        if ctx.confirmed {
            return SqlGuardDecision::Allow {
                statement_type,
                risk_level: SqlRiskLevel::High,
            };
        }
        return SqlGuardDecision::RequireConfirmation {
            statement_type: statement_type.clone(),
            risk_level: SqlRiskLevel::High,
            reason: format!("检测到高危结构/权限变更语句 `{statement_type}`，请确认后再执行。"),
        };
    }

    // 检查无 WHERE 条件的 UPDATE / DELETE（基于词法 token，防止注释或字符串内伪造 WHERE 绕过）。
    if matches!(statement_type.as_str(), "UPDATE" | "DELETE")
        && !tokens.iter().any(|tok| tok == "WHERE")
    {
        if ctx.confirmed {
            return SqlGuardDecision::Allow {
                statement_type,
                risk_level: SqlRiskLevel::High,
            };
        }
        return SqlGuardDecision::RequireConfirmation {
            statement_type: statement_type.clone(),
            risk_level: SqlRiskLevel::High,
            reason: format!(
                "检测到无 WHERE 条件的 `{statement_type}` 全表变更语句，请确认后再执行。"
            ),
        };
    }

    // 生产环境任意非只读操作均需二次确认。
    if ctx.environment.trim().eq_ignore_ascii_case("prod") && !ctx.confirmed {
        return SqlGuardDecision::RequireConfirmation {
            statement_type,
            risk_level: SqlRiskLevel::High,
            reason: "当前处于生产环境（prod），执行写操作前需要二次确认。".to_string(),
        };
    }

    SqlGuardDecision::Allow {
        statement_type,
        risk_level: SqlRiskLevel::Medium,
    }
}

/// 严格白名单判定 token 序列是否为真正只读语句（拒绝写 CTE、OUTFILE、FOR UPDATE、EXPLAIN ANALYZE 写操作等）。
fn is_strictly_read_only_tokens(tokens: &[String]) -> bool {
    let Some(first) = tokens.first() else {
        return false;
    };
    let contains_pair =
        |a: &str, b: &str| tokens.windows(2).any(|pair| pair[0] == a && pair[1] == b);
    let contains_mutating_keyword = tokens.iter().any(|tok| {
        matches!(
            tok.as_str(),
            "INSERT"
                | "UPDATE"
                | "DELETE"
                | "REPLACE"
                | "MERGE"
                | "CREATE"
                | "DROP"
                | "ALTER"
                | "TRUNCATE"
                | "RENAME"
                | "GRANT"
                | "REVOKE"
                | "LOCK"
                | "UNLOCK"
                | "CALL"
                | "LOAD"
        )
    });

    match first.as_str() {
        "SHOW" | "DESCRIBE" | "DESC" => true,
        "SELECT" => {
            if contains_pair("INTO", "OUTFILE")
                || contains_pair("INTO", "DUMPFILE")
                || contains_pair("FOR", "UPDATE")
                || contains_pair("FOR", "SHARE")
                || contains_pair("LOCK", "IN")
            {
                return false;
            }
            true
        }
        "WITH" => {
            if contains_mutating_keyword
                || contains_pair("INTO", "OUTFILE")
                || contains_pair("INTO", "DUMPFILE")
                || contains_pair("FOR", "UPDATE")
            {
                return false;
            }
            tokens.iter().any(|tok| tok == "SELECT")
        }
        "EXPLAIN" => {
            // 行内注释：EXPLAIN ANALYZE 在 MySQL 中会实际执行目标语句，若含写关键字则按非只读处理。
            if tokens.get(1).is_some_and(|tok| tok == "ANALYZE") && contains_mutating_keyword {
                return false;
            }
            !contains_mutating_keyword
        }
        _ => false,
    }
}

/// 词法感知地拆分 SQL 语句并提取每条语句的大写关键字/标识符 token 列表。
/// 跳过 `--`、`#`、`/* ... */` 注释以及单引号/双引号/反引号包裹的字面量内容。
fn split_statements_lexer_aware(input: &str) -> Vec<Vec<String>> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut statements: Vec<Vec<String>> = Vec::new();
    let mut current: Vec<String> = Vec::new();

    while i < len {
        let b = bytes[i];
        // 空白跳过。
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // 单行注释 `--`。
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // MySQL 单行注释 `#`。
        if b == b'#' {
            i += 1;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // 多行注释 `/* ... */`：MySQL 条件注释 `/*! ... */` 会被服务端实际执行，按高危语法插入哨兵 token 触发拦截。
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            if i + 2 < len && bytes[i + 2] == b'!' {
                current.push("__MYSQL_CONDITIONAL_COMMENT__".to_string());
                i += 3;
                while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i = if i + 1 < len { i + 2 } else { len };
                continue;
            }
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = if i + 1 < len { i + 2 } else { len };
            continue;
        }
        // 字符串或标识符引号，内容不参与关键字判定（防止字符串内出现 WHERE / DELETE 等干扰）。
        if b == b'\'' || b == b'"' || b == b'`' {
            let quote = b;
            i += 1;
            while i < len {
                let ch = bytes[i];
                if ch == b'\\' && quote != b'`' {
                    i = (i + 2).min(len);
                    continue;
                }
                if ch == quote {
                    if i + 1 < len && bytes[i + 1] == quote {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        // 语句分隔符 `;`。
        if b == b';' {
            if !current.is_empty() {
                statements.push(std::mem::take(&mut current));
            }
            i += 1;
            continue;
        }
        // 标识符 / SQL 关键字。
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            i += 1;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            current.push(input[start..i].to_ascii_uppercase());
            continue;
        }
        i += 1;
    }

    if !current.is_empty() {
        statements.push(current);
    }
    statements
}

#[cfg(test)]
mod tests {
    use super::{evaluate_sql_safety, SqlGuardContext, SqlGuardDecision, SqlRiskLevel};

    #[test]
    fn denies_write_statements_on_readonly_source() {
        let decision = evaluate_sql_safety(
            "DELETE FROM users WHERE id = 1",
            &SqlGuardContext {
                environment: "dev".into(),
                read_only: true,
                confirmed: true,
            },
        );
        assert!(matches!(decision, SqlGuardDecision::Deny { .. }));
    }

    #[test]
    fn denies_hash_comment_and_multi_statement_bypass_on_readonly_source() {
        let decision = evaluate_sql_safety(
            "# harmless comment\nSELECT 1; DELETE FROM users WHERE id = 1;",
            &SqlGuardContext {
                environment: "dev".into(),
                read_only: true,
                confirmed: true,
            },
        );
        assert!(matches!(decision, SqlGuardDecision::Deny { .. }));
    }

    #[test]
    fn denies_mutating_cte_and_outfile_on_readonly_source() {
        let cte = evaluate_sql_safety(
            "WITH x AS (SELECT 1) DELETE FROM users WHERE id = 1",
            &SqlGuardContext {
                environment: "dev".into(),
                read_only: true,
                confirmed: true,
            },
        );
        assert!(matches!(cte, SqlGuardDecision::Deny { .. }));

        let outfile = evaluate_sql_safety(
            "SELECT * FROM users INTO OUTFILE '/tmp/dump.csv'",
            &SqlGuardContext {
                environment: "dev".into(),
                read_only: true,
                confirmed: true,
            },
        );
        assert!(matches!(outfile, SqlGuardDecision::Deny { .. }));
    }

    #[test]
    fn requires_confirmation_for_update_without_real_where() {
        let decision = evaluate_sql_safety(
            "/* comment */ UPDATE users SET name = 'WHERE' /* WHERE 1=1 */",
            &SqlGuardContext {
                environment: "dev".into(),
                read_only: false,
                confirmed: false,
            },
        );
        assert!(matches!(
            decision,
            SqlGuardDecision::RequireConfirmation {
                risk_level: SqlRiskLevel::High,
                ..
            }
        ));
    }

    #[test]
    fn allows_select_on_readonly_prod_source() {
        let decision = evaluate_sql_safety(
            "SELECT id, name FROM users LIMIT 10",
            &SqlGuardContext {
                environment: "prod".into(),
                read_only: true,
                confirmed: false,
            },
        );
        assert_eq!(
            decision,
            SqlGuardDecision::Allow {
                statement_type: "SELECT".into(),
                risk_level: SqlRiskLevel::Low,
            }
        );
    }

    #[test]
    fn allows_safe_cte_select_on_readonly_source() {
        let decision = evaluate_sql_safety(
            "WITH recent AS (SELECT id FROM users LIMIT 5) SELECT * FROM recent",
            &SqlGuardContext {
                environment: "prod".into(),
                read_only: true,
                confirmed: false,
            },
        );
        assert!(matches!(
            decision,
            SqlGuardDecision::Allow {
                risk_level: SqlRiskLevel::Low,
                ..
            }
        ));
    }

    #[test]
    fn mutation_guard_requires_confirmation_in_prod_unless_confirmed() {
        let needs_confirm = super::evaluate_mutation_safety(
            "orders",
            1,
            0,
            0,
            &SqlGuardContext {
                environment: "prod".into(),
                read_only: false,
                confirmed: false,
            },
        );
        assert!(matches!(
            needs_confirm,
            SqlGuardDecision::RequireConfirmation {
                risk_level: SqlRiskLevel::High,
                ..
            }
        ));

        let allowed = super::evaluate_mutation_safety(
            "orders",
            1,
            0,
            0,
            &SqlGuardContext {
                environment: "prod".into(),
                read_only: false,
                confirmed: true,
            },
        );
        assert!(matches!(
            allowed,
            SqlGuardDecision::Allow {
                risk_level: SqlRiskLevel::High,
                ..
            }
        ));
    }

    #[test]
    fn mutation_guard_denies_readonly_even_when_confirmed() {
        let denied = super::evaluate_mutation_safety(
            "orders",
            0,
            1,
            0,
            &SqlGuardContext {
                environment: "prod".into(),
                read_only: true,
                confirmed: true,
            },
        );
        assert!(matches!(denied, SqlGuardDecision::Deny { .. }));
    }

    #[test]
    fn denies_mysql_conditional_comment_execution() {
        let decision = evaluate_sql_safety(
            "/*!50000 DELETE FROM users */",
            &SqlGuardContext {
                environment: "dev".into(),
                read_only: false,
                confirmed: true,
            },
        );
        assert!(matches!(decision, SqlGuardDecision::Deny { .. }));

        let inline = evaluate_sql_safety(
            "SELECT 1 /*!50000 INTO OUTFILE '/tmp/pwn.csv' */",
            &SqlGuardContext {
                environment: "prod".into(),
                read_only: true,
                confirmed: false,
            },
        );
        assert!(matches!(inline, SqlGuardDecision::Deny { .. }));
    }
}
