use chrono::Utc;
use serde_json::{json, Value};

use crate::ai::events::{ToolCall, ToolDefinition, ToolResult};
use crate::drivers::{DriverRegistry, ProviderCapabilities};
use crate::services::metadata_service::MetadataService;
use crate::services::plugin_package_service::{ExternalPluginManifest, PluginPackageService};
use crate::services::source_service::SourceService;
use crate::services::sql_guard::{evaluate_sql_safety, SqlGuardContext, SqlGuardDecision};
use crate::storage::Storage;
use std::path::PathBuf;

/// 单次工具返回最大字符数（防止超大结果撑爆模型上下文）。
const MAX_TOOL_OUTPUT_CHARS: usize = 12_000;

/// Agent 运行时工具上下文（封装存储、驱动注册表与写操作确认快照）。
pub struct AgentToolContext<'a> {
    /// SQLite 存储入口。
    pub storage: &'a Storage,
    /// 数据源驱动注册表。
    pub driver_registry: &'a DriverRegistry,
    /// 目标数据源 ID。
    pub source_id: String,
    /// 数据源运行环境（default / prod 等）。
    pub environment: String,
    /// 数据源是否只读。
    pub read_only: bool,
    /// 驱动能力声明矩阵。
    pub capabilities: ProviderCapabilities,
    /// 前端已确认执行的精确写操作 SQL（Fail-Closed）。
    pub confirmed_write_sql: Option<String>,
    /// 前端确认时绑定的数据源 ID 快照。
    pub confirmed_source_id: Option<String>,
    /// 外部插件安装根目录（用于查询已安装插件清单与权限）。
    pub plugins_dir: Option<PathBuf>,
}

/// 截断过长的工具文本输出。
fn truncate_tool_output(raw: String) -> String {
    if raw.chars().count() <= MAX_TOOL_OUTPUT_CHARS {
        return raw;
    }
    let prefix: String = raw.chars().take(MAX_TOOL_OUTPUT_CHARS).collect();
    format!("{prefix}\n\n... [结果已截断，请缩小查询范围或增加 LIMIT]")
}

/// 规范化 SQL 文本以便进行写确认精确比对。
pub fn normalize_sql_for_confirmation(sql: &str) -> String {
    sql.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_end_matches(';')
        .trim()
        .to_string()
}

/// 校验写操作目标快照与精确 SQL 是否匹配（Fail-Closed）。
pub fn is_write_sql_confirmed(ctx: &AgentToolContext<'_>, sql: &str) -> bool {
    if ctx.read_only {
        return false;
    }
    let Some(confirmed_source) = ctx.confirmed_source_id.as_deref() else {
        return false;
    };
    if confirmed_source.trim() != ctx.source_id.trim() {
        return false;
    }
    let Some(confirmed_sql) = ctx.confirmed_write_sql.as_deref() else {
        return false;
    };
    !confirmed_sql.trim().is_empty()
        && normalize_sql_for_confirmation(confirmed_sql) == normalize_sql_for_confirmation(sql)
}

/// 检查工具调用是否触发未确认的写/高危 SQL 或只读/生产拦截。
pub enum WriteGateCheck {
    /// 允许直接执行。
    Allowed,
    /// 被只读或生产环境策略硬拦截。
    Blocked { sql: String, reason: String },
    /// 需要前端用户二次确认后才能执行。
    NeedsConfirmation { sql: String, reason: String },
}

