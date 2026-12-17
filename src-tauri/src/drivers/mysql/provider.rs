use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::{NaiveDate, NaiveDateTime, NaiveTime};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::mysql::types::{MySqlTime, MySqlTimeSign};
use sqlx::mysql::{MySqlPool, MySqlPoolOptions, MySqlRow};
use sqlx::{types::Json, Column, MySql, QueryBuilder, Row, TypeInfo};

use crate::drivers::connection_manager::ConnectionManager;
use crate::drivers::TransactionMode;
use crate::error::AppError;
use crate::models::{
    CurrentUserContext, DatabaseCollation, DatabaseEvent, DatabaseRoutine, DatabaseTrigger,
    DatabaseUser, MutationExecutionItem, MutationExecutionResult, MutationPreviewSqlItem,
    ObjectDdl, ObjectDescribe, ObjectField, QueryResult, QueryResultEditMeta, RecordUpdatePayload,
    SalesforceObject, SalesforceSource,
};

/// MySQL 数据源连接配置（来自 source.config_json）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MySqlSourceConfig {
    /// 数据库主机地址。
    pub host: String,
    /// 数据库端口，默认 3306。
    #[serde(default = "default_mysql_port")]
    pub port: u16,
    /// 目标数据库（schema）名称。
    pub database: String,
    /// 用户名。
    pub username: String,
    /// 密码。
    #[serde(default)]
    pub password: String,
    /// 连接字符集，默认 utf8mb4。
    #[serde(default = "default_mysql_charset")]
    pub charset: String,
    /// SSL 模式（disable/preferred/required，M2 先保留字段）。
    #[serde(default)]
    pub ssl_mode: Option<String>,
    /// 主键字段名覆盖（未配置时自动读取信息架构）。
    #[serde(default)]
    pub primary_key: Option<String>,
    /// 直接连接串（配置时优先于 host/port 拼接）。
    #[serde(default)]
    pub url: Option<String>,
}

/// MySQL 默认端口。
fn default_mysql_port() -> u16 {
    3306
}

/// MySQL 默认字符集。
fn default_mysql_charset() -> String {
    "utf8mb4".to_string()
}

/// MySQL 字段写入能力：从 information_schema 元数据推导前后端一致的创建/更新权限。
#[derive(Debug, Clone, PartialEq, Eq)]
struct MysqlFieldWriteCapability {
    /// 创建记录时是否允许显式写入该列。
    createable: bool,
    /// 更新记录时是否允许显式写入该列。
    updateable: bool,
    /// 创建记录时数据库是否会自动给出默认值。
    defaulted_on_create: bool,
    /// 是否为主键列。
    is_primary_key: bool,
    /// 是否为自增列。
    is_auto_increment: bool,
    /// 是否为生成列。
    is_generated: bool,
    /// 创建时只读原因（为空表示可创建写入）。
    create_readonly_reason: Option<String>,
    /// 更新时只读原因（为空表示可更新写入）。
    update_readonly_reason: Option<String>,
}

/// 基于 MySQL column_key/extra/default 推导字段写入能力。
fn infer_mysql_field_write_capability(
    column_key: &str,
    extra: &str,
    column_default: Option<&str>,
) -> MysqlFieldWriteCapability {
    let normalized_column_key = column_key.trim().to_uppercase();
    let normalized_extra = extra.trim().to_lowercase();
    let is_primary_key = normalized_column_key == "PRI";
    let is_auto_increment = normalized_extra.contains("auto_increment");
    let is_generated = normalized_extra.contains("generated");
    let defaulted_on_create = column_default.is_some() || is_auto_increment || is_generated;

    let create_readonly_reason = if is_generated {
        Some("是生成列，值由数据库表达式维护。".to_string())
    } else if is_auto_increment {
        Some("是自增列，创建时由 MySQL 自动生成。".to_string())
    } else {
        None
    };
    // 仅生成列与自增列禁止更新；普通主键列允许编辑，提交时按基线原始主键值定位行。
    let update_readonly_reason = if is_generated {
        Some("是生成列，值由数据库表达式维护。".to_string())
    } else if is_auto_increment {
        Some("是自增列，更新时不可手工改写。".to_string())
    } else {
        None
    };

    MysqlFieldWriteCapability {
        createable: create_readonly_reason.is_none(),
        updateable: update_readonly_reason.is_none(),
        defaulted_on_create,
        is_primary_key,
        is_auto_increment,
        is_generated,
        create_readonly_reason,
        update_readonly_reason,
    }
}

/// MySQL Provider：提供表/字段/查询/CRUD/事务能力，并通过 ConnectionManager 复用连接池。
pub struct MySqlProvider {
    /// 可选连接池管理器：存在时按 source_id + 配置指纹复用 MySqlPool。
    connection_manager: Option<Arc<ConnectionManager>>,
}

/// 构建 MySQL 新增日志 SQL：与真实执行共用主键解析和字段归一化逻辑。
pub async fn preview_create_record_sql(
    source: &SalesforceSource,
    object_name: &str,
    values: HashMap<String, Value>,
) -> Result<String, AppError> {
    let (safe_table, primary_key) = resolve_table_and_primary_key(source, object_name).await?;
    let normalized_values = normalize_create_values(values, &primary_key);
    build_insert_preview_sql(&safe_table, normalized_values)
}

/// 构建 MySQL 批量保存+删除结构化预览：供前端提交前预览与系统日志复用。
pub async fn preview_save_records_with_deletes_items(
    source: &SalesforceSource,
    object_name: &str,
    creates: Vec<HashMap<String, Value>>,
    updates: Vec<RecordUpdatePayload>,
    deletes: Vec<String>,
) -> Result<Vec<MutationPreviewSqlItem>, AppError> {
    let (safe_table, primary_key) = resolve_table_and_primary_key(source, object_name).await?;
    let mut items: Vec<MutationPreviewSqlItem> =
        Vec::with_capacity(creates.len() + updates.len() + deletes.len());

    // 新增记录逐条展开，保持与真实执行顺序一致。
    for (index, item) in creates.into_iter().enumerate() {
        let normalized_values = normalize_create_values(item, &primary_key);
        let sql = build_insert_preview_sql(&safe_table, normalized_values)?;
        items.push(MutationPreviewSqlItem {
            op: "create".to_string(),
            operation_index: index,
            preview_sql: sql,
        });
    }

    // 更新记录逐条展开；没有可更新字段时显式标记为未执行 SQL。
    for (index, item) in updates.into_iter().enumerate() {
        let normalized_values = normalize_update_values(item.values, &primary_key);
        let preview_sql = if let Some(sql) = build_update_preview_sql(
            &safe_table,
            &primary_key,
            &item.record_id,
            normalized_values,
        )? {
            sql
        } else {
            "-- SQL 未执行：没有可更新字段。".to_string()
        };
        items.push(MutationPreviewSqlItem {
            op: "update".to_string(),
            operation_index: index,
            preview_sql,
        });
    }

    // 删除记录逐条展开，便于定位回滚前的操作明细。
    for (index, record_id) in deletes.into_iter().enumerate() {
        items.push(MutationPreviewSqlItem {
            op: "delete".to_string(),
            operation_index: index,
            preview_sql: build_delete_preview_sql(&safe_table, &primary_key, &record_id),
        });
    }

    Ok(items)
}

/// 构建 MySQL 更新日志 SQL：与真实执行共用主键解析和字段归一化逻辑。
pub async fn preview_update_record_sql(
    source: &SalesforceSource,
    object_name: &str,
    record_id: &str,
    values: HashMap<String, Value>,
) -> Result<String, AppError> {
    let (safe_table, primary_key) = resolve_table_and_primary_key(source, object_name).await?;
    let normalized_values = normalize_update_values(values, &primary_key);
    if let Some(sql) =
        build_update_preview_sql(&safe_table, &primary_key, record_id, normalized_values)?
    {
        Ok(sql)
    } else {
        Ok("-- SQL 未执行：没有可更新字段。".to_string())
    }
}

/// 构建 MySQL 删除日志 SQL：与真实执行共用主键解析逻辑。
pub async fn preview_delete_record_sql(
    source: &SalesforceSource,
    object_name: &str,
    record_id: &str,
) -> Result<String, AppError> {
    let (safe_table, primary_key) = resolve_table_and_primary_key(source, object_name).await?;
    Ok(build_delete_preview_sql(
        &safe_table,
        &primary_key,
        record_id,
    ))
}

impl MySqlProvider {
    /// 创建无连接池缓存的独立 MySQL Provider 实例。
    pub fn new() -> Self {
        Self {
            connection_manager: None,
        }
    }

    /// 创建接入 ConnectionManager 连接池复用的 MySQL Provider 实例。
    pub fn with_connection_manager(connection_manager: Arc<ConnectionManager>) -> Self {
        Self {
            connection_manager: Some(connection_manager),
        }
    }

    /// 获取或复用 MySQL 连接池（仅对已持久化且拥有 source_id 的数据源启用缓存）。
    /// 当数据源开启只读保护模式时，在物理连接建立阶段下发 `SET SESSION TRANSACTION READ ONLY;` 作为引擎级兜底。
    pub(crate) async fn acquire_pool(
        &self,
        source: &SalesforceSource,
        config: &MySqlSourceConfig,
    ) -> Result<MySqlPool, AppError> {
        let read_only = crate::services::sql_guard::resolve_source_read_only(source);
        let source_id = source.id.trim();
        if !source_id.is_empty() {
            if let Some(manager) = &self.connection_manager {
                // 行内注释：将 read_only 纳入配置指纹，确保切换只读锁后必定重建连接池，不复用旧读写连接。
                let fingerprint = format!("{}|ro={read_only}", config.to_connection_url());
                let config_hash = ConnectionManager::compute_config_hash(&fingerprint);
                if let Some(cached) = manager.get_mysql_pool(source_id, config_hash).await {
                    return Ok(cached);
                }
                let pool = build_mysql_pool(config, read_only).await?;
                manager
                    .put_mysql_pool(source_id, config_hash, pool.clone())
                    .await;
                return Ok(pool);
            }
        }
        build_mysql_pool(config, read_only).await
    }

    /// 测试数据源连接可用性。
    pub async fn test_connection(&self, source: &SalesforceSource) -> Result<(), AppError> {
        let config = MySqlSourceConfig::from_source(source)?;
        let read_only = crate::services::sql_guard::resolve_source_read_only(source);
        let pool = build_mysql_pool(&config, read_only).await?;
        sqlx::query("SELECT 1")
            .execute(&pool)
            .await
            .map_err(|error| AppError::Db(format!("MySQL 连接测试失败: {error}")))?;
        Ok(())
    }