/// 在执行 `execute_query` 工具前进行 Fail-Closed 安全检查。
pub fn check_tool_write_gate(ctx: &AgentToolContext<'_>, call: &ToolCall) -> WriteGateCheck {
    if call.name != "execute_query" {
        return WriteGateCheck::Allowed;
    }
    let sql = call
        .arguments
        .get("sql")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    if sql.is_empty() {
        return WriteGateCheck::Allowed;
    }

    let confirmed = is_write_sql_confirmed(ctx, &sql);
    let decision = evaluate_sql_safety(
        &sql,
        &SqlGuardContext {
            environment: ctx.environment.clone(),
            read_only: ctx.read_only,
            confirmed,
        },
    );

    match decision {
        SqlGuardDecision::Allow { .. } => WriteGateCheck::Allowed,
        SqlGuardDecision::Deny { reason, .. } => WriteGateCheck::Blocked { sql, reason },
        SqlGuardDecision::RequireConfirmation { reason, .. } => {
            WriteGateCheck::NeedsConfirmation { sql, reason }
        }
    }
}

/// 根据数据源驱动能力动态构造 Agent 可用工具列表（仅元数据工具 + 控制台 SQL 调度工具，严禁直接查库回传数据）。
pub fn build_agent_tools(capabilities: &ProviderCapabilities) -> Vec<ToolDefinition> {
    let mut tools = vec![
        ToolDefinition {
            name: "list_objects".to_string(),
            description: "按关键词检索当前数据源下的表或对象列表（支持名称或标签模糊过滤）。"
                .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "keyword": { "type": "string", "description": "可选模糊搜索关键词，留空返回前 60 个对象" },
                    "limit": { "type": "integer", "description": "返回数量上限，默认 40，最大 100" }
                }
            }),
            parallel_ok: true,
        },
        ToolDefinition {
            name: "describe_object".to_string(),
            description: "获取指定表或对象的完整字段结构（列名、数据类型、是否可空、主键/读写属性及关联关系）。"
                .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "objectName": { "type": "string", "description": "目标表名或对象 API 名称" }
                },
                "required": ["objectName"]
            }),
            parallel_ok: true,
        },
        ToolDefinition {
            name: "get_current_time".to_string(),
            description: "获取当前系统 UTC 与本地时间，用于构造精确的日期时间过滤条件。".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {}
            }),
            parallel_ok: true,
        },
    ];

    if capabilities.supports_ddl {
        tools.push(ToolDefinition {
            name: "get_object_ddl".to_string(),
            description: "获取关系型数据表的建表 DDL、索引与约束定义。".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "objectName": { "type": "string", "description": "目标表名" }
                },
                "required": ["objectName"]
            }),
            parallel_ok: true,
        });
    }

    tools.push(ToolDefinition {
        name: "execute_query".to_string(),
        description: format!(
            "在当前数据源调度查询控制台窗口执行 {} 语句：所有查询与写操作均由用户面前的控制台窗口透明执行，结果不回传给模型；写操作/高危 DDL 会先触发安全确认。",
            capabilities.query_language.to_uppercase()
        ),
        parameters: json!({
            "type": "object",
            "properties": {
                "sql": { "type": "string", "description": "待调度执行的完整 SQL 或 SOQL 语句" },
                "objectName": { "type": "string", "description": "可选主表/主对象名（用于字段类型映射）" }
            },
            "required": ["sql"]
        }),
        parallel_ok: false,
    });

    if capabilities.supports_ddl {
        tools.push(ToolDefinition {
            name: "explain_query".to_string(),
            description:
                "调度查询控制台窗口对 SELECT 查询执行 EXPLAIN 执行计划分析（结果仅在控制台窗口展示，不回传给模型）。"
                    .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "sql": { "type": "string", "description": "待分析的 SELECT 查询语句" }
                },
                "required": ["sql"]
            }),
            parallel_ok: false,
        });
    }

    tools.push(ToolDefinition {
        name: "list_installed_plugins".to_string(),
        description: "查询当前已安装的插件列表、启用状态、授予权限清单、launchParamsSchema 启动参数格式及暴露的 MCP 工具（仅返回清单元信息，不含隐私 KV 数据）。".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "permission": { "type": "string", "description": "可选，按权限标识过滤（如 network:http、clipboard:write、storage、workspace:read、terminal:send、ai:provider 等）" },
                "enabledOnly": { "type": "boolean", "description": "可选，是否仅返回已启用的插件，默认 false" },
                "keyword": { "type": "string", "description": "可选，按插件 ID、名称或描述模糊搜索" }
            }
        }),
        parallel_ok: true,
    });

    tools.push(ToolDefinition {
        name: "open_plugin_tab".to_string(),
        description: "在工作区打开或激活指定插件 Tab，并可一步透传 launchParams 启动参数（调用前建议先用 list_installed_plugins 确认插件 ID 与 launchParamsSchema）。".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "pluginId": { "type": "string", "description": "目标插件 ID（如 com.datastudio.qr-code）" },
                "launchParams": {
                    "type": "object",
                    "description": "可选启动参数键值对（需遵循插件 manifest 中声明的 launchParamsSchema，例如二维码插件可传 {\"text\": \"https://example.com\"}）"
                }
            },
            "required": ["pluginId"]
        }),
        parallel_ok: false,
    });

    tools
}

/// 执行单个只读元数据工具调用（SQL 与 UI 调度工具统一在 agent_loop 中发射调度事件）。
pub async fn execute_agent_tool(ctx: &AgentToolContext<'_>, call: &ToolCall) -> ToolResult {
    let res = match call.name.as_str() {
        "list_objects" => run_list_objects(ctx, &call.arguments).await,
        "describe_object" => run_describe_object(ctx, &call.arguments).await,
        "get_object_ddl" => run_get_object_ddl(ctx, &call.arguments).await,
        "list_installed_plugins" => run_list_installed_plugins(ctx, &call.arguments),
        "get_current_time" => Ok(json!({
            "utc": Utc::now().to_rfc3339(),
            "local": chrono::Local::now().to_rfc3339()
        })
        .to_string()),
        other => Err(format!("不允许通过工具直接执行的操作: {other}")),
    };

    match res {
        Ok(content) => ToolResult {
            tool_call_id: call.id.clone(),
            tool_name: call.name.clone(),
            content: truncate_tool_output(content),
            is_error: false,
        },
        Err(err) => ToolResult {
            tool_call_id: call.id.clone(),
            tool_name: call.name.clone(),
            content: err,
            is_error: true,
        },
    }
}

/// 检索数据源对象/表列表（优先复用 SQLite 元数据缓存，未命中时自动回源）。
async fn run_list_objects(ctx: &AgentToolContext<'_>, args: &Value) -> Result<String, String> {
    let keyword = args
        .get("keyword")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(40)
        .clamp(1, 100) as usize;

    let metadata_service = MetadataService::new(ctx.storage);
    let mut objects = metadata_service
        .list_cached_objects(&ctx.source_id)
        .map_err(|e| e.to_string())?;

    if objects.is_empty() {
        let source = SourceService::new(ctx.storage)
            .get_runtime_source(&ctx.source_id)
            .map_err(|e| e.to_string())?;
        let driver = ctx
            .driver_registry
            .get(&source.source_type)
            .map_err(|e| e.to_string())?;
        objects = driver
            .list_objects(&source)
            .await
            .map_err(|e| e.to_string())?;
        let _ = metadata_service.replace_cached_objects(&ctx.source_id, &objects, "ai_agent");
    }

    let matched: Vec<Value> = objects
        .into_iter()
        .filter(|obj| {
            keyword.is_empty()
                || obj.name.to_lowercase().contains(&keyword)
                || obj.label.to_lowercase().contains(&keyword)
        })
        .take(limit)
        .map(|obj| {
            json!({
                "name": obj.name,
                "label": obj.label,
                "queryable": obj.queryable
            })
        })
        .collect();

    Ok(json!({ "count": matched.len(), "objects": matched }).to_string())
}