    /// 读取表列表并映射为统一对象结构。
    pub async fn list_objects(
        &self,
        source: &SalesforceSource,
    ) -> Result<Vec<SalesforceObject>, AppError> {
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;

        let rows = sqlx::query(
            r#"
            SELECT table_name, table_comment
            FROM information_schema.tables
            WHERE table_schema = ? AND table_type = 'BASE TABLE'
            ORDER BY table_name ASC
            "#,
        )
        .bind(&config.database)
        .fetch_all(&pool)
        .await
        .map_err(|error| AppError::Db(format!("读取 MySQL 表列表失败: {error}")))?;

        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let table_name = decode_row_string(&row, 0usize, "表名")?;
            let table_comment = decode_optional_row_string(&row, 1usize)
                .and_then(|comment| (!comment.trim().is_empty()).then_some(comment));
            items.push(SalesforceObject {
                name: table_name.clone(),
                label: table_name,
                comment: table_comment,
                queryable: true,
                createable: true,
                updateable: true,
                deletable: true,
            });
        }
        Ok(items)
    }

    /// 读取真实视图列表并映射为统一对象结构（支持展开列与只读数据查询）。
    pub async fn list_views(
        &self,
        source: &SalesforceSource,
    ) -> Result<Vec<SalesforceObject>, AppError> {
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;

        let rows = sqlx::query(
            r#"
            SELECT table_name, table_comment
            FROM information_schema.tables
            WHERE table_schema = ? AND table_type = 'VIEW'
            ORDER BY table_name ASC
            "#,
        )
        .bind(&config.database)
        .fetch_all(&pool)
        .await
        .map_err(|error| AppError::Db(format!("读取 MySQL 视图列表失败: {error}")))?;

        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let view_name = decode_row_string(&row, 0usize, "视图名")?;
            let view_comment = decode_optional_row_string(&row, 1usize).and_then(|comment| {
                (!comment.trim().is_empty() && comment != "VIEW").then_some(comment)
            });
            items.push(SalesforceObject {
                name: view_name.clone(),
                label: view_name,
                comment: view_comment,
                queryable: true,
                createable: false,
                updateable: false,
                deletable: false,
            });
        }
        Ok(items)
    }

    /// 读取 MySQL 字符集排序规则列表。
    pub async fn list_collations(
        &self,
        source: &SalesforceSource,
    ) -> Result<Vec<DatabaseCollation>, AppError> {
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;

        let rows = sqlx::query(
            r#"
            SELECT collation_name, character_set_name, is_default
            FROM information_schema.collations
            ORDER BY collation_name ASC
            "#,
        )
        .fetch_all(&pool)
        .await
        .map_err(|error| AppError::Db(format!("读取 MySQL 排序规则列表失败: {error}")))?;

        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let name = decode_row_string(&row, 0usize, "排序规则名")?;
            let charset = decode_row_string(&row, 1usize, "字符集")?;
            let is_default = decode_optional_row_string(&row, 2usize)
                .map(|flag| flag.eq_ignore_ascii_case("YES"))
                .unwrap_or(false);
            items.push(DatabaseCollation {
                name,
                charset,
                is_default,
            });
        }
        Ok(items)
    }

    /// 读取 MySQL 用户账号列表。
    pub async fn list_users(
        &self,
        source: &SalesforceSource,
    ) -> Result<Vec<DatabaseUser>, AppError> {
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;

        let rows = sqlx::query(
            r#"
            SELECT CAST(User AS CHAR) AS username, CAST(Host AS CHAR) AS host
            FROM mysql.user
            ORDER BY User ASC, Host ASC
            "#,
        )
        .fetch_all(&pool)
        .await
        .map_err(|error| AppError::Db(format!("读取 MySQL 用户列表失败: {error}")))?;

        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let username = decode_optional_row_string(&row, 0usize).unwrap_or_default();
            let host = decode_optional_row_string(&row, 1usize).unwrap_or_else(|| "%".to_string());
            let account_label = format!("'{username}'@'{host}'");
            items.push(DatabaseUser {
                username,
                host,
                account_label,
            });
        }
        Ok(items)
    }

    /// 读取当前库下的存储过程与函数列表。
    pub async fn list_routines(
        &self,
        source: &SalesforceSource,
    ) -> Result<Vec<DatabaseRoutine>, AppError> {
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;

        let rows = sqlx::query(
            r#"
            SELECT routine_name, routine_type, data_type, routine_comment
            FROM information_schema.routines
            WHERE routine_schema = ?
            ORDER BY routine_type ASC, routine_name ASC
            "#,
        )
        .bind(&config.database)
        .fetch_all(&pool)
        .await
        .map_err(|error| AppError::Db(format!("读取 MySQL 存储过程/函数列表失败: {error}")))?;

        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let name = decode_row_string(&row, 0usize, "Routine 名称")?;
            let routine_type = decode_row_string(&row, 1usize, "Routine 类型")?;
            let data_type = decode_optional_row_string(&row, 2usize)
                .and_then(|val| (!val.trim().is_empty()).then_some(val));
            let comment = decode_optional_row_string(&row, 3usize)
                .and_then(|val| (!val.trim().is_empty()).then_some(val));
            items.push(DatabaseRoutine {
                name,
                routine_type,
                data_type,
                comment,
            });
        }
        Ok(items)
    }

    /// 读取当前库下的触发器列表。
    pub async fn list_triggers(
        &self,
        source: &SalesforceSource,
    ) -> Result<Vec<DatabaseTrigger>, AppError> {
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;

        let rows = sqlx::query(
            r#"
            SELECT trigger_name, event_object_table, action_timing, event_manipulation
            FROM information_schema.triggers
            WHERE trigger_schema = ?
            ORDER BY trigger_name ASC
            "#,
        )
        .bind(&config.database)
        .fetch_all(&pool)
        .await
        .map_err(|error| AppError::Db(format!("读取 MySQL 触发器列表失败: {error}")))?;

        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            items.push(DatabaseTrigger {
                name: decode_row_string(&row, 0usize, "触发器名")?,
                table_name: decode_row_string(&row, 1usize, "触发器所属表")?,
                timing: decode_row_string(&row, 2usize, "触发时机")?,
                event: decode_row_string(&row, 3usize, "触发事件")?,
            });
        }
        Ok(items)
    }

    /// 读取当前库下的定时事件列表。
    pub async fn list_events(
        &self,
        source: &SalesforceSource,
    ) -> Result<Vec<DatabaseEvent>, AppError> {
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;

        let rows = sqlx::query(
            r#"
            SELECT event_name, event_type, status, event_comment
            FROM information_schema.events
            WHERE event_schema = ?
            ORDER BY event_name ASC
            "#,
        )
        .bind(&config.database)
        .fetch_all(&pool)
        .await
        .map_err(|error| AppError::Db(format!("读取 MySQL 定时事件列表失败: {error}")))?;

        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let comment = decode_optional_row_string(&row, 3usize)
                .and_then(|val| (!val.trim().is_empty()).then_some(val));
            items.push(DatabaseEvent {
                name: decode_row_string(&row, 0usize, "事件名")?,
                event_type: decode_row_string(&row, 1usize, "事件类型")?,
                status: decode_row_string(&row, 2usize, "事件状态")?,
                comment,
            });
        }
        Ok(items)
    }

    /// 读取存储过程/函数、触发器或定时事件的 DDL 定义。
    pub async fn get_schema_object_ddl(
        &self,
        source: &SalesforceSource,
        object_kind: &str,
        object_name: &str,
        routine_type: Option<&str>,
    ) -> Result<String, AppError> {
        let safe_name = ensure_safe_identifier(object_name, "对象名")?;
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;

        let (sql, col_index) = match object_kind.to_ascii_lowercase().as_str() {
            "routine" => {
                let kind_kw = if routine_type
                    .unwrap_or("PROCEDURE")
                    .eq_ignore_ascii_case("FUNCTION")
                {
                    "FUNCTION"
                } else {
                    "PROCEDURE"
                };
                (format!("SHOW CREATE {kind_kw} `{safe_name}`"), 2usize)
            }
            "trigger" => (format!("SHOW CREATE TRIGGER `{safe_name}`"), 2usize),
            "event" => (format!("SHOW CREATE EVENT `{safe_name}`"), 3usize),
            other => {
                return Err(AppError::Biz(format!("不支持的对象 DDL 类型: {other}")));
            }
        };

        let row = sqlx::query(&sql)
            .fetch_one(&pool)
            .await
            .map_err(|error| AppError::Db(format!("读取对象 DDL 失败: {error}")))?;

        decode_optional_row_string(&row, col_index).ok_or_else(|| {
            AppError::Biz("未能获取 DDL 内容（可能缺少 SHOW_ROUTINE 或对应权限）".to_string())
        })
    }
    /// 读取指定表的列定义并映射为统一字段结构。
    pub async fn describe_object(
        &self,
        source: &SalesforceSource,
        object_name: &str,
    ) -> Result<ObjectDescribe, AppError> {
        let safe_table = ensure_safe_identifier(object_name, "表名")?;
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;

        let rows = sqlx::query(
            r#"
            SELECT
                column_name,
                data_type,
                is_nullable,
                column_default,
                column_key,
                extra,
                column_comment,
                column_type
            FROM information_schema.columns
            WHERE table_schema = ? AND table_name = ?
            ORDER BY ordinal_position ASC
            "#,
        )
        .bind(&config.database)
        .bind(&safe_table)
        .fetch_all(&pool)
        .await
        .map_err(|error| AppError::Db(format!("读取 MySQL 字段元数据失败: {error}")))?;

        let mut fields = Vec::with_capacity(rows.len());
        for row in rows {
            let column_name = decode_row_string(&row, 0usize, "字段名")?;
            let data_type = decode_row_string(&row, 1usize, "字段类型")?;
            let is_nullable = decode_row_string(&row, 2usize, "字段可空标记")?;
            let column_default: Option<String> = decode_optional_row_string(&row, 3usize);
            let column_key: Option<String> = decode_optional_row_string(&row, 4usize);
            let extra: Option<String> = decode_optional_row_string(&row, 5usize);
            let column_comment: Option<String> = decode_optional_row_string(&row, 6usize);
            let column_type: Option<String> = decode_optional_row_string(&row, 7usize);
            let capability = infer_mysql_field_write_capability(
                column_key.as_deref().unwrap_or_default(),
                extra.as_deref().unwrap_or_default(),
                column_default.as_deref(),
            );

            let mut metadata = HashMap::new();
            metadata.insert(
                "columnKey".to_string(),
                Value::String(column_key.unwrap_or_default()),
            );
            metadata.insert(
                "extra".to_string(),
                Value::String(extra.unwrap_or_default()),
            );
            metadata.insert(
                "columnDefault".to_string(),
                column_default.map(Value::String).unwrap_or(Value::Null),
            );
            metadata.insert(
                "comment".to_string(),
                column_comment.map(Value::String).unwrap_or(Value::Null),
            );
            metadata.insert(
                "mysqlDataType".to_string(),
                Value::String(data_type.clone()),
            );
            metadata.insert(
                "columnType".to_string(),
                column_type.map(Value::String).unwrap_or(Value::Null),
            );
            metadata.insert(
                "defaultedOnCreate".to_string(),
                Value::Bool(capability.defaulted_on_create),
            );
            metadata.insert(
                "isPrimaryKey".to_string(),
                Value::Bool(capability.is_primary_key),
            );
            metadata.insert(
                "isAutoIncrement".to_string(),
                Value::Bool(capability.is_auto_increment),
            );
            metadata.insert(
                "isGenerated".to_string(),
                Value::Bool(capability.is_generated),
            );
            metadata.insert(
                "mysqlCreateReadonlyReason".to_string(),
                capability
                    .create_readonly_reason
                    .clone()
                    .map(Value::String)
                    .unwrap_or(Value::Null),
            );
            metadata.insert(
                "mysqlUpdateReadonlyReason".to_string(),
                capability
                    .update_readonly_reason
                    .clone()
                    .map(Value::String)
                    .unwrap_or(Value::Null),
            );

            fields.push(ObjectField {
                name: column_name.clone(),
                label: column_name,
                data_type,
                nillable: is_nullable.eq_ignore_ascii_case("YES"),
                updateable: capability.updateable,
                createable: capability.createable,
                metadata,
            });
        }

        Ok(ObjectDescribe {
            name: safe_table.clone(),
            label: safe_table,
            fields,
            child_relationships: vec![],
        })
    }

    /// MySQL 不支持 Salesforce ChildRelationshipName，统一返回 None。
    pub async fn resolve_field_child_relationship_name(
        &self,
        _source: &SalesforceSource,
        _object_name: &str,
        _field_name: &str,
    ) -> Result<Option<String>, AppError> {
        Ok(None)
    }

    /// 执行 SQL 查询或 DML/DDL 语句并映射为统一结果集（写操作安全拦截由上层 SqlGuard 负责）。
    pub async fn query_records(
        &self,
        source: &SalesforceSource,
        query_text: &str,
        describe: Option<&ObjectDescribe>,
    ) -> Result<QueryResult, AppError> {
        let trimmed_query = query_text.trim();
        if trimmed_query.is_empty() {
            return Err(AppError::Biz("查询语句不能为空".to_string()));
        }
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;

        // 非结果集语句（INSERT/UPDATE/DELETE/CREATE/ALTER/DROP 等）直接走 execute 并返回受影响行数。
        if !is_result_set_query(trimmed_query) {
            let done = sqlx::query(trimmed_query)
                .execute(&pool)
                .await
                .map_err(|error| AppError::Db(format!("执行 MySQL 语句失败: {error}")))?;
            let rows_affected = done.rows_affected();
            let last_insert_id = done.last_insert_id();
            let mut summary = HashMap::new();
            summary.insert("affectedRows".to_string(), Value::from(rows_affected));
            if last_insert_id > 0 {
                summary.insert("lastInsertId".to_string(), Value::from(last_insert_id));
            }
            return Ok(QueryResult {
                total_size: usize::try_from(rows_affected).unwrap_or(0),
                records: vec![summary],
                columns: None,
                column_types: None,
                result_meta: None,
                executed_sql: Some(trimmed_query.to_string()),
                rows_affected: Some(i64::try_from(rows_affected).unwrap_or(0)),
            });
        }

        let inferred_table = infer_table_name_from_query(trimmed_query);
        let inferred_primary_key = if let Some(table_name) = inferred_table.as_deref() {
            resolve_primary_key_column(&pool, &config, table_name)
                .await
                .ok()
        } else {
            None
        };
        let inferred_column_types = build_column_type_map_from_describe(describe);
        // 仅 SELECT / WITH 分页查询额外统计真实总数，避免 SHOW/EXPLAIN 等语句被子查询包装报错。
        let has_paginated_clause = supports_total_count_rewrite(trimmed_query)
            && has_top_level_limit_or_offset(trimmed_query);
        let mut executed_sql_parts: Vec<String> = Vec::new();
        let total_size = if has_paginated_clause {
            let count_query = build_total_count_query(trimmed_query);
            executed_sql_parts.push(count_query.clone());
            let total_count: i64 = sqlx::query_scalar(&count_query)
                .fetch_one(&pool)
                .await
                .map_err(|error| AppError::Db(format!("执行 MySQL 总数统计失败: {error}")))?;
            usize::try_from(total_count.max(0)).unwrap_or(0)
        } else {
            0
        };
        executed_sql_parts.push(trimmed_query.to_string());

        let rows = sqlx::query(trimmed_query)
            .fetch_all(&pool)
            .await
            .map_err(|error| AppError::Db(format!("执行 MySQL 查询失败: {error}")))?;

        let columns = extract_mysql_result_columns(&rows);
        let column_types = extract_mysql_result_column_types(&rows, inferred_column_types.as_ref());
        let mut records = Vec::with_capacity(rows.len());
        for row in rows {
            let mut item = row_to_json_record(&row, inferred_column_types.as_ref());
            // 与现有前端兼容：补齐 Id 字段，确保选中/编辑/删除逻辑可复用。
            if !item.contains_key("Id") {
                if let Some(pk) = inferred_primary_key.as_ref() {
                    if let Some(value) = item.get(pk).cloned() {
                        item.insert("Id".to_string(), value);
                    }
                }
            }
            records.push(item);
        }

        let result_meta = build_mysql_result_edit_meta(
            trimmed_query,
            inferred_table.as_deref(),
            inferred_primary_key.as_deref(),
            &records,
        );

        Ok(QueryResult {
            total_size: if has_paginated_clause {
                total_size
            } else {
                records.len()
            },
            records,
            columns,
            column_types,
            result_meta: Some(result_meta),
            executed_sql: Some(executed_sql_parts.join(";\n")),
            rows_affected: Some(0),
        })
    }

    /// 在控制台会话上下文中执行 SQL（支持 Auto / Manual / Smart 事务模式与持久化物理连接）。
    pub async fn execute_console_query(
        &self,
        source: &SalesforceSource,
        session_id: &str,
        query_text: &str,
        describe: Option<&ObjectDescribe>,
    ) -> Result<QueryResult, AppError> {
        let trimmed = query_text.trim();
        let Some(manager) = &self.connection_manager else {
            return self.query_records(source, trimmed, describe).await;
        };

        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;
        let default_mode = crate::services::sql_guard::resolve_source_transaction_mode(source);

        let mut session = manager
            .take_or_init_console_session(session_id, &source.id, default_mode)
            .await;

        let action = classify_console_sql(trimmed);
        let result = match action {
            ConsoleSqlAction::Begin => {
                // 行内注释：避免提前 ? 返回导致已 take 的会话丢失（事务模式会回退为默认 Auto）。
                match ensure_session_transaction_started(&pool, &mut session).await {
                    Ok(()) => Ok(empty_affected_result(0)),
                    Err(err) => Err(err),
                }
            }
            ConsoleSqlAction::Commit => {
                if session.in_transaction {
                    let mut commit_err: Option<AppError> = None;
                    if let Some(conn) = session.conn.as_mut() {
                        // 行内注释：直接传 &str 给 Executor::execute 走文本协议 COM_QUERY，避免 MySQL 1295 错误。
                        if let Err(err) = sqlx::Executor::execute(&mut **conn, "COMMIT").await {
                            commit_err = Some(AppError::Db(format!("提交 MySQL 事务失败: {err}")));
                        } else {
                            let _ =
                                sqlx::Executor::execute(&mut **conn, "SET autocommit = 1").await;
                        }
                    }
                    if let Some(err) = commit_err {
                        Err(err)
                    } else {
                        session.in_transaction = false;
                        session.uncommitted_sqls.clear();
                        session.conn = None;
                        Ok(empty_affected_result(0))
                    }
                } else {
                    Ok(empty_affected_result(0))
                }
            }
            ConsoleSqlAction::Rollback => {
                if session.in_transaction {
                    let mut rollback_err: Option<AppError> = None;
                    if let Some(conn) = session.conn.as_mut() {
                        // 行内注释：直接传 &str 给 Executor::execute 走文本协议 COM_QUERY，避免 MySQL 1295 错误。
                        if let Err(err) = sqlx::Executor::execute(&mut **conn, "ROLLBACK").await {
                            rollback_err =
                                Some(AppError::Db(format!("回滚 MySQL 事务失败: {err}")));
                        } else {
                            let _ =
                                sqlx::Executor::execute(&mut **conn, "SET autocommit = 1").await;
                        }
                    }
                    if let Some(err) = rollback_err {
                        Err(err)
                    } else {
                        session.in_transaction = false;
                        session.uncommitted_sqls.clear();
                        session.conn = None;
                        Ok(empty_affected_result(0))
                    }
                } else {
                    Ok(empty_affected_result(0))
                }
            }
            ConsoleSqlAction::Ddl => {
                if let Some(conn) = session.conn.as_mut() {
                    let res =
                        execute_query_on_executor(&mut **conn, &pool, &config, trimmed, describe)
                            .await;
                    session.in_transaction = false;
                    session.uncommitted_sqls.clear();
                    res
                } else {
                    execute_query_on_executor(&pool, &pool, &config, trimmed, describe).await
                }
            }
            ConsoleSqlAction::ReadOnly => {
                if session.in_transaction {
                    if let Some(conn) = session.conn.as_mut() {
                        execute_query_on_executor(&mut **conn, &pool, &config, trimmed, describe)
                            .await
                    } else {
                        execute_query_on_executor(&pool, &pool, &config, trimmed, describe).await
                    }
                } else {
                    execute_query_on_executor(&pool, &pool, &config, trimmed, describe).await
                }
            }
            ConsoleSqlAction::Write => {
                let should_tx = match session.mode {
                    TransactionMode::Manual => true,
                    TransactionMode::Smart => {
                        session.in_transaction || !matches!(action, ConsoleSqlAction::ReadOnly)
                    }
                    TransactionMode::Auto => session.in_transaction,
                };
                if should_tx {
                    // 行内注释：开启事务失败时必须保留 session 并归还给管理器，禁止提前 ? 丢失 Manual 模式。
                    if let Err(err) = ensure_session_transaction_started(&pool, &mut session).await
                    {
                        Err(err)
                    } else if let Some(conn) = session.conn.as_mut() {
                        let res = execute_query_on_executor(
                            &mut **conn,
                            &pool,
                            &config,
                            trimmed,
                            describe,
                        )
                        .await;
                        if res.is_ok() {
                            push_uncommitted_sql_summary(&mut session.uncommitted_sqls, trimmed);
                        }
                        res
                    } else {
                        execute_query_on_executor(&pool, &pool, &config, trimmed, describe).await
                    }
                } else {
                    execute_query_on_executor(&pool, &pool, &config, trimmed, describe).await
                }
            }
        };

        manager
            .put_console_session(session_id.to_string(), session)
            .await;
        result
    }

    /// 读取控制台会话当前事务状态。
    pub async fn get_console_transaction_status(
        &self,
        source: &SalesforceSource,
        session_id: &str,
    ) -> Result<crate::drivers::ConsoleTransactionStatus, AppError> {
        let default_mode = crate::services::sql_guard::resolve_source_transaction_mode(source);
        if let Some(manager) = &self.connection_manager {
            return Ok(manager
                .get_console_session_status(session_id, &source.id, default_mode)
                .await);
        }
        Ok(crate::drivers::ConsoleTransactionStatus {
            session_id: session_id.to_string(),
            source_id: source.id.clone(),
            mode: default_mode,
            in_transaction: false,
            uncommitted_sqls: Vec::new(),
            supported: true,
        })
    }

    /// 切换控制台会话事务模式。
    pub async fn set_console_transaction_mode(
        &self,
        source: &SalesforceSource,
        session_id: &str,
        mode: TransactionMode,
    ) -> Result<crate::drivers::ConsoleTransactionStatus, AppError> {
        let Some(manager) = &self.connection_manager else {
            return Err(AppError::Biz("连接管理器未初始化".to_string()));
        };
        let mut session = manager
            .take_or_init_console_session(session_id, &source.id, mode)
            .await;
        session.mode = mode;
        let status = session.to_status(session_id);
        manager
            .put_console_session(session_id.to_string(), session)
            .await;
        Ok(status)
    }

    /// 提交控制台会话挂起事务。
    pub async fn commit_console_transaction(
        &self,
        source: &SalesforceSource,
        session_id: &str,
    ) -> Result<crate::drivers::ConsoleTransactionStatus, AppError> {
        let Some(manager) = &self.connection_manager else {
            return Err(AppError::Biz("连接管理器未初始化".to_string()));
        };
        let default_mode = crate::services::sql_guard::resolve_source_transaction_mode(source);
        let mut session = manager
            .take_or_init_console_session(session_id, &source.id, default_mode)
            .await;
        let mut tx_err: Option<AppError> = None;
        if session.in_transaction {
            if let Some(conn) = session.conn.as_mut() {
                // 行内注释：事务控制语句走文本协议 COM_QUERY，且报错不提前 ? 返回以保留会话。
                if let Err(err) = sqlx::Executor::execute(&mut **conn, "COMMIT").await {
                    tx_err = Some(AppError::Db(format!("提交 MySQL 事务失败: {err}")));
                } else {
                    let _ = sqlx::Executor::execute(&mut **conn, "SET autocommit = 1").await;
                }
            }
            if tx_err.is_none() {
                session.in_transaction = false;
                session.uncommitted_sqls.clear();
                session.conn = None;
            }
        }
        let status = session.to_status(session_id);
        manager
            .put_console_session(session_id.to_string(), session)
            .await;
        if let Some(err) = tx_err {
            return Err(err);
        }
        Ok(status)
    }

    /// 回滚控制台会话挂起事务。
    pub async fn rollback_console_transaction(
        &self,
        source: &SalesforceSource,
        session_id: &str,
    ) -> Result<crate::drivers::ConsoleTransactionStatus, AppError> {
        let Some(manager) = &self.connection_manager else {
            return Err(AppError::Biz("连接管理器未初始化".to_string()));
        };
        let default_mode = crate::services::sql_guard::resolve_source_transaction_mode(source);
        let mut session = manager
            .take_or_init_console_session(session_id, &source.id, default_mode)
            .await;
        let mut tx_err: Option<AppError> = None;
        if session.in_transaction {
            if let Some(conn) = session.conn.as_mut() {
                // 行内注释：事务控制语句走文本协议 COM_QUERY，且报错不提前 ? 返回以保留会话。
                if let Err(err) = sqlx::Executor::execute(&mut **conn, "ROLLBACK").await {
                    tx_err = Some(AppError::Db(format!("回滚 MySQL 事务失败: {err}")));
                } else {
                    let _ = sqlx::Executor::execute(&mut **conn, "SET autocommit = 1").await;
                }
            }
            if tx_err.is_none() {
                session.in_transaction = false;
                session.uncommitted_sqls.clear();
                session.conn = None;
            }
        }
        let status = session.to_status(session_id);
        manager
            .put_console_session(session_id.to_string(), session)
            .await;
        if let Some(err) = tx_err {
            return Err(err);
        }
        Ok(status)
    }

    /// 关闭并清理指定控制台事务会话。
    pub async fn close_console_session(&self, session_id: &str) -> Result<(), AppError> {
        if let Some(manager) = &self.connection_manager {
            manager.close_console_session(session_id).await;
        }
        Ok(())
    }

    /// 按主键按需读取单个大字段完整内容（用于 BLOB / 长文本截断预览展开）。
    pub async fn read_cell_full_value(
        &self,
        source: &SalesforceSource,
        object_name: &str,
        primary_key_field: &str,
        primary_key_value: &str,
        column_name: &str,
    ) -> Result<Option<String>, AppError> {
        let safe_table = ensure_safe_identifier(object_name, "表名")?;
        let safe_pk = ensure_safe_identifier(primary_key_field, "主键列名")?;
        let safe_col = ensure_safe_identifier(column_name, "字段名")?;
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;

        let sql = format!("SELECT `{safe_col}` FROM `{safe_table}` WHERE `{safe_pk}` = ? LIMIT 1");
        let row = sqlx::query(&sql)
            .bind(primary_key_value)
            .fetch_optional(&pool)
            .await
            .map_err(|error| AppError::Db(format!("按需读取大字段失败: {error}")))?;

        let Some(row) = row else {
            return Ok(None);
        };
        let col_info = row.columns().first();
        let runtime_type = col_info
            .map(|c| c.type_info().name().to_string())
            .unwrap_or_default();
        let value = row_try_get_json_value(&row, &safe_col, &runtime_type);
        Ok(match value {
            Value::Null => None,
            Value::String(s) => Some(s),
            other => Some(value_to_string(&other)),
        })
    }

    /// MySQL 数据源无 Salesforce 用户上下文，返回空值。
    pub async fn get_current_user_context(
        &self,
        _source: &SalesforceSource,
    ) -> Result<CurrentUserContext, AppError> {
        Ok(CurrentUserContext {
            timezone_sid_key: None,
            locale_sid_key: None,
        })
    }

    /// 新增单条记录并返回主键值（优先使用显式主键，否则回退 last_insert_id）。
    pub async fn create_record(
        &self,
        source: &SalesforceSource,
        object_name: &str,
        values: HashMap<String, Value>,
    ) -> Result<String, AppError> {
        let safe_table = ensure_safe_identifier(object_name, "表名")?;
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;
        let primary_key = resolve_primary_key_column(&pool, &config, &safe_table).await?;

        // 与前端现有约定兼容：若仅有 Id 字段，则映射到真实主键列。
        let values = normalize_create_values(values, &primary_key);
        let provided_primary = values.get(&primary_key).cloned();
        execute_insert(&pool, &safe_table, values).await?;

        if let Some(value) = provided_primary {
            return Ok(value_to_string(&value));
        }

        let last_insert_id: u64 = sqlx::query_scalar("SELECT LAST_INSERT_ID()")
            .fetch_one(&pool)
            .await
            .map_err(|error| AppError::Db(format!("读取 LAST_INSERT_ID 失败: {error}")))?;
        Ok(last_insert_id.to_string())
    }

    /// 批量保存记录（新增+更新），全部成功后提交事务。
    pub async fn save_records(
        &self,
        source: &SalesforceSource,
        object_name: &str,
        creates: Vec<HashMap<String, Value>>,
        updates: Vec<RecordUpdatePayload>,
    ) -> Result<(), AppError> {
        let safe_table = ensure_safe_identifier(object_name, "表名")?;
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;
        let primary_key = resolve_primary_key_column(&pool, &config, &safe_table).await?;
        let mut transaction = pool
            .begin()
            .await
            .map_err(|error| AppError::Db(format!("开启 MySQL 事务失败: {error}")))?;

        for create_item in creates {
            let create_item = normalize_create_values(create_item, &primary_key);
            execute_insert(&mut *transaction, &safe_table, create_item).await?;
        }

        for update_item in updates {
            let values = normalize_update_values(update_item.values, &primary_key);
            if values.is_empty() {
                continue;
            }
            execute_update(
                &mut *transaction,
                &safe_table,
                &primary_key,
                &update_item.record_id,
                values,
            )
            .await?;
        }

        transaction
            .commit()
            .await
            .map_err(|error| AppError::Db(format!("提交 MySQL 事务失败: {error}")))?;
        Ok(())
    }

    /// 编译两阶段提交参数化 IR：同一份 `CompiledMutationStatement` 同时服务于预览、参数化执行与审计日志。
    pub async fn compile_mutation_statements(
        &self,
        source: &SalesforceSource,
        object_name: &str,
        creates: Vec<HashMap<String, Value>>,
        updates: Vec<RecordUpdatePayload>,
        deletes: Vec<String>,
    ) -> Result<Vec<crate::services::mutation_plan_service::CompiledMutationStatement>, AppError>
    {
        use crate::services::mutation_plan_service::{
            CompiledMutationStatement, CompiledSqlFragment,
        };
        let safe_table = ensure_safe_identifier(object_name, "表名")?;
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;
        let primary_key = resolve_primary_key_column(&pool, &config, &safe_table).await?;
        let mut stmts: Vec<CompiledMutationStatement> =
            Vec::with_capacity(creates.len() + updates.len() + deletes.len());

        // 编译 INSERT IR。
        for (index, create_item) in creates.into_iter().enumerate() {
            let normalized = normalize_create_values(create_item, &primary_key);
            if normalized.is_empty() {
                return Err(AppError::Biz("新增记录字段不能为空".to_string()));
            }
            let entries = collect_sorted_entries(normalized)?;
            let mut fragments = Vec::new();
            fragments.push(CompiledSqlFragment::Literal(format!(
                "INSERT INTO `{safe_table}` ("
            )));
            for (i, (key, _)) in entries.iter().enumerate() {
                if i > 0 {
                    fragments.push(CompiledSqlFragment::Literal(", ".to_string()));
                }
                fragments.push(CompiledSqlFragment::Literal(format!("`{key}`")));
            }
            fragments.push(CompiledSqlFragment::Literal(") VALUES (".to_string()));
            for (i, (_, value)) in entries.into_iter().enumerate() {
                if i > 0 {
                    fragments.push(CompiledSqlFragment::Literal(", ".to_string()));
                }
                if is_mysql_default_marker(&value) {
                    fragments.push(CompiledSqlFragment::Literal("DEFAULT".to_string()));
                } else {
                    fragments.push(CompiledSqlFragment::Bind(value));
                }
            }
            fragments.push(CompiledSqlFragment::Literal(")".to_string()));
            let preview_sql = format!("{};", render_mysql_fragments_preview(&fragments));
            stmts.push(CompiledMutationStatement {
                op: "create".to_string(),
                operation_index: index,
                row_locator: String::new(),
                fragments,
                preview_sql,
            });
        }

        // 编译 UPDATE IR。
        for (index, update_item) in updates.into_iter().enumerate() {
            let record_locator = update_item.record_id;
            let values = normalize_update_values(update_item.values, &primary_key);
            if values.is_empty() {
                continue;
            }
            let entries = collect_sorted_entries(values)?;
            let mut fragments = Vec::new();
            fragments.push(CompiledSqlFragment::Literal(format!(
                "UPDATE `{safe_table}` SET "
            )));
            for (i, (key, value)) in entries.into_iter().enumerate() {
                if i > 0 {
                    fragments.push(CompiledSqlFragment::Literal(", ".to_string()));
                }
                fragments.push(CompiledSqlFragment::Literal(format!("`{key}` = ")));
                if is_mysql_default_marker(&value) {
                    fragments.push(CompiledSqlFragment::Literal("DEFAULT".to_string()));
                } else {
                    fragments.push(CompiledSqlFragment::Bind(value));
                }
            }
            fragments.push(CompiledSqlFragment::Literal(format!(
                " WHERE `{primary_key}` = "
            )));
            fragments.push(CompiledSqlFragment::Bind(Value::String(
                record_locator.clone(),
            )));
            let preview_sql = format!("{};", render_mysql_fragments_preview(&fragments));
            stmts.push(CompiledMutationStatement {
                op: "update".to_string(),
                operation_index: index,
                row_locator: record_locator,
                fragments,
                preview_sql,
            });
        }

        // 编译 DELETE IR。
        for (index, record_id) in deletes.into_iter().enumerate() {
            let fragments = vec![
                CompiledSqlFragment::Literal(format!(
                    "DELETE FROM `{safe_table}` WHERE `{primary_key}` = "
                )),
                CompiledSqlFragment::Bind(Value::String(record_id.clone())),
            ];
            let preview_sql = format!("{};", render_mysql_fragments_preview(&fragments));
            stmts.push(CompiledMutationStatement {
                op: "delete".to_string(),
                operation_index: index,
                row_locator: record_id,
                fragments,
                preview_sql,
            });
        }

        Ok(stmts)
    }

    /// 在单事务或指定会话事务中直接执行已缓存的不可变参数化 IR（零重编译，彻底消除预览/执行/审计偏差）。
    pub async fn execute_compiled_statements(
        &self,
        source: &SalesforceSource,
        statements: &[crate::services::mutation_plan_service::CompiledMutationStatement],
        session_id: Option<&str>,
    ) -> Result<MutationExecutionResult, AppError> {
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;
        let normalized_session_id = session_id.map(str::trim).filter(|value| !value.is_empty());

        // 若绑定了交互式会话且当前处于 Manual/Smart 或已挂起事务，则在会话连接上执行并保持事务打开。
        if let (Some(sid), Some(manager)) = (normalized_session_id, &self.connection_manager) {
            let default_mode = crate::services::sql_guard::resolve_source_transaction_mode(source);
            let mut session = manager
                .take_or_init_console_session(sid, &source.id, default_mode)
                .await;
            let keep_open_tx =
                session.in_transaction || !matches!(session.mode, TransactionMode::Auto);
            if keep_open_tx {
                // 行内注释：先确保事务开启，任何错误都必须归还会话避免丢失 Manual/Smart 模式。
                if let Err(err) = ensure_session_transaction_started(&pool, &mut session).await {
                    manager.put_console_session(sid.to_string(), session).await;
                    return Err(err);
                }
                let res = if let Some(conn) = session.conn.as_mut() {
                    run_compiled_statements_on_conn(&mut **conn, statements).await
                } else {
                    Err(AppError::Db("会话物理连接未就绪".to_string()))
                };
                if res.is_ok() {
                    for stmt in statements {
                        push_uncommitted_sql_summary(
                            &mut session.uncommitted_sqls,
                            &stmt.preview_sql,
                        );
                    }
                }
                manager.put_console_session(sid.to_string(), session).await;
                return res;
            }
            manager.put_console_session(sid.to_string(), session).await;
        }

        let mut transaction = pool
            .begin()
            .await
            .map_err(|error| AppError::Db(format!("开启 MySQL 事务失败: {error}")))?;
        let result = run_compiled_statements_on_conn(&mut *transaction, statements).await?;
        transaction
            .commit()
            .await
            .map_err(|error| AppError::Db(format!("提交 MySQL 事务失败: {error}")))?;
        Ok(result)
    }

    /// 批量保存记录（新增+更新+删除），全部成功后提交事务。
    pub async fn save_records_with_deletes(
        &self,
        source: &SalesforceSource,
        object_name: &str,
        creates: Vec<HashMap<String, Value>>,
        updates: Vec<RecordUpdatePayload>,
        deletes: Vec<String>,
    ) -> Result<MutationExecutionResult, AppError> {
        let safe_table = ensure_safe_identifier(object_name, "表名")?;
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;
        let primary_key = resolve_primary_key_column(&pool, &config, &safe_table).await?;
        let mut transaction = pool
            .begin()
            .await
            .map_err(|error| AppError::Db(format!("开启 MySQL 事务失败: {error}")))?;
        let create_count = creates.len();
        let update_count = updates.len();
        let delete_count = deletes.len();
        let mut execution_items: Vec<MutationExecutionItem> =
            Vec::with_capacity(create_count + update_count + delete_count);

        // 新增记录必须全部成功才继续。
        for (index, create_item) in creates.into_iter().enumerate() {
            let create_item = normalize_create_values(create_item, &primary_key);
            let preview_sql = build_insert_preview_sql(&safe_table, create_item.clone())?;
            let rows_affected = execute_insert(&mut *transaction, &safe_table, create_item)
                .await
                .map_err(|error| {
                    AppError::Biz(format!(
                        "MySQL create 失败：operation_index={index}，原因：{error}"
                    ))
                })?;
            execution_items.push(MutationExecutionItem {
                op: "create".to_string(),
                operation_index: index,
                row_locator: String::new(),
                rows_affected,
                success: true,
                preview_sql,
                error: String::new(),
            });
        }

        // 更新记录逐条提交，任何失败都会触发回滚。
        for (index, update_item) in updates.into_iter().enumerate() {
            let record_locator = update_item.record_id.clone();
            let values = normalize_update_values(update_item.values, &primary_key);
            if values.is_empty() {
                // 空更新直接跳过，避免写入无意义 SQL。
                continue;
            }
            let preview_sql = build_update_preview_sql(
                &safe_table,
                &primary_key,
                &record_locator,
                values.clone(),
            )?
            .unwrap_or_else(|| "-- SQL 未执行：没有可更新字段。".to_string());
            let rows_affected = execute_update(
                &mut *transaction,
                &safe_table,
                &primary_key,
                &record_locator,
                values,
            )
            .await
            .map_err(|error| {
                AppError::Biz(format!(
                    "MySQL update 失败：record_locator={}，operation_index={}，原因：{}",
                    record_locator, index, error
                ))
            })?;
            execution_items.push(MutationExecutionItem {
                op: "update".to_string(),
                operation_index: index,
                row_locator: record_locator,
                rows_affected,
                success: true,
                preview_sql,
                error: String::new(),
            });
        }

        // 删除记录逐条提交，确保与新增/更新处于同一事务。
        for (index, record_id) in deletes.into_iter().enumerate() {
            let preview_sql = build_delete_preview_sql(&safe_table, &primary_key, &record_id);
            let rows_affected =
                execute_delete(&mut *transaction, &safe_table, &primary_key, &record_id)
                    .await
                    .map_err(|error| {
                        AppError::Biz(format!(
                            "MySQL delete 失败：record_locator={}，operation_index={}，原因：{}",
                            record_id, index, error
                        ))
                    })?;
            execution_items.push(MutationExecutionItem {
                op: "delete".to_string(),
                operation_index: index,
                row_locator: record_id,
                rows_affected,
                success: true,
                preview_sql,
                error: String::new(),
            });
        }

        transaction
            .commit()
            .await
            .map_err(|error| AppError::Db(format!("提交 MySQL 事务失败: {error}")))?;
        Ok(MutationExecutionResult {
            create_count,
            update_count,
            delete_count,
            items: execution_items,
        })
    }

    /// 更新单条记录（按主键定位）。
    pub async fn update_record(
        &self,
        source: &SalesforceSource,
        object_name: &str,
        record_id: &str,
        values: HashMap<String, Value>,
    ) -> Result<(), AppError> {
        let safe_table = ensure_safe_identifier(object_name, "表名")?;
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;
        let primary_key = resolve_primary_key_column(&pool, &config, &safe_table).await?;

        let values = normalize_update_values(values, &primary_key);
        if values.is_empty() {
            return Ok(());
        }

        execute_update(&pool, &safe_table, &primary_key, record_id, values)
            .await
            .map(|_| ())
    }

    /// 删除单条记录（按主键定位）。
    pub async fn delete_record(
        &self,
        source: &SalesforceSource,
        object_name: &str,
        record_id: &str,
    ) -> Result<(), AppError> {
        let safe_table = ensure_safe_identifier(object_name, "表名")?;
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;
        let primary_key = resolve_primary_key_column(&pool, &config, &safe_table).await?;

        execute_delete(&pool, &safe_table, &primary_key, record_id)
            .await
            .map(|_| ())
    }

    /// MySQL 无 Salesforce token 校验，恒定返回 true。
    pub async fn validate_token(&self, _source: &SalesforceSource) -> bool {
        true
    }

    /// 读取表 DDL 信息（建表语句 + 索引/约束语句）。
    pub async fn get_object_ddl(
        &self,
        source: &SalesforceSource,
        object_name: &str,
    ) -> Result<ObjectDdl, AppError> {
        let safe_table = ensure_safe_identifier(object_name, "表名")?;
        let config = MySqlSourceConfig::from_source(source)?;
        let pool = self.acquire_pool(source, &config).await?;

        // 1. 建表 DDL：直接读取 SHOW CREATE TABLE。
        let create_row = sqlx::query(&format!("SHOW CREATE TABLE `{safe_table}`"))
            .fetch_one(&pool)
            .await
            .map_err(|error| AppError::Db(format!("读取建表 DDL 失败: {error}")))?;
        let create_table_ddl = decode_row_string(&create_row, 1usize, "建表DDL")?;

        // 2. 索引 DDL：排除主键，按索引名聚合列。
        let index_rows = sqlx::query(
            r#"
            SELECT
                index_name,
                non_unique,
                index_type,
                GROUP_CONCAT(
                    CONCAT('`', column_name, '`', IF(collation = 'D', ' DESC', ''))
                    ORDER BY seq_in_index
                    SEPARATOR ', '
                ) AS indexed_columns
            FROM information_schema.statistics
            WHERE table_schema = ? AND table_name = ? AND index_name <> 'PRIMARY'
            GROUP BY index_name, non_unique, index_type
            ORDER BY index_name ASC
            "#,
        )
        .bind(&config.database)
        .bind(&safe_table)
        .fetch_all(&pool)
        .await
        .map_err(|error| AppError::Db(format!("读取索引 DDL 失败: {error}")))?;

        let mut index_ddls = Vec::with_capacity(index_rows.len());
        for row in index_rows {
            let index_name = decode_row_string(&row, 0usize, "索引名")?;
            let non_unique = row
                .try_get::<i64, _>(1usize)
                .map_err(|error| AppError::Db(format!("读取索引唯一性失败: {error}")))?;
            let index_type = decode_row_string(&row, 2usize, "索引类型")?;
            let indexed_columns = decode_optional_row_string(&row, 3usize).unwrap_or_default();
            if indexed_columns.trim().is_empty() {
                continue;
            }
            let unique_prefix = if non_unique == 0 { "UNIQUE " } else { "" };
            index_ddls.push(format!(
                "CREATE {unique_prefix}INDEX `{index_name}` ON `{safe_table}` ({indexed_columns}) USING {index_type};"
            ));
        }

        // 3. 约束 DDL：提取 UNIQUE/FK 约束，便于直接复制复用。
        let constraint_rows = sqlx::query(
            r#"
            SELECT
                tc.constraint_name,
                tc.constraint_type,
                GROUP_CONCAT(CONCAT('`', kcu.column_name, '`') ORDER BY kcu.ordinal_position SEPARATOR ', ') AS constraint_columns,
                MIN(kcu.referenced_table_name) AS referenced_table,
                GROUP_CONCAT(
                    CONCAT('`', kcu.referenced_column_name, '`')
                    ORDER BY COALESCE(kcu.position_in_unique_constraint, kcu.ordinal_position)
                    SEPARATOR ', '
                ) AS referenced_columns,
                MIN(rc.update_rule) AS update_rule,
                MIN(rc.delete_rule) AS delete_rule
            FROM information_schema.table_constraints tc
            LEFT JOIN information_schema.key_column_usage kcu
                ON tc.constraint_schema = kcu.constraint_schema
                AND tc.table_name = kcu.table_name
                AND tc.constraint_name = kcu.constraint_name
            LEFT JOIN information_schema.referential_constraints rc
                ON tc.constraint_schema = rc.constraint_schema
                AND tc.table_name = rc.table_name
                AND tc.constraint_name = rc.constraint_name
            WHERE tc.table_schema = ? AND tc.table_name = ?
                AND tc.constraint_type IN ('UNIQUE', 'FOREIGN KEY')
            GROUP BY tc.constraint_name, tc.constraint_type
            ORDER BY tc.constraint_type ASC, tc.constraint_name ASC
            "#,
        )
        .bind(&config.database)
        .bind(&safe_table)
        .fetch_all(&pool)
        .await
        .map_err(|error| AppError::Db(format!("读取约束 DDL 失败: {error}")))?;

        let mut constraint_ddls = Vec::with_capacity(constraint_rows.len());
        for row in constraint_rows {
            let constraint_name = decode_row_string(&row, 0usize, "约束名")?;
            let constraint_type = decode_row_string(&row, 1usize, "约束类型")?;
            let columns = decode_optional_row_string(&row, 2usize).unwrap_or_default();
            if columns.trim().is_empty() {
                continue;
            }

            if constraint_type.eq_ignore_ascii_case("UNIQUE") {
                constraint_ddls.push(format!(
                    "ALTER TABLE `{safe_table}` ADD CONSTRAINT `{constraint_name}` UNIQUE ({columns});"
                ));
                continue;
            }

            if constraint_type.eq_ignore_ascii_case("FOREIGN KEY") {
                let referenced_table = decode_optional_row_string(&row, 3usize).unwrap_or_default();
                let referenced_columns =
                    decode_optional_row_string(&row, 4usize).unwrap_or_default();
                let update_rule = decode_optional_row_string(&row, 5usize)
                    .unwrap_or_else(|| "NO ACTION".to_string());
                let delete_rule = decode_optional_row_string(&row, 6usize)
                    .unwrap_or_else(|| "NO ACTION".to_string());
                if referenced_table.trim().is_empty() || referenced_columns.trim().is_empty() {
                    continue;
                }
                constraint_ddls.push(format!(
                    "ALTER TABLE `{safe_table}` ADD CONSTRAINT `{constraint_name}` FOREIGN KEY ({columns}) REFERENCES `{referenced_table}` ({referenced_columns}) ON UPDATE {update_rule} ON DELETE {delete_rule};"
                ));
            }
        }

        Ok(ObjectDdl {
            create_table_ddl,
            index_ddls,
            constraint_ddls,
        })
    }
}

impl MySqlSourceConfig {
    /// 从通用数据源结构中解析 MySQL 配置并做基础校验。
    pub fn from_source(source: &SalesforceSource) -> Result<Self, AppError> {
        let mut parsed = serde_json::from_value::<MySqlSourceConfig>(source.config_json.clone())
            .map_err(|error| AppError::Biz(format!("MySQL 配置解析失败: {error}")))?;

        if parsed.host.trim().is_empty() {
            return Err(AppError::Biz("MySQL host 不能为空".to_string()));
        }
        if parsed.database.trim().is_empty() {
            return Err(AppError::Biz("MySQL database 不能为空".to_string()));
        }
        if parsed.username.trim().is_empty() {
            return Err(AppError::Biz("MySQL username 不能为空".to_string()));
        }
        // 避免配置里出现非法主键名导致 SQL 注入。
        if let Some(primary_key) = parsed.primary_key.as_ref() {
            let _ = ensure_safe_identifier(primary_key, "primaryKey")?;
        }
        if parsed.charset.trim().is_empty() {
            parsed.charset = default_mysql_charset();
        }
        Ok(parsed)
    }

    /// 生成连接 URL（优先使用显式 url）。
    pub fn to_connection_url(&self) -> String {
        if let Some(url) = self.url.as_ref() {
            if !url.trim().is_empty() {
                return url.trim().to_string();
            }
        }
        let username = urlencoding::encode(self.username.trim());
        let password = urlencoding::encode(self.password.trim());
        let host = self.host.trim();
        let database = self.database.trim();
        format!(
            "mysql://{username}:{password}@{host}:{port}/{database}?charset={charset}",
            port = self.port,
            charset = self.charset
        )
    }
}