/// 获取指定对象/表的字段元数据（优先缓存，缺失时自动回源）。
async fn run_describe_object(ctx: &AgentToolContext<'_>, args: &Value) -> Result<String, String> {
    let object_name = args
        .get("objectName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if object_name.is_empty() {
        return Err("objectName 不能为空".to_string());
    }

    let metadata_service = MetadataService::new(ctx.storage);
    let mut describe = metadata_service
        .get_cached_describe(&ctx.source_id, object_name)
        .map_err(|e| e.to_string())?;

    if describe.is_none() {
        let source = SourceService::new(ctx.storage)
            .get_runtime_source(&ctx.source_id)
            .map_err(|e| e.to_string())?;
        let driver = ctx
            .driver_registry
            .get(&source.source_type)
            .map_err(|e| e.to_string())?;
        let fresh = driver
            .describe_object(&source, object_name)
            .await
            .map_err(|e| e.to_string())?;
        let _ = metadata_service.cache_describe(&ctx.source_id, &fresh, "ai_agent");
        describe = Some(fresh);
    }

    let desc = describe.ok_or_else(|| format!("未找到对象结构: {object_name}"))?;
    let fields: Vec<Value> = desc
        .fields
        .iter()
        .take(160)
        .map(|f| {
            let column_key = f
                .metadata
                .get("columnKey")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let column_type = f
                .metadata
                .get("columnType")
                .and_then(|v| v.as_str())
                .unwrap_or(&f.data_type);
            json!({
                "name": f.name,
                "label": f.label,
                "type": column_type,
                "nullable": f.nillable,
                "key": column_key,
                "relationshipName": f.metadata.get("relationshipName").cloned().unwrap_or(Value::Null),
                "referenceTo": f.metadata.get("referenceTo").cloned().unwrap_or(Value::Null)
            })
        })
        .collect();

    Ok(json!({
        "name": desc.name,
        "label": desc.label,
        "totalFields": desc.fields.len(),
        "fields": fields,
        "childRelationships": desc.child_relationships.iter().take(40).collect::<Vec<_>>()
    })
    .to_string())
}

/// 获取关系型数据表的 DDL（仅在驱动支持 DDL 时有效）。
async fn run_get_object_ddl(ctx: &AgentToolContext<'_>, args: &Value) -> Result<String, String> {
    if !ctx.capabilities.supports_ddl {
        return Err("当前数据源不支持 DDL 读取".to_string());
    }
    let object_name = args
        .get("objectName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if object_name.is_empty() {
        return Err("objectName 不能为空".to_string());
    }

    let metadata_service = MetadataService::new(ctx.storage);
    if let Ok(Some(cached)) = metadata_service.get_cached_object_ddl(&ctx.source_id, object_name) {
        return Ok(serde_json::to_string(&cached).unwrap_or_default());
    }

    let source = SourceService::new(ctx.storage)
        .get_runtime_source(&ctx.source_id)
        .map_err(|e| e.to_string())?;
    let driver = ctx
        .driver_registry
        .get(&source.source_type)
        .map_err(|e| e.to_string())?;
    let ddl = driver
        .get_object_ddl(&source, object_name)
        .await
        .map_err(|e| e.to_string())?;
    let _ = metadata_service.cache_object_ddl(&ctx.source_id, object_name, &ddl);
    Ok(serde_json::to_string(&ddl).unwrap_or_default())
}