/// 解析日志/执行共用的安全表名与真实主键列名。
async fn resolve_table_and_primary_key(
    source: &SalesforceSource,
    object_name: &str,
) -> Result<(String, String), AppError> {
    let safe_table = ensure_safe_identifier(object_name, "表名")?;
    let config = MySqlSourceConfig::from_source(source)?;
    let pool = build_mysql_pool(&config, true).await?;
    let primary_key = resolve_primary_key_column(&pool, &config, &safe_table).await?;
    Ok((safe_table, primary_key))
}

/// 建立 MySQL 连接池；当 `read_only` 为 true 时在物理连接初始化阶段下发会话级只读约束。
async fn build_mysql_pool(
    config: &MySqlSourceConfig,
    read_only: bool,
) -> Result<MySqlPool, AppError> {
    let options = MySqlPoolOptions::new()
        .max_connections(5)
        .acquire_timeout(Duration::from_secs(8));
    let options = if read_only {
        options.after_connect(|conn, _meta| {
            Box::pin(async move {
                // 行内注释：引擎级纵深防御，确保即使未知语法绕过词法网关，MySQL 也会拒绝写入。
                sqlx::query("SET SESSION TRANSACTION READ ONLY")
                    .execute(conn)
                    .await?;
                Ok(())
            })
        })
    } else {
        options
    };
    options
        .connect(&config.to_connection_url())
        .await
        .map_err(|error| AppError::Db(format!("连接 MySQL 失败: {error}")))
}

/// 判断语句是否会返回结果集（SELECT/SHOW/WITH/DESC/DESCRIBE/EXPLAIN）。
fn is_result_set_query(query_text: &str) -> bool {
    let normalized = query_text.trim_start().to_ascii_lowercase();
    normalized.starts_with("select")
        || normalized.starts_with("show")
        || normalized.starts_with("with")
        || normalized.starts_with("desc")
        || normalized.starts_with("describe")
        || normalized.starts_with("explain")
}

/// 判断语句是否支持包装为 `SELECT COUNT(*) FROM (...)` 统计总数。
fn supports_total_count_rewrite(query_text: &str) -> bool {
    let normalized = query_text.trim_start().to_ascii_lowercase();
    normalized.starts_with("select") || normalized.starts_with("with")
}

/// 从 SQL 文本中尝试推断首个 FROM 表名（用于自动补齐 Id 字段）。
fn infer_table_name_from_query(query_text: &str) -> Option<String> {
    let lower = query_text.to_lowercase();
    let from_index = lower.find(" from ")?;
    let tail = query_text[from_index + 6..].trim_start();
    let token = tail
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .trim_matches('`')
        .trim_matches(',')
        .trim();
    if token.is_empty() {
        return None;
    }
    if ensure_safe_identifier(token, "表名").is_ok() {
        Some(token.to_string())
    } else {
        None
    }
}

/// 判断当前位置是否命中完整关键字，避免把字段名或字符串内容误判为子句。
fn is_keyword_matched(query_text: &str, start_index: usize, keyword: &str) -> bool {
    let lower_query_text = query_text.to_ascii_lowercase();
    let lower_keyword = keyword.to_ascii_lowercase();
    if !lower_query_text[start_index..].starts_with(&lower_keyword) {
        return false;
    }
    let before_char = if start_index > 0 {
        query_text[..start_index].chars().next_back().unwrap_or(' ')
    } else {
        ' '
    };
    let after_index = start_index + keyword.len();
    let after_char = query_text[after_index..].chars().next().unwrap_or(' ');
    !before_char.is_ascii_alphanumeric()
        && before_char != '_'
        && !after_char.is_ascii_alphanumeric()
        && after_char != '_'
}

/// 查找顶层关键字位置：忽略括号内子查询与字符串字面量中的同名片段。
fn find_top_level_keyword_index(
    query_text: &str,
    keyword: &str,
    from_index: usize,
) -> Option<usize> {
    let mut depth = 0usize;
    let mut string_quote: Option<char> = None;

    for (index, ch) in query_text.char_indices() {
        if index < from_index {
            continue;
        }
        if let Some(quote) = string_quote {
            if ch == quote {
                let previous_char = query_text[..index].chars().next_back().unwrap_or('\0');
                if previous_char != '\\' {
                    string_quote = None;
                }
            }
            continue;
        }
        if ch == '\'' || ch == '"' {
            let previous_char = query_text[..index].chars().next_back().unwrap_or('\0');
            if previous_char != '\\' {
                string_quote = Some(ch);
            }
            continue;
        }
        if ch == '(' {
            depth += 1;
            continue;
        }
        if ch == ')' {
            depth = depth.saturating_sub(1);
            continue;
        }
        if depth == 0 && is_keyword_matched(query_text, index, keyword) {
            return Some(index);
        }
    }

    None
}

/// 去掉尾部 `;`，避免包装子查询时生成非法 SQL。
fn trim_trailing_semicolon(query_text: &str) -> &str {
    query_text.trim().trim_end_matches(';').trim_end()
}

/// 删除根查询级 LIMIT/OFFSET 片段，保留子查询中的分页内容。
fn strip_top_level_limit_offset_clause(query_text: &str) -> String {
    let normalized = trim_trailing_semicolon(query_text);
    let limit_index = find_top_level_keyword_index(normalized, "limit", 0);
    let offset_index = find_top_level_keyword_index(normalized, "offset", 0);
    let cut_index = match (limit_index, offset_index) {
        (Some(limit), Some(offset)) => Some(limit.min(offset)),
        (Some(limit), None) => Some(limit),
        (None, Some(offset)) => Some(offset),
        (None, None) => None,
    };
    cut_index
        .map(|index| normalized[..index].trim_end().to_string())
        .unwrap_or_else(|| normalized.to_string())
}

/// 删除根查询级 ORDER BY，供 COUNT 包装复用，避免排序参与统计执行计划。
fn strip_top_level_order_by_clause(query_text: &str) -> String {
    let normalized = trim_trailing_semicolon(query_text);
    find_top_level_keyword_index(normalized, "order by", 0)
        .map(|index| normalized[..index].trim_end().to_string())
        .unwrap_or_else(|| normalized.to_string())
}

/// 判断根查询是否显式带 LIMIT/OFFSET，用于决定是否执行额外 COUNT。
fn has_top_level_limit_or_offset(query_text: &str) -> bool {
    let normalized = trim_trailing_semicolon(query_text);
    find_top_level_keyword_index(normalized, "limit", 0).is_some()
        || find_top_level_keyword_index(normalized, "offset", 0).is_some()
}

/// 为分页查询构造真实总数统计 SQL：去掉根查询 ORDER BY/LIMIT/OFFSET 后再包成子查询。
fn build_total_count_query(query_text: &str) -> String {
    let without_pagination = strip_top_level_limit_offset_clause(query_text);
    let without_order = strip_top_level_order_by_clause(&without_pagination);
    format!(
        "SELECT COUNT(*) AS total_count FROM ({}) AS query_panel_total",
        without_order.trim()
    )
}

/// 解析表主键（优先 config.primaryKey，否则从 information_schema 读取）。
async fn resolve_primary_key_column(
    pool: &MySqlPool,
    config: &MySqlSourceConfig,
    table_name: &str,
) -> Result<String, AppError> {
    if let Some(primary_key) = config.primary_key.as_ref() {
        return ensure_safe_identifier(primary_key, "primaryKey");
    }
    let rows = sqlx::query(
        r#"
        SELECT column_name
        FROM information_schema.statistics
        WHERE table_schema = ? AND table_name = ? AND index_name = 'PRIMARY'
        ORDER BY seq_in_index ASC
        "#,
    )
    .bind(&config.database)
    .bind(table_name)
    .fetch_all(pool)
    .await
    .map_err(|error| AppError::Db(format!("读取主键信息失败: {error}")))?;

    if rows.len() != 1 {
        return Err(AppError::Biz(format!(
            "MySQL 表 `{table_name}` 需要且仅支持单主键（当前检测到 {} 列）",
            rows.len()
        )));
    }
    let primary_key = decode_row_string(&rows[0], 0usize, "主键列名")?;
    ensure_safe_identifier(&primary_key, "主键列名")
}

/// 读取表字段真实类型（column_type），供查询结果按实际表结构解码。
/// 归一化新增字段：兼容前端传入 Id，并映射到真实主键列。
fn normalize_create_values(
    mut values: HashMap<String, Value>,
    primary_key: &str,
) -> HashMap<String, Value> {
    if !values.contains_key(primary_key) {
        if let Some(id_value) = values.get("Id").cloned() {
            values.insert(primary_key.to_string(), id_value);
        }
    }
    values.remove("Id");
    values
}

/// 归一化更新字段：仅在真实主键名不是 Id 时移除前端兼容字段 Id，保留真实主键列以便更新主键值。
fn normalize_update_values(
    mut values: HashMap<String, Value>,
    primary_key: &str,
) -> HashMap<String, Value> {
    if primary_key != "Id" {
        values.remove("Id");
    }
    values
}

/// 收集并排序安全字段列表，保证日志 SQL 与真实执行字段顺序一致。
fn collect_sorted_entries(
    values: HashMap<String, Value>,
) -> Result<Vec<(String, Value)>, AppError> {
    let mut entries = values
        .into_iter()
        .map(|(key, value)| {
            ensure_safe_identifier(&key, "字段名").map(|safe_key| (safe_key, value))
        })
        .collect::<Result<Vec<_>, _>>()?;
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(entries)
}

/// 转义 SQL 字符串字面量，仅用于日志 SQL 展示。
pub(crate) fn escape_sql_literal(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "\\'")
}

/// 判断当前 JSON 值是否表示“恢复字段默认值”语义。
fn is_mysql_default_marker(value: &Value) -> bool {
    matches!(
        value,
        Value::Object(map)
            if map.get("__mysqlDraft").and_then(Value::as_bool) == Some(true)
                && map.get("kind").and_then(Value::as_str) == Some("default")
    )
}

/// 将参数化 IR 片段渲染为人类可读的预览/审计 SQL 字符串。
fn render_mysql_fragments_preview(
    fragments: &[crate::services::mutation_plan_service::CompiledSqlFragment],
) -> String {
    use crate::services::mutation_plan_service::CompiledSqlFragment;
    let mut out = String::new();
    for fragment in fragments {
        match fragment {
            CompiledSqlFragment::Literal(text) => out.push_str(text),
            CompiledSqlFragment::Bind(value) => out.push_str(&format_mysql_value_literal(value)),
        }
    }
    out
}

/// 渲染 MySQL 可读值文本，便于系统日志白盒追踪。
fn format_mysql_value_literal(value: &Value) -> String {
    if is_mysql_default_marker(value) {
        return "DEFAULT".to_string();
    }
    match value {
        Value::Null => "NULL".to_string(),
        Value::Bool(item) => {
            if *item {
                "TRUE".to_string()
            } else {
                "FALSE".to_string()
            }
        }
        Value::Number(item) => item.to_string(),
        Value::String(item) => format!("'{}'", escape_sql_literal(item)),
        // 复杂 JSON 统一序列化为字符串字面量，便于观察真实写入内容。
        other => {
            let encoded = serde_json::to_string(other).unwrap_or_else(|_| "null".to_string());
            format!("'{}'", escape_sql_literal(&encoded))
        }
    }
}

/// 构建 MySQL INSERT 日志 SQL。
fn build_insert_preview_sql(
    table_name: &str,
    values: HashMap<String, Value>,
) -> Result<String, AppError> {
    if values.is_empty() {
        return Err(AppError::Biz("新增记录字段不能为空".to_string()));
    }
    let entries = collect_sorted_entries(values)?;
    let columns = entries
        .iter()
        .map(|(key, _)| format!("`{key}`"))
        .collect::<Vec<_>>()
        .join(", ");
    let values_sql = entries
        .iter()
        .map(|(_, value)| format_mysql_value_literal(value))
        .collect::<Vec<_>>()
        .join(", ");
    Ok(format!(
        "INSERT INTO `{table_name}` ({columns}) VALUES ({values_sql});"
    ))
}

/// 构建 MySQL UPDATE 日志 SQL。
fn build_update_preview_sql(
    table_name: &str,
    primary_key: &str,
    record_id: &str,
    values: HashMap<String, Value>,
) -> Result<Option<String>, AppError> {
    if values.is_empty() {
        return Ok(None);
    }
    let entries = collect_sorted_entries(values)?;
    let set_clause = entries
        .iter()
        .map(|(key, value)| format!("`{key}` = {}", format_mysql_value_literal(value)))
        .collect::<Vec<_>>()
        .join(", ");
    Ok(Some(format!(
        "UPDATE `{table_name}` SET {set_clause} WHERE `{primary_key}` = '{}';",
        escape_sql_literal(record_id)
    )))
}

/// 构建 MySQL DELETE 日志 SQL。
fn build_delete_preview_sql(table_name: &str, primary_key: &str, record_id: &str) -> String {
    format!(
        "DELETE FROM `{table_name}` WHERE `{primary_key}` = '{}';",
        escape_sql_literal(record_id)
    )
}

/// 校验 MySQL update/delete 的影响行数，0 行命中视为业务失败而不是伪成功。
fn ensure_rows_affected_or_fail(
    operation_type: &str,
    record_locator: &str,
    rows_affected: u64,
) -> Result<u64, AppError> {
    if rows_affected == 0 {
        return Err(AppError::Biz(format!(
            "MySQL {operation_type} 未命中任何记录：record_locator={record_locator}，本次操作已回滚。"
        )));
    }
    Ok(rows_affected)
}

/// 执行 INSERT 语句（支持 pool 或 transaction 执行器）。
async fn execute_insert<'a, E>(
    executor: E,
    table_name: &str,
    values: HashMap<String, Value>,
) -> Result<u64, AppError>
where
    E: sqlx::Executor<'a, Database = MySql>,
{
    if values.is_empty() {
        return Err(AppError::Biz("新增记录字段不能为空".to_string()));
    }
    let entries = collect_sorted_entries(values)?;

    let mut builder = QueryBuilder::<MySql>::new(format!("INSERT INTO `{table_name}` ("));
    for (index, (key, _)) in entries.iter().enumerate() {
        if index > 0 {
            builder.push(", ");
        }
        builder.push("`").push(key).push("`");
    }
    builder.push(") VALUES (");
    for (index, (_, value)) in entries.iter().enumerate() {
        if index > 0 {
            builder.push(", ");
        }
        if is_mysql_default_marker(value) {
            builder.push("DEFAULT");
        } else {
            push_bind_json_value(&mut builder, value);
        }
    }
    builder.push(")");

    let result = builder
        .build()
        .execute(executor)
        .await
        .map_err(|error| AppError::Db(format!("新增 MySQL 记录失败: {error}")))?;
    Ok(result.rows_affected())
}

/// 执行 UPDATE 语句（支持 pool 或 transaction 执行器）。
async fn execute_update<'a, E>(
    executor: E,
    table_name: &str,
    primary_key: &str,
    record_id: &str,
    values: HashMap<String, Value>,
) -> Result<u64, AppError>
where
    E: sqlx::Executor<'a, Database = MySql>,
{
    if values.is_empty() {
        return Ok(0);
    }
    let entries = collect_sorted_entries(values)?;

    let mut builder = QueryBuilder::<MySql>::new(format!("UPDATE `{table_name}` SET "));
    for (index, (key, value)) in entries.iter().enumerate() {
        if index > 0 {
            builder.push(", ");
        }
        builder.push("`").push(key).push("` = ");
        if is_mysql_default_marker(value) {
            builder.push("DEFAULT");
        } else {
            push_bind_json_value(&mut builder, value);
        }
    }
    builder.push(" WHERE `").push(primary_key).push("` = ");
    builder.push_bind(record_id);

    let result = builder
        .build()
        .execute(executor)
        .await
        .map_err(|error| AppError::Db(format!("更新 MySQL 记录失败: {error}")))?;
    ensure_rows_affected_or_fail("update", record_id, result.rows_affected())
}