/// 查询已安装插件及其权限、挂载目标与 launchParamsSchema 声明。
fn run_list_installed_plugins(ctx: &AgentToolContext<'_>, args: &Value) -> Result<String, String> {
    let Some(ref plugins_dir) = ctx.plugins_dir else {
        return Err("当前运行时未挂载插件目录".to_string());
    };
    let service = PluginPackageService::new(ctx.storage, plugins_dir.clone());
    let records = service.list_installed().map_err(|e| e.to_string())?;

    let permission_filter = args
        .get("permission")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(|s| s.to_lowercase());
    let enabled_only = args
        .get("enabledOnly")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let keyword = args
        .get("keyword")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();

    let mut matched = Vec::new();
    for rec in records {
        if enabled_only && !rec.enabled {
            continue;
        }
        let granted_permissions: Vec<String> =
            serde_json::from_str(&rec.granted_permissions).unwrap_or_default();
        let manifest: Option<ExternalPluginManifest> =
            serde_json::from_str(&rec.manifest_json).ok();

        if let Some(ref perm) = permission_filter {
            let has_perm = granted_permissions
                .iter()
                .any(|p| p.to_lowercase() == *perm || p.to_lowercase().contains(perm));
            if !has_perm {
                continue;
            }
        }

        if !keyword.is_empty() {
            let hit = rec.plugin_id.to_lowercase().contains(&keyword)
                || rec.name.to_lowercase().contains(&keyword)
                || rec.description.to_lowercase().contains(&keyword);
            if !hit {
                continue;
            }
        }

        let mount_targets = manifest
            .as_ref()
            .map(|m| m.mount_targets.clone())
            .unwrap_or_else(|| vec!["workspace-tab".to_string()]);
        let launch_params_schema = manifest
            .as_ref()
            .and_then(|m| m.launch_params_schema.clone());
        let mcp_tools: Vec<Value> = manifest
            .as_ref()
            .and_then(|m| m.mcp.as_ref())
            .map(|mcp| {
                mcp.tools
                    .iter()
                    .map(|t| {
                        json!({
                            "name": t.name,
                            "description": t.description,
                            "readOnly": t.read_only
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        matched.push(json!({
            "id": rec.plugin_id,
            "name": rec.name,
            "version": rec.version,
            "category": rec.category,
            "description": rec.description,
            "enabled": rec.enabled,
            "mountTargets": mount_targets,
            "grantedPermissions": granted_permissions,
            "launchParamsSchema": launch_params_schema,
            "mcpTools": mcp_tools
        }));
    }

    Ok(json!({
        "count": matched.len(),
        "plugins": matched
    })
    .to_string())
}

/// 校验目标插件是否存在、已启用且支持 UI 挂载，返回插件展示名称供调度回执使用。
pub fn validate_plugin_for_open(
    storage: &Storage,
    plugins_dir: Option<&PathBuf>,
    plugin_id: &str,
) -> Result<String, String> {
    let trimmed_id = plugin_id.trim();
    if trimmed_id.is_empty() {
        return Err("pluginId 不能为空".to_string());
    }
    let Some(dir) = plugins_dir else {
        return Err("当前运行时未挂载插件目录".to_string());
    };
    let service = PluginPackageService::new(storage, dir.clone());
    let records = service.list_installed().map_err(|e| e.to_string())?;
    let Some(record) = records.into_iter().find(|r| r.plugin_id == trimmed_id) else {
        return Err(format!(
            "未找到已安装插件 `{trimmed_id}`，请先调用 list_installed_plugins 确认插件 ID。"
        ));
    };
    if !record.enabled {
        return Err(format!(
            "插件「{}」({trimmed_id}) 当前已禁用，请先在插件中心启用。",
            record.name
        ));
    }
    let manifest: Option<ExternalPluginManifest> = serde_json::from_str(&record.manifest_json).ok();
    let supports_ui = manifest
        .as_ref()
        .map(|m| {
            m.mount_targets
                .iter()
                .any(|t| matches!(t.as_str(), "workspace-tab" | "dock-right" | "modal"))
        })
        .unwrap_or(true);
    if !supports_ui {
        return Err(format!(
            "插件「{}」({trimmed_id}) 为无头插件，不支持打开界面 Tab。",
            record.name
        ));
    }
    Ok(record.name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drivers::DriverRegistry;
    use crate::storage::plugin_repo::{self, InstalledPluginRecord};
    use chrono::Utc;
    use std::fs;

    #[test]
    fn list_installed_plugins_filters_by_permission_and_exposes_launch_schema() {
        let root = std::env::temp_dir().join(format!("ai-tools-plugins-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let storage = Storage::open_or_bootstrap(&root).unwrap();
        let now = Utc::now().to_rfc3339();

        let qr_manifest = json!({
            "id": "com.datastudio.qr-code",
            "name": "二维码生成",
            "version": "2.1.0",
            "apiVersion": "^2.0.0",
            "description": "离线生成二维码",
            "category": "dev-tool",
            "mountTargets": ["workspace-tab"],
            "permissions": ["storage", "clipboard:write"],
            "launchParamsSchema": {
                "type": "object",
                "properties": {
                    "text": { "type": "string" }
                }
            },
            "entry": "dist/index.html"
        });
        let net_manifest = json!({
            "id": "com.datastudio.net-tool",
            "name": "网络工具",
            "version": "1.0.0",
            "apiVersion": "^2.0.0",
            "description": "请求外部接口",
            "category": "network",
            "mountTargets": ["headless"],
            "permissions": ["network:http"],
            "entry": "dist/index.html"
        });

        storage
            .write_tx(|tx| {
                plugin_repo::upsert_installed_plugin(
                    tx,
                    &InstalledPluginRecord {
                        plugin_id: "com.datastudio.qr-code".to_string(),
                        name: "二维码生成".to_string(),
                        version: "2.1.0".to_string(),
                        api_version: "^2.0.0".to_string(),
                        description: "离线生成二维码".to_string(),
                        category: "dev-tool".to_string(),
                        manifest_json: qr_manifest.to_string(),
                        install_dir: root.join("plugins/qr").to_string_lossy().to_string(),
                        enabled: true,
                        granted_permissions: json!(["storage", "clipboard:write"]).to_string(),
                        package_sha256: "abc".to_string(),
                        installed_at: now.clone(),
                        updated_at: now.clone(),
                    },
                )?;
                plugin_repo::upsert_installed_plugin(
                    tx,
                    &InstalledPluginRecord {
                        plugin_id: "com.datastudio.net-tool".to_string(),
                        name: "网络工具".to_string(),
                        version: "1.0.0".to_string(),
                        api_version: "^2.0.0".to_string(),
                        description: "请求外部接口".to_string(),
                        category: "network".to_string(),
                        manifest_json: net_manifest.to_string(),
                        install_dir: root.join("plugins/net").to_string_lossy().to_string(),
                        enabled: true,
                        granted_permissions: json!(["network:http"]).to_string(),
                        package_sha256: "def".to_string(),
                        installed_at: now.clone(),
                        updated_at: now.clone(),
                    },
                )
            })
            .unwrap();

        let registry = DriverRegistry::new();
        let ctx = AgentToolContext {
            storage: &storage,
            driver_registry: &registry,
            source_id: String::new(),
            environment: "default".to_string(),
            read_only: false,
            capabilities: ProviderCapabilities {
                query_language: "sql".to_string(),
                supports_ddl: true,
                supports_table_designer: true,
                supports_backup: true,
                supports_transactional_batch: true,
                supports_create: true,
                supports_update: true,
                supports_delete: true,
                supports_mutation_preview: true,
                supports_child_relationships: false,
                supports_auth_window: false,
                supports_interactive_transaction: true,
                null_display_text: "Null".to_string(),
            },
            confirmed_write_sql: None,
            confirmed_source_id: None,
            plugins_dir: Some(root.join("plugins")),
        };

        let out =
            run_list_installed_plugins(&ctx, &json!({ "permission": "clipboard:write" })).unwrap();
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["count"], 1);
        assert_eq!(parsed["plugins"][0]["id"], "com.datastudio.qr-code");
        assert_eq!(
            parsed["plugins"][0]["launchParamsSchema"]["properties"]["text"]["type"],
            "string"
        );

        assert!(validate_plugin_for_open(
            &storage,
            ctx.plugins_dir.as_ref(),
            "com.datastudio.qr-code"
        )
        .is_ok());
        assert!(validate_plugin_for_open(
            &storage,
            ctx.plugins_dir.as_ref(),
            "com.datastudio.net-tool"
        )
        .is_err());
    }
}