/// 执行 DELETE 语句（支持 pool 或 transaction 执行器）。
async fn execute_delete<'a, E>(
    executor: E,
    table_name: &str,
    primary_key: &str,
    record_id: &str,
) -> Result<u64, AppError>
where
    E: sqlx::Executor<'a, Database = MySql>,
{
    let mut builder = QueryBuilder::<MySql>::new(format!(
        "DELETE FROM `{table_name}` WHERE `{primary_key}` = "
    ));
    builder.push_bind(record_id);
    let result = builder
        .build()
        .execute(executor)
        .await
        .map_err(|error| AppError::Db(format!("删除 MySQL 记录失败: {error}")))?;
    ensure_rows_affected_or_fail("delete", record_id, result.rows_affected())
}

/// 将 JSON 值绑定到 SQL 参数（优先保留数字/布尔类型）。
fn push_bind_json_value(builder: &mut QueryBuilder<'_, MySql>, value: &Value) {
    match value {
        Value::Null => {
            builder.push_bind(Option::<String>::None);
        }
        Value::Bool(item) => {
            builder.push_bind(*item);
        }
        Value::Number(item) => {
            if let Some(v) = item.as_i64() {
                builder.push_bind(v);
            } else if let Some(v) = item.as_u64() {
                builder.push_bind(v);
            } else if let Some(v) = item.as_f64() {
                builder.push_bind(v);
            } else {
                builder.push_bind(item.to_string());
            }
        }
        Value::String(item) => {
            builder.push_bind(item.clone());
        }
        // 复杂结构首版序列化为 JSON 字符串，避免直接丢失数据。
        Value::Array(_) | Value::Object(_) => {
            builder.push_bind(value.to_string());
        }
    };
}

/// 从查询结果首行提取各列原始顺序（按数据库返回列序排列，避免 HashMap 序列化打乱顺序）。
fn extract_mysql_result_columns(rows: &[MySqlRow]) -> Option<Vec<String>> {
    let first_row = rows.first()?;
    let columns: Vec<String> = first_row
        .columns()
        .iter()
        .map(|column| column.name().to_string())
        .filter(|name| !name.is_empty())
        .collect();
    if columns.is_empty() {
        None
    } else {
        Some(columns)
    }
}

/// 从查询结果首行提取各列运行时类型映射（优先保留表元数据中的精确列类型）。
fn extract_mysql_result_column_types(
    rows: &[MySqlRow],
    actual_column_types: Option<&HashMap<String, String>>,
) -> Option<HashMap<String, String>> {
    let first_row = rows.first()?;
    let mut map = HashMap::with_capacity(first_row.columns().len());
    for column in first_row.columns() {
        let name = column.name().to_string();
        let resolved = actual_column_types
            .and_then(|types| types.get(&name))
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| column.type_info().name().to_ascii_lowercase());
        if !resolved.is_empty() {
            map.insert(name, resolved);
        }
    }
    if map.is_empty() {
        None
    } else {
        Some(map)
    }
}

/// 列表查询时单单元格内联返回的最大字符数，超出则截断并按需按主键拉取完整内容。
const MAX_INLINE_CELL_CHARS: usize = 4096;

/// 将数据库行转换为 JSON 记录（对超大字段做截断预览并记录 `__truncatedFields` 元信息）。
fn row_to_json_record(
    row: &MySqlRow,
    actual_column_types: Option<&HashMap<String, String>>,
) -> HashMap<String, Value> {
    let mut item = HashMap::new();
    let mut truncated_fields = serde_json::Map::new();
    for column in row.columns() {
        let name = column.name().to_string();
        let runtime_type = column.type_info().name().to_string();
        let mysql_type = resolve_mysql_result_type(&name, &runtime_type, actual_column_types);
        let value = row_try_get_json_value(row, &name, &mysql_type);
        let final_value = match value {
            Value::String(text) => {
                let total_chars = text.chars().count();
                if total_chars > MAX_INLINE_CELL_CHARS {
                    let preview: String = text.chars().take(MAX_INLINE_CELL_CHARS).collect();
                    truncated_fields
                        .insert(name.clone(), Value::Number((total_chars as u64).into()));
                    Value::String(format!("{preview}…"))
                } else {
                    Value::String(text)
                }
            }
            other => other,
        };
        item.insert(name, final_value);
    }
    if !truncated_fields.is_empty() {
        item.insert(
            "__truncatedFields".to_string(),
            Value::Object(truncated_fields),
        );
    }
    item
}

/// 为结果列选择最终解码类型：优先使用表字段真实类型，避免 sqlx 将 tinyint(1) 报成 BOOLEAN。
fn resolve_mysql_result_type(
    column_name: &str,
    runtime_type: &str,
    actual_column_types: Option<&HashMap<String, String>>,
) -> String {
    if let Some(actual_type) = actual_column_types.and_then(|types| types.get(column_name)) {
        return normalize_mysql_type_name(actual_type);
    }
    normalize_mysql_type_name(runtime_type)
}

/// 从对象 describe 中提取字段真实类型映射；仅在表名匹配时启用，避免跨表缓存误用到当前结果集。
fn build_column_type_map_from_describe(
    describe: Option<&ObjectDescribe>,
) -> Option<HashMap<String, String>> {
    let describe = describe?;

    let mut column_types = HashMap::with_capacity(describe.fields.len());
    for field in &describe.fields {
        let column_type = field
            .metadata
            .get("columnType")
            .and_then(|value| value.as_str())
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .unwrap_or(field.data_type.as_str());
        column_types.insert(field.name.clone(), column_type.to_string());
    }
    Some(column_types)
}

/// 读取列值并做类型映射（按 MySQL 列类型优先解码，避免日期/时间被误读为空）。
pub(crate) fn row_try_get_json_value(row: &MySqlRow, column_name: &str, mysql_type: &str) -> Value {
    let normalized = normalize_mysql_type_name(mysql_type);

    if is_mysql_date_type(&normalized) {
        if let Ok(value) = row.try_get::<Option<NaiveDate>, _>(column_name) {
            return value
                .map(|item| Value::String(item.format("%Y-%m-%d").to_string()))
                .unwrap_or(Value::Null);
        }
        // 兜底：兼容 MySQL 零值日期（如 0000-00-00），避免被后续二进制分支误格式化。
        if let Ok(value) = row.try_get::<Option<String>, _>(column_name) {
            return value.map(Value::String).unwrap_or(Value::Null);
        }
    }

    if is_mysql_datetime_type(&normalized) {
        if let Ok(value) = row.try_get::<Option<NaiveDateTime>, _>(column_name) {
            return value
                .map(|item| Value::String(item.format("%Y-%m-%d %H:%M:%S%.f").to_string()))
                .unwrap_or(Value::Null);
        }
        // 兜底：兼容 MySQL 零值日期时间（如 0000-00-00 00:00:00）。
        if let Ok(value) = row.try_get::<Option<String>, _>(column_name) {
            return value.map(Value::String).unwrap_or(Value::Null);
        }
    }

    if is_mysql_time_type(&normalized) {
        if let Ok(value) = row.try_get::<Option<MySqlTime>, _>(column_name) {
            return value
                .map(format_mysql_time_value)
                .map(Value::String)
                .unwrap_or(Value::Null);
        }
        if let Ok(value) = row.try_get::<Option<NaiveTime>, _>(column_name) {
            return value
                .map(|item| Value::String(item.format("%H:%M:%S%.f").to_string()))
                .unwrap_or(Value::Null);
        }
    }

    if is_mysql_bool_type(&normalized) {
        if let Ok(value) = row.try_get::<Option<bool>, _>(column_name) {
            // 仅在真实字段类型确认为 bool/boolean 时才走这里；tinyint(1) 会先被表元数据纠正回整数类型。
            return value
                .map(|item| bool_to_json_number(item))
                .unwrap_or(Value::Null);
        }
    }

    if is_mysql_signed_integer_type(&normalized) {
        if let Ok(value) = row.try_get::<Option<i64>, _>(column_name) {
            return value
                .map(|item| {
                    // 超过 JS Number 安全整数范围（2^53 - 1）的有符号 BIGINT 按字符串返回，避免前端雪花 ID 等大整数精度丢失。
                    if item.abs() > 9_007_199_254_740_991 {
                        Value::String(item.to_string())
                    } else {
                        Value::Number(item.into())
                    }
                })
                .unwrap_or(Value::Null);
        }
    }

    if is_mysql_unsigned_integer_type(&normalized) {
        if let Ok(value) = row.try_get::<Option<u64>, _>(column_name) {
            // BIGINT UNSIGNED 可能超过 JS Number 安全整数范围，统一按字符串返回避免前端精度丢失。
            if normalized == "bigint unsigned" {
                return value
                    .map(|item| Value::String(item.to_string()))
                    .unwrap_or(Value::Null);
            }
            return value
                .map(|item| Value::Number(serde_json::Number::from(item)))
                .unwrap_or(Value::Null);
        }
    }

    if is_mysql_decimal_type(&normalized) {
        if let Ok(value) = row.try_get::<Option<String>, _>(column_name) {
            return value.map(Value::String).unwrap_or(Value::Null);
        }
        if let Ok(value) = row.try_get::<Option<f64>, _>(column_name) {
            return value
                .and_then(serde_json::Number::from_f64)
                .map(Value::Number)
                .unwrap_or(Value::Null);
        }
    }

    if is_mysql_float_type(&normalized) {
        if let Ok(value) = row.try_get::<Option<f64>, _>(column_name) {
            return value
                .and_then(serde_json::Number::from_f64)
                .map(Value::Number)
                .unwrap_or(Value::Null);
        }
    }

    // YEAR 按数字展示，避免被字符串比较影响排序行为。
    if normalized == "year" {
        if let Ok(value) = row.try_get::<Option<i32>, _>(column_name) {
            return value
                .map(|item| Value::Number(item.into()))
                .unwrap_or(Value::Null);
        }
    }

    // JSON 优先解码为结构化值，前端可直接展示对象/数组内容。
    if is_mysql_json_type(&normalized) {
        if let Ok(value) = row.try_get::<Option<Json<Value>>, _>(column_name) {
            return value.map(|item| item.0).unwrap_or(Value::Null);
        }
        if let Ok(value) = row.try_get::<Option<String>, _>(column_name) {
            return value.map(Value::String).unwrap_or(Value::Null);
        }
    }

    if is_mysql_textual_type(&normalized) {
        if let Ok(value) = row.try_get::<Option<String>, _>(column_name) {
            return value.map(Value::String).unwrap_or(Value::Null);
        }
    }

    if is_mysql_binary_type(&normalized) {
        if let Ok(value) = row.try_get::<Option<Vec<u8>>, _>(column_name) {
            return value
                .map(|bytes| {
                    if normalized == "bit" {
                        return Value::String(format_mysql_bit_value(&bytes));
                    }
                    if is_mysql_geometry_type(&normalized) {
                        return Value::String(format_mysql_geometry_value(&bytes));
                    }
                    Value::String(format_mysql_binary_value(&bytes))
                })
                .unwrap_or(Value::Null);
        }
    }

    // 兜底顺序：按最常见标量再尝试一次，防止驱动类型名与预期不一致导致丢值。
    if let Ok(value) = row.try_get::<Option<i64>, _>(column_name) {
        return value
            .map(|item| {
                if item.abs() > 9_007_199_254_740_991 {
                    Value::String(item.to_string())
                } else {
                    Value::Number(item.into())
                }
            })
            .unwrap_or(Value::Null);
    }
    if let Ok(value) = row.try_get::<Option<u64>, _>(column_name) {
        return value
            .map(|item| {
                if item > 9_007_199_254_740_991 {
                    Value::String(item.to_string())
                } else {
                    Value::Number(serde_json::Number::from(item))
                }
            })
            .unwrap_or(Value::Null);
    }
    if let Ok(value) = row.try_get::<Option<f64>, _>(column_name) {
        return value
            .and_then(serde_json::Number::from_f64)
            .map(Value::Number)
            .unwrap_or(Value::Null);
    }
    if let Ok(value) = row.try_get::<Option<bool>, _>(column_name) {
        return value
            .map(|item| bool_to_json_number(item))
            .unwrap_or(Value::Null);
    }
    if let Ok(value) = row.try_get::<Option<String>, _>(column_name) {
        return value.map(Value::String).unwrap_or(Value::Null);
    }
    if let Ok(value) = row.try_get::<Option<Vec<u8>>, _>(column_name) {
        return value
            .map(|bytes| Value::String(format_mysql_binary_value(&bytes)))
            .unwrap_or(Value::Null);
    }
    Value::Null
}

/// 标准化 MySQL 列类型名，统一转小写并压缩空白字符。
fn normalize_mysql_type_name(raw: &str) -> String {
    let mut normalized = String::with_capacity(raw.len());
    let mut paren_depth = 0usize;
    for ch in raw.chars() {
        match ch {
            '(' => {
                paren_depth += 1;
            }
            ')' => {
                paren_depth = paren_depth.saturating_sub(1);
            }
            _ if paren_depth == 0 => normalized.push(ch),
            _ => {}
        }
    }
    normalized
        .split_whitespace()
        .filter(|item| !item.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

/// 判断是否为 DATE 类型。
fn is_mysql_date_type(mysql_type: &str) -> bool {
    mysql_type == "date"
}

/// 判断是否为 DATETIME/TIMESTAMP 类型。
fn is_mysql_datetime_type(mysql_type: &str) -> bool {
    mysql_type == "datetime" || mysql_type == "timestamp"
}

/// 判断是否为 TIME 类型。
fn is_mysql_time_type(mysql_type: &str) -> bool {
    mysql_type == "time"
}

/// 判断是否为布尔语义类型。
fn is_mysql_bool_type(mysql_type: &str) -> bool {
    mysql_type == "bool" || mysql_type == "boolean"
}

/// 判断是否为有符号整数类型。
fn is_mysql_signed_integer_type(mysql_type: &str) -> bool {
    matches!(
        mysql_type,
        "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint"
    )
}

/// 判断是否为无符号整数类型。
fn is_mysql_unsigned_integer_type(mysql_type: &str) -> bool {
    matches!(
        mysql_type,
        "tinyint unsigned"
            | "smallint unsigned"
            | "mediumint unsigned"
            | "int unsigned"
            | "integer unsigned"
            | "bigint unsigned"
    )
}

/// 判断是否为定点数类型。
fn is_mysql_decimal_type(mysql_type: &str) -> bool {
    matches!(mysql_type, "decimal" | "newdecimal" | "numeric")
}

/// 判断是否为浮点数类型。
fn is_mysql_float_type(mysql_type: &str) -> bool {
    matches!(mysql_type, "float" | "double" | "real")
}

/// 判断是否为 JSON 类型。
fn is_mysql_json_type(mysql_type: &str) -> bool {
    mysql_type == "json"
}

/// 判断是否为文本语义类型（含枚举与集合）。
fn is_mysql_textual_type(mysql_type: &str) -> bool {
    matches!(
        mysql_type,
        "char" | "varchar" | "tinytext" | "text" | "mediumtext" | "longtext" | "enum" | "set"
    )
}

/// 判断是否为二进制语义类型。
fn is_mysql_binary_type(mysql_type: &str) -> bool {
    matches!(
        mysql_type,
        "binary"
            | "varbinary"
            | "tinyblob"
            | "blob"
            | "mediumblob"
            | "longblob"
            | "bit"
            | "geometry"
            | "point"
            | "linestring"
            | "polygon"
            | "multipoint"
            | "multilinestring"
            | "multipolygon"
            | "geometrycollection"
    )
}

/// 判断是否为空间类型（几何对象）。
fn is_mysql_geometry_type(mysql_type: &str) -> bool {
    matches!(
        mysql_type,
        "geometry"
            | "point"
            | "linestring"
            | "polygon"
            | "multipoint"
            | "multilinestring"
            | "multipolygon"
            | "geometrycollection"
    )
}

/// MySQL TIME 文本格式化：支持负值与 24 小时以上区间。
fn format_mysql_time_value(value: MySqlTime) -> String {
    let sign = if value.sign() == MySqlTimeSign::Negative {
        "-"
    } else {
        ""
    };
    let base = format!(
        "{sign}{:02}:{:02}:{:02}",
        value.hours(),
        value.minutes(),
        value.seconds()
    );
    let microseconds = value.microseconds();
    if microseconds == 0 {
        return base;
    }
    let fraction = format!("{microseconds:06}");
    let trimmed = fraction.trim_end_matches('0');
    format!("{base}.{trimmed}")
}

/// BIT 字段可视化：输出位串并附带十六进制，便于排查二进制位值。
fn format_mysql_bit_value(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return "<BIT 0 bytes> b''".to_string();
    }
    let total_bytes = bytes.len();
    let bits = bytes
        .iter()
        .map(|item| format!("{item:08b}"))
        .collect::<Vec<_>>()
        .join("");
    format!(
        "<BIT {total_bytes} bytes> b'{bits}' ({})",
        format_hex_with_prefix(bytes, bytes.len())
    )
}

/// Geometry 字段可视化：参考 Navicat/DataGrip，展示类型占位、长度与十六进制预览。
fn format_mysql_geometry_value(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return "<GEOMETRY 0 bytes>".to_string();
    }
    let total_bytes = bytes.len();
    // MySQL 内部 Geometry 二进制通常以 4 字节 SRID 开头，后续为 WKB。
    let (srid, wkb_bytes) = parse_mysql_geometry_payload(bytes);
    let geometry_type = detect_wkb_geometry_type(wkb_bytes).unwrap_or("UNKNOWN");
    let preview = format_hex_with_prefix(wkb_bytes, 64);
    match srid {
        Some(value) => {
            format!("<GEOMETRY({geometry_type}) SRID={value}, {total_bytes} bytes> {preview}")
        }
        None => format!("<GEOMETRY({geometry_type}) {total_bytes} bytes> {preview}"),
    }
}

/// 二进制字段可视化：参考 Navicat/DataGrip，展示类型占位、长度与十六进制预览。
fn format_mysql_binary_value(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return "0x".to_string();
    }
    let total_bytes = bytes.len();
    let preview = format_hex_with_prefix(bytes, 64);
    if total_bytes > 64 {
        return format!("<BINARY {total_bytes} bytes> {preview}");
    }
    preview
}

/// 将字节数组格式化为带 0x 前缀的十六进制字符串，并支持截断预览。
fn format_hex_with_prefix(bytes: &[u8], max_bytes: usize) -> String {
    if bytes.is_empty() {
        return "0x".to_string();
    }
    let take = bytes.len().min(max_bytes);
    let mut output = String::from("0x");
    for byte in &bytes[..take] {
        output.push_str(&format!("{byte:02X}"));
    }
    if bytes.len() > max_bytes {
        output.push_str("...");
    }
    output
}

/// 解析 MySQL Geometry 负载：优先识别 SRID + WKB，失败时回退原始字节。
fn parse_mysql_geometry_payload(bytes: &[u8]) -> (Option<u32>, &[u8]) {
    if bytes.len() < 5 {
        return (None, bytes);
    }
    // WKB 起始字节应为 0 或 1（字节序标记），若第 5 字节不满足则认为无 SRID 头。
    if bytes[4] != 0 && bytes[4] != 1 {
        return (None, bytes);
    }
    let srid = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    (Some(srid), &bytes[4..])
}

/// 识别 WKB 几何类型名：用于显示 `<GEOMETRY(type)>` 头部标签。
fn detect_wkb_geometry_type(wkb: &[u8]) -> Option<&'static str> {
    if wkb.len() < 5 {
        return None;
    }
    let byte_order = wkb[0];
    let code = match byte_order {
        0 => u32::from_be_bytes([wkb[1], wkb[2], wkb[3], wkb[4]]),
        1 => u32::from_le_bytes([wkb[1], wkb[2], wkb[3], wkb[4]]),
        _ => return None,
    };
    // 兼容常见 EWKB 扩展标志位，仅保留低 16 位基础类型码。
    let base_code = code & 0xFFFF;
    match base_code {
        1 => Some("POINT"),
        2 => Some("LINESTRING"),
        3 => Some("POLYGON"),
        4 => Some("MULTIPOINT"),
        5 => Some("MULTILINESTRING"),
        6 => Some("MULTIPOLYGON"),
        7 => Some("GEOMETRYCOLLECTION"),
        _ => None,
    }
}

/// 将布尔值转换为 JSON 数字（false=0, true=1），与 MySQL tinyint 语义对齐。
fn bool_to_json_number(value: bool) -> Value {
    Value::Number(serde_json::Number::from(if value { 1 } else { 0 }))
}

/// 识别字符串是否为安全标识符，仅允许字母/数字/下划线。
pub(crate) fn ensure_safe_identifier(raw: &str, label: &str) -> Result<String, AppError> {
    let normalized = raw.trim().to_string();
    if normalized.is_empty() {
        return Err(AppError::Biz(format!("{label} 不能为空")));
    }
    if normalized
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
    {
        return Ok(normalized);
    }
    Err(AppError::Biz(format!(
        "{label} 包含非法字符，仅允许字母/数字/下划线: {raw}"
    )))
}

/// 将 JSON 值转换为字符串（用于返回新记录主键）。
fn value_to_string(value: &Value) -> String {
    match value {
        Value::Null => "".to_string(),
        Value::Bool(item) => item.to_string(),
        Value::Number(item) => item.to_string(),
        Value::String(item) => item.clone(),
        Value::Array(_) | Value::Object(_) => value.to_string(),
    }
}

/// 读取指定列并统一解码为字符串：兼容 VARCHAR/VARBINARY 等差异返回类型。
pub(crate) fn decode_row_string(
    row: &MySqlRow,
    index: usize,
    label: &str,
) -> Result<String, AppError> {
    if let Ok(value) = row.try_get::<String, _>(index) {
        return Ok(value);
    }
    if let Ok(value) = row.try_get::<Vec<u8>, _>(index) {
        return Ok(String::from_utf8_lossy(&value).to_string());
    }
    Err(AppError::Db(format!("读取{label}失败: 无法解码为字符串")))
}

/// 读取可空字符串列：兼容数据库返回 VARCHAR/VARBINARY 与 NULL。
pub(crate) fn decode_optional_row_string(row: &MySqlRow, index: usize) -> Option<String> {
    if let Ok(value) = row.try_get::<Option<String>, _>(index) {
        return value;
    }
    if let Ok(value) = row.try_get::<Option<Vec<u8>>, _>(index) {
        return value.map(|bytes| String::from_utf8_lossy(&bytes).to_string());
    }
    None
}

/// 控制台 SQL 事务语义分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConsoleSqlAction {
    /// 显式开启事务（BEGIN / START TRANSACTION）。
    Begin,
    /// 显式提交事务（COMMIT）。
    Commit,
    /// 显式回滚事务（ROLLBACK）。
    Rollback,
    /// 会触发 MySQL 隐式提交的 DDL 语句（CREATE / ALTER / DROP / TRUNCATE / RENAME）。
    Ddl,
    /// 只读查询语句（SELECT / SHOW / EXPLAIN / DESCRIBE / WITH，不含锁表子句）。
    ReadOnly,
    /// 写操作或其他需进入事务的语句（INSERT / UPDATE / DELETE / REPLACE 等）。
    Write,
}

/// 剥离前导空白与 SQL 注释后，识别控制台语句的事务语义类型。
fn classify_console_sql(sql: &str) -> ConsoleSqlAction {
    let mut rest = sql.trim_start();
    loop {
        if rest.starts_with("--") || rest.starts_with('#') {
            if let Some(pos) = rest.find('\n') {
                rest = rest[pos + 1..].trim_start();
                continue;
            }
            return ConsoleSqlAction::ReadOnly;
        }
        if rest.starts_with("/*") {
            if let Some(pos) = rest.find("*/") {
                rest = rest[pos + 2..].trim_start();
                continue;
            }
            return ConsoleSqlAction::ReadOnly;
        }
        break;
    }

    let upper = rest.to_ascii_uppercase();
    let first_word = upper
        .split(|ch: char| ch.is_whitespace() || ch == ';' || ch == '(')
        .next()
        .unwrap_or("");

    match first_word {
        "BEGIN" => ConsoleSqlAction::Begin,
        "START" if upper.starts_with("START TRANSACTION") => ConsoleSqlAction::Begin,
        "COMMIT" => ConsoleSqlAction::Commit,
        "ROLLBACK" => {
            if upper.contains("TO SAVEPOINT") || upper.starts_with("ROLLBACK TO ") {
                ConsoleSqlAction::Write
            } else {
                ConsoleSqlAction::Rollback
            }
        }
        "CREATE" | "ALTER" | "DROP" | "TRUNCATE" | "RENAME" => ConsoleSqlAction::Ddl,
        "SHOW" | "EXPLAIN" | "DESCRIBE" | "DESC" => ConsoleSqlAction::ReadOnly,
        "SELECT" | "WITH" => {
            if upper.contains("FOR UPDATE") || upper.contains("LOCK IN SHARE MODE") {
                ConsoleSqlAction::Write
            } else {
                ConsoleSqlAction::ReadOnly
            }
        }
        _ => ConsoleSqlAction::Write,
    }
}

/// 判定 MySQL 查询结果是否允许控制台行内编辑，并返回来源表与主键元信息。
fn build_mysql_result_edit_meta(
    trimmed_query: &str,
    inferred_table: Option<&str>,
    inferred_primary_key: Option<&str>,
    records: &[HashMap<String, Value>],
) -> QueryResultEditMeta {
    let normalized = trimmed_query
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let lower = normalized.to_ascii_lowercase();
    let table_name = inferred_table
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string);
    let pk_fields = inferred_primary_key
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|pk| vec![pk.to_string()])
        .unwrap_or_default();

    // 行内注释：仅允许单表简单 SELECT，遇到 JOIN、UNION、聚合、去重或非 SELECT 语句时保守判为只读。
    if !lower.starts_with("select ") {
        return QueryResultEditMeta {
            source_table: table_name,
            primary_key_fields: pk_fields,
            editable: false,
            readonly_reason: Some("仅单表 SELECT 查询结果支持行内编辑。".to_string()),
        };
    }

    let has_complex_keyword = [
        " join ",
        " union ",
        " group by ",
        " having ",
        " distinct ",
        " into ",
        " procedure ",
    ]
    .iter()
    .any(|kw| lower.contains(kw));
    if has_complex_keyword {
        return QueryResultEditMeta {
            source_table: table_name,
            primary_key_fields: pk_fields,
            editable: false,
            readonly_reason: Some(
                "当前语句包含多表关联、分组或去重，无法定位单表行更新，已设为只读。".to_string(),
            ),
        };
    }

    let Some(table) = table_name.clone() else {
        return QueryResultEditMeta {
            source_table: None,
            primary_key_fields: pk_fields,
            editable: false,
            readonly_reason: Some("未能识别单一来源表，已设为只读。".to_string()),
        };
    };

    let Some(pk) = pk_fields.first().cloned() else {
        return QueryResultEditMeta {
            source_table: Some(table),
            primary_key_fields: Vec::new(),
            editable: false,
            readonly_reason: Some(
                "当前表缺少单列主键，无法安全定位行更新，已设为只读。".to_string(),
            ),
        };
    };

    // 行内注释：若结果集非空但未查询主键列（例如 SELECT name FROM users），禁止编辑。
    if let Some(first_row) = records.first() {
        if !first_row.contains_key(&pk) {
            return QueryResultEditMeta {
                source_table: Some(table),
                primary_key_fields: vec![pk.clone()],
                editable: false,
                readonly_reason: Some(format!(
                    "查询结果未包含主键列 `{pk}`，无法定位行更新，已设为只读。"
                )),
            };
        }
    }

    QueryResultEditMeta {
        source_table: Some(table),
        primary_key_fields: vec![pk],
        editable: true,
        readonly_reason: None,
    }
}

/// 构造仅包含受影响行数的空结果集（用于 BEGIN / COMMIT / ROLLBACK）。
fn empty_affected_result(rows_affected: u64) -> QueryResult {
    let mut summary = HashMap::new();
    summary.insert("affectedRows".to_string(), Value::from(rows_affected));
    QueryResult {
        total_size: usize::try_from(rows_affected).unwrap_or(0),
        records: vec![summary],
        columns: None,
        column_types: None,
        result_meta: None,
        executed_sql: None,
        rows_affected: Some(i64::try_from(rows_affected).unwrap_or(0)),
    }
}

/// 在指定 MySQL 连接上执行已编译的参数化变更语句集合（单事务与会话事务共用）。
async fn run_compiled_statements_on_conn(
    conn: &mut sqlx::mysql::MySqlConnection,
    statements: &[crate::services::mutation_plan_service::CompiledMutationStatement],
) -> Result<MutationExecutionResult, AppError> {
    use crate::services::mutation_plan_service::CompiledSqlFragment;
    let mut create_count = 0usize;
    let mut update_count = 0usize;
    let mut delete_count = 0usize;
    let mut execution_items: Vec<MutationExecutionItem> = Vec::with_capacity(statements.len());

    for stmt in statements {
        let mut builder = QueryBuilder::<MySql>::new("");
        for fragment in &stmt.fragments {
            match fragment {
                CompiledSqlFragment::Literal(text) => {
                    builder.push(text);
                }
                CompiledSqlFragment::Bind(value) => {
                    push_bind_json_value(&mut builder, value);
                }
            }
        }
        let done = builder.build().execute(&mut *conn).await.map_err(|error| {
            AppError::Biz(format!(
                "MySQL {} 失败：operation_index={}，原因：{error}",
                stmt.op, stmt.operation_index
            ))
        })?;
        let rows_affected = if stmt.op == "update" || stmt.op == "delete" {
            ensure_rows_affected_or_fail(&stmt.op, &stmt.row_locator, done.rows_affected())?
        } else {
            done.rows_affected()
        };
        match stmt.op.as_str() {
            "create" => create_count += 1,
            "update" => update_count += 1,
            "delete" => delete_count += 1,
            _ => {}
        }
        execution_items.push(MutationExecutionItem {
            op: stmt.op.clone(),
            operation_index: stmt.operation_index,
            row_locator: stmt.row_locator.clone(),
            rows_affected,
            success: true,
            preview_sql: stmt.preview_sql.clone(),
            error: String::new(),
        });
    }

    Ok(MutationExecutionResult {
        create_count,
        update_count,
        delete_count,
        items: execution_items,
    })
}

/// 记录未提交语句摘要（截断超长文本并限制最大保留 100 条）。
fn push_uncommitted_sql_summary(list: &mut Vec<String>, sql: &str) {
    let compact = sql.split_whitespace().collect::<Vec<_>>().join(" ");
    let summary: String = compact.chars().take(160).collect();
    if list.len() >= 100 {
        list.remove(0);
    }
    list.push(summary);
}

/// 确保控制台会话已绑定物理连接并开启事务。
async fn ensure_session_transaction_started(
    pool: &MySqlPool,
    session: &mut crate::drivers::connection_manager::ConsoleTxSession,
) -> Result<(), AppError> {
    if session.conn.is_none() {
        let conn = pool
            .acquire()
            .await
            .map_err(|error| AppError::Db(format!("获取 MySQL 会话连接失败: {error}")))?;
        session.conn = Some(conn);
    }
    if !session.in_transaction {
        if let Some(conn) = session.conn.as_mut() {
            // 行内注释：事务控制语句直接传 &str 给 Executor::execute 走文本协议 COM_QUERY，避免 MySQL 1295 预处理协议限制。
            sqlx::Executor::execute(&mut **conn, "SET autocommit = 0")
                .await
                .map_err(|error| AppError::Db(format!("关闭 MySQL 自动提交失败: {error}")))?;
            sqlx::Executor::execute(&mut **conn, "START TRANSACTION")
                .await
                .map_err(|error| AppError::Db(format!("开启 MySQL 事务失败: {error}")))?;
            session.in_transaction = true;
        }
    }
    Ok(())
}

/// 在任意 sqlx 执行器（连接池或独占会话连接）上执行 SQL 并映射为统一 `QueryResult`。
async fn execute_query_on_executor<'e, E>(
    executor: E,
    pool: &MySqlPool,
    config: &MySqlSourceConfig,
    trimmed_query: &str,
    describe: Option<&ObjectDescribe>,
) -> Result<QueryResult, AppError>
where
    E: sqlx::Executor<'e, Database = MySql>,
{
    if !is_result_set_query(trimmed_query) {
        let done = sqlx::query(trimmed_query)
            .execute(executor)
            .await
            .map_err(|error| AppError::Db(format!("执行 MySQL 语句失败: {error}")))?;
        let rows_affected = done.rows_affected();
        let last_insert_id = done.last_insert_id();
        let mut summary = HashMap::new();
        summary.insert("affectedRows".to_string(), Value::from(rows_affected));
        if last_insert_id > 0 {
            summary.insert("lastInsertId".to_string(), Value::from(last_insert_id));
        }
        return Ok(QueryResult {
            total_size: usize::try_from(rows_affected).unwrap_or(0),
            records: vec![summary],
            columns: None,
            column_types: None,
            result_meta: None,
            executed_sql: Some(trimmed_query.to_string()),
            rows_affected: Some(i64::try_from(rows_affected).unwrap_or(0)),
        });
    }

    let inferred_table = infer_table_name_from_query(trimmed_query);
    let inferred_primary_key = if let Some(table_name) = inferred_table.as_deref() {
        resolve_primary_key_column(pool, config, table_name)
            .await
            .ok()
    } else {
        None
    };
    let inferred_column_types = build_column_type_map_from_describe(describe);
    let has_paginated_clause =
        supports_total_count_rewrite(trimmed_query) && has_top_level_limit_or_offset(trimmed_query);
    let mut executed_sql_parts: Vec<String> = Vec::new();
    let total_size = if has_paginated_clause {
        let count_query = build_total_count_query(trimmed_query);
        executed_sql_parts.push(count_query.clone());
        let total_count: i64 = sqlx::query_scalar(&count_query)
            .fetch_one(pool)
            .await
            .map_err(|error| AppError::Db(format!("执行 MySQL 总数统计失败: {error}")))?;
        usize::try_from(total_count.max(0)).unwrap_or(0)
    } else {
        0
    };
    executed_sql_parts.push(trimmed_query.to_string());

    let rows = sqlx::query(trimmed_query)
        .fetch_all(executor)
        .await
        .map_err(|error| AppError::Db(format!("执行 MySQL 查询失败: {error}")))?;

    let columns = extract_mysql_result_columns(&rows);
    let column_types = extract_mysql_result_column_types(&rows, inferred_column_types.as_ref());
    let mut records = Vec::with_capacity(rows.len());
    for row in rows {
        let mut item = row_to_json_record(&row, inferred_column_types.as_ref());
        if !item.contains_key("Id") {
            if let Some(pk) = inferred_primary_key.as_ref() {
                if let Some(value) = item.get(pk).cloned() {
                    item.insert("Id".to_string(), value);
                }
            }
        }
        records.push(item);
    }

    let result_meta = build_mysql_result_edit_meta(
        trimmed_query,
        inferred_table.as_deref(),
        inferred_primary_key.as_deref(),
        &records,
    );

    Ok(QueryResult {
        total_size: if has_paginated_clause {
            total_size
        } else {
            records.len()
        },
        records,
        columns,
        column_types,
        result_meta: Some(result_meta),
        executed_sql: Some(executed_sql_parts.join(";\n")),
        rows_affected: Some(0),
    })
}

#[cfg(test)]
mod tests {
    use super::{
        build_column_type_map_from_describe, build_delete_preview_sql, build_insert_preview_sql,
        build_total_count_query, build_update_preview_sql, ensure_rows_affected_or_fail,
        infer_mysql_field_write_capability, normalize_create_values, normalize_mysql_type_name,
        normalize_update_values, resolve_mysql_result_type, strip_top_level_limit_offset_clause,
    };
    use crate::models::ObjectDescribe;
    use serde_json::{json, Value};
    use std::collections::HashMap;

    /// 构造测试用字段映射，减少样板代码。
    fn build_values(entries: &[(&str, Value)]) -> HashMap<String, Value> {
        entries
            .iter()
            .map(|(key, value)| ((*key).to_string(), value.clone()))
            .collect()
    }

    #[test]
    fn normalize_create_values_maps_id_to_real_primary_key() {
        let normalized = normalize_create_values(
            build_values(&[("Id", json!("A-100")), ("name", json!("订单A"))]),
            "order_id",
        );

        assert_eq!(normalized.get("order_id"), Some(&json!("A-100")));
        assert_eq!(normalized.get("Id"), None);
        assert_eq!(normalized.get("name"), Some(&json!("订单A")));
    }

    #[test]
    fn build_update_preview_sql_keeps_primary_key_and_skips_virtual_id_field() {
        let normalized = normalize_update_values(
            build_values(&[
                ("Id", json!("A-100")),
                ("order_id", json!("A-101")),
                ("status", json!("DONE")),
            ]),
            "order_id",
        );
        let sql = build_update_preview_sql("orders", "order_id", "A-100", normalized)
            .expect("更新日志 SQL 应该构造成功")
            .expect("存在可更新字段时应该生成 SQL");

        assert_eq!(
            sql,
            "UPDATE `orders` SET `order_id` = 'A-101', `status` = 'DONE' WHERE `order_id` = 'A-100';"
        );
    }

    #[test]
    fn ensure_rows_affected_or_fail_should_reject_zero_row_update() {
        let error = ensure_rows_affected_or_fail("update", "id=42", 0)
            .expect_err("0 行命中必须升级为业务失败");
        assert!(
            error.to_string().contains("id=42"),
            "错误信息应包含记录定位信息，便于前端提示具体失败行"
        );
    }

    #[test]
    fn build_update_preview_sql_returns_none_when_no_mutable_fields() {
        let normalized =
            normalize_update_values(build_values(&[("Id", json!("A-100"))]), "order_id");
        let sql = build_update_preview_sql("orders", "order_id", "A-100", normalized)
            .expect("无可更新字段时也不应报错");

        assert!(sql.is_none());
    }

    #[test]
    fn build_update_preview_sql_uses_default_keyword_for_default_marker() {
        let normalized = normalize_update_values(
            build_values(&[(
                "status",
                json!({
                    "__mysqlDraft": true,
                    "kind": "default"
                }),
            )]),
            "order_id",
        );
        let sql = build_update_preview_sql("orders", "order_id", "A-100", normalized)
            .expect("DEFAULT 更新日志 SQL 应该构造成功")
            .expect("存在默认值字段时应该生成 SQL");

        assert_eq!(
            sql,
            "UPDATE `orders` SET `status` = DEFAULT WHERE `order_id` = 'A-100';"
        );
    }

    #[test]
    fn preview_sql_uses_resolved_primary_key_name() {
        let normalized = normalize_create_values(
            build_values(&[("Id", json!("A-100")), ("status", json!("NEW"))]),
            "order_id",
        );
        let insert_sql =
            build_insert_preview_sql("orders", normalized).expect("新增日志 SQL 应该构造成功");
        let delete_sql = build_delete_preview_sql("orders", "order_id", "A-100");

        assert_eq!(
            insert_sql,
            "INSERT INTO `orders` (`order_id`, `status`) VALUES ('A-100', 'NEW');"
        );
        assert_eq!(
            delete_sql,
            "DELETE FROM `orders` WHERE `order_id` = 'A-100';"
        );
    }

    #[test]
    fn normalize_mysql_type_name_strips_display_width_but_keeps_base_type() {
        assert_eq!(normalize_mysql_type_name("tinyint(1)"), "tinyint");
        assert_eq!(
            normalize_mysql_type_name("tinyint(1) unsigned"),
            "tinyint unsigned"
        );
        assert_eq!(normalize_mysql_type_name("decimal(10, 2)"), "decimal");
    }

    #[test]
    fn resolve_mysql_result_type_prefers_table_metadata_for_tinyint_1_columns() {
        let mut actual_column_types = HashMap::new();
        actual_column_types.insert("status".to_string(), "tinyint(1)".to_string());

        let resolved = resolve_mysql_result_type("status", "BOOLEAN", Some(&actual_column_types));

        assert_eq!(resolved, "tinyint");
    }

    #[test]
    fn build_column_type_map_from_describe_uses_cached_mysql_column_type() {
        let describe: ObjectDescribe = serde_json::from_value(json!({
            "name": "orders",
            "label": "orders",
            "fields": [
                {
                    "name": "status",
                    "label": "status",
                    "dataType": "tinyint",
                    "nillable": true,
                    "updateable": true,
                    "createable": true,
                    "metadata": {
                        "columnType": "tinyint(1)",
                        "mysqlDataType": "tinyint"
                    }
                }
            ],
            "childRelationships": []
        }))
        .expect("测试 describe 应构造成功");

        let map = build_column_type_map_from_describe(Some(&describe))
            .expect("存在 describe 时应返回字段类型映射");

        assert_eq!(map.get("status"), Some(&"tinyint(1)".to_string()));
    }

    #[test]
    fn strip_top_level_limit_offset_clause_should_remove_root_pagination_only() {
        let normalized = strip_top_level_limit_offset_clause(
            "SELECT id, (SELECT child_id FROM child ORDER BY created_at DESC LIMIT 3) AS latest_child FROM orders ORDER BY created_at DESC LIMIT 50 OFFSET 100",
        );

        assert_eq!(
            normalized,
            "SELECT id, (SELECT child_id FROM child ORDER BY created_at DESC LIMIT 3) AS latest_child FROM orders ORDER BY created_at DESC"
        );
    }

    #[test]
    fn build_total_count_query_should_wrap_query_without_root_limit_offset() {
        let count_sql = build_total_count_query(
            "SELECT id, name FROM orders WHERE status = 'OPEN' ORDER BY created_at DESC LIMIT 50 OFFSET 100",
        );

        assert_eq!(
            count_sql,
            "SELECT COUNT(*) AS total_count FROM (SELECT id, name FROM orders WHERE status = 'OPEN') AS query_panel_total"
        );
    }

    #[test]
    fn infer_mysql_field_write_capability_allows_non_auto_increment_primary_key_update() {
        let capability = infer_mysql_field_write_capability("PRI", "", None);

        assert_eq!(capability.createable, true);
        assert_eq!(capability.updateable, true);
        assert_eq!(capability.update_readonly_reason, None);
        assert_eq!(capability.defaulted_on_create, false);
        assert_eq!(capability.is_primary_key, true);
    }

    #[test]
    fn infer_mysql_field_write_capability_disables_auto_increment_primary_key_update() {
        let capability = infer_mysql_field_write_capability("PRI", "auto_increment", None);

        assert_eq!(capability.createable, false);
        assert_eq!(capability.updateable, false);
        assert!(capability.update_readonly_reason.is_some());
        assert_eq!(capability.defaulted_on_create, true);
        assert_eq!(capability.is_primary_key, true);
        assert_eq!(capability.is_auto_increment, true);
    }

    #[test]
    fn infer_mysql_field_write_capability_disables_auto_increment_create_and_update() {
        let capability = infer_mysql_field_write_capability("", "auto_increment", None);

        assert_eq!(capability.createable, false);
        assert_eq!(capability.updateable, false);
        assert_eq!(capability.defaulted_on_create, true);
        assert_eq!(capability.is_auto_increment, true);
    }

    #[test]
    fn infer_mysql_field_write_capability_marks_generated_columns_as_readonly() {
        let capability = infer_mysql_field_write_capability(
            "",
            "DEFAULT_GENERATED on update CURRENT_TIMESTAMP",
            Some("CURRENT_TIMESTAMP"),
        );

        assert_eq!(capability.createable, false);
        assert_eq!(capability.updateable, false);
        assert_eq!(capability.defaulted_on_create, true);
        assert_eq!(capability.is_generated, true);
    }

    #[test]
    fn classify_console_sql_distinguishes_tx_ddl_readonly_and_write() {
        assert_eq!(
            super::classify_console_sql("-- comment\nSELECT * FROM users"),
            super::ConsoleSqlAction::ReadOnly
        );
        assert_eq!(
            super::classify_console_sql("SELECT * FROM users FOR UPDATE"),
            super::ConsoleSqlAction::Write
        );
        assert_eq!(
            super::classify_console_sql("UPDATE users SET name = 'a' WHERE id = 1"),
            super::ConsoleSqlAction::Write
        );
        assert_eq!(
            super::classify_console_sql("START TRANSACTION"),
            super::ConsoleSqlAction::Begin
        );
        assert_eq!(
            super::classify_console_sql("COMMIT"),
            super::ConsoleSqlAction::Commit
        );
        assert_eq!(
            super::classify_console_sql("ROLLBACK"),
            super::ConsoleSqlAction::Rollback
        );
        assert_eq!(
            super::classify_console_sql("ALTER TABLE users ADD COLUMN age INT"),
            super::ConsoleSqlAction::Ddl
        );
    }
}
