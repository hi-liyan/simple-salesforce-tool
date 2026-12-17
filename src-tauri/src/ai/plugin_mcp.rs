use std::collections::{HashMap, HashSet};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::ai::events::{ToolCall, ToolDefinition, ToolResult};
use crate::app_state::{ensure_data_dir, AppState, PluginToolBridgeSignal};
use crate::services::plugin_package_service::{PluginPackageService, RegisteredPluginMcpTool};
use crate::storage::Storage;

/// 单次插件工具调用输出最大字符数（与内置工具保持一致，防止撑爆模型上下文）。
const MAX_PLUGIN_TOOL_OUTPUT_CHARS: usize = 12_000;
/// 插件工具等待执行超时时间（每次收到进度续期信号后重置）。
const PLUGIN_TOOL_IDLE_TIMEOUT: Duration = Duration::from_secs(30);

/// 插件 MCP 工具路由条目：用于将 LLM 函数名精准映射回目标插件与原始工具名。
#[derive(Debug, Clone)]
pub struct PluginMcpToolRoute {
    /// 目标插件 ID。
    pub plugin_id: String,
    /// 插件展示名称。
    pub plugin_name: String,
    /// 插件 manifest 声明的原始工具名。
    pub tool_name: String,
    /// 是否需要人工二次确认。
    pub requires_confirmation: bool,
}

/// 推送给前端 `PluginMcpBridge` 的插件工具调用请求载荷。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PluginMcpInvokePayload {
    /// 本次调用唯一 ID（对应 `ToolCall.id`）。
    call_id: String,
    /// 当前 AI 会话 ID。
    session_id: String,
    /// 目标插件 ID。
    plugin_id: String,
    /// 目标插件原始工具名。
    tool_name: String,
    /// 调用参数 JSON。
    arguments: serde_json::Value,
}

/// 生成符合 LLM 函数名规范（仅 `[a-zA-Z0-9_-]` 且长度 <= 64）的唯一工具名。
fn build_safe_llm_tool_name(
    plugin_id: &str,
    tool_name: &str,
    used_names: &mut HashSet<String>,
) -> String {
    let sanitize = |raw: &str| -> String {
        raw.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect()
    };

    let base = format!("plugin__{}__{}", sanitize(plugin_id), sanitize(tool_name));
    let mut candidate: String = base.chars().take(64).collect();
    if used_names.insert(candidate.clone()) {
        return candidate;
    }

    let mut suffix = 1usize;
    loop {
        let tag = format!("_{suffix}");
        let prefix_len = 64usize.saturating_sub(tag.len());
        let prefix: String = base.chars().take(prefix_len).collect();
        candidate = format!("{prefix}{tag}");
        if used_names.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

/// 从已安装且授予 `ai:provider` 权限的插件中构建 AI 可调用工具定义与路由映射。
pub fn build_plugin_mcp_tools(
    app: &AppHandle,
    storage: &Storage,
) -> (Vec<ToolDefinition>, HashMap<String, PluginMcpToolRoute>) {
    let Ok(data_dir) = ensure_data_dir(app) else {
        return (Vec::new(), HashMap::new());
    };
    let service = PluginPackageService::new(storage, data_dir.join("plugins"));
    let Ok(registered): Result<Vec<RegisteredPluginMcpTool>, _> = service.list_enabled_mcp_tools()
    else {
        return (Vec::new(), HashMap::new());
    };

    let mut definitions = Vec::with_capacity(registered.len());
    let mut routes = HashMap::with_capacity(registered.len());
    let mut used_names = HashSet::new();

    for item in registered {
        let llm_tool_name =
            build_safe_llm_tool_name(&item.plugin_id, &item.tool_name, &mut used_names);
        let desc = format!("[插件 {}] {}", item.plugin_name, item.description);
        definitions.push(ToolDefinition {
            name: llm_tool_name.clone(),
            description: desc,
            parameters: item.input_schema,
            parallel_ok: item.read_only && !item.requires_confirmation,
        });
        routes.insert(
            llm_tool_name,
            PluginMcpToolRoute {
                plugin_id: item.plugin_id,
                plugin_name: item.plugin_name,
                tool_name: item.tool_name,
                requires_confirmation: item.requires_confirmation,
            },
        );
    }

    (definitions, routes)
}

/// 构造确认键（用于 Fail-Closed 校验用户是否已确认特定插件工具调用）。
pub fn format_plugin_tool_confirm_key(plugin_id: &str, tool_name: &str) -> String {
    format!("{plugin_id}::{tool_name}")
}

/// 通过前端 `PluginMcpBridge` 调度执行外部插件的 MCP 工具，支持进度心跳续期与超时保护。
pub async fn invoke_plugin_mcp_tool(
    app: &AppHandle,
    state: &AppState,
    session_id: &str,
    route: &PluginMcpToolRoute,
    call: &ToolCall,
) -> ToolResult {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<PluginToolBridgeSignal>();
    {
        if let Ok(mut waiters) = state.plugin_tool_waiters.lock() {
            waiters.insert(call.id.clone(), tx);
        }
    }

    let payload = PluginMcpInvokePayload {
        call_id: call.id.clone(),
        session_id: session_id.to_string(),
        plugin_id: route.plugin_id.clone(),
        tool_name: route.tool_name.clone(),
        arguments: call.arguments.clone(),
    };

    if let Err(err) = app.emit("ai-plugin-tool-request", payload) {
        if let Ok(mut waiters) = state.plugin_tool_waiters.lock() {
            waiters.remove(&call.id);
        }
        return ToolResult {
            tool_call_id: call.id.clone(),
            tool_name: call.name.clone(),
            content: format!("下发插件工具调用事件失败: {err}"),
            is_error: true,
        };
    }

    let final_result: (bool, String);
    loop {
        match tokio::time::timeout(PLUGIN_TOOL_IDLE_TIMEOUT, rx.recv()).await {
            Ok(Some(PluginToolBridgeSignal::Progress)) => {
                // 收到插件长任务进度心跳，重置空闲超时继续等待。
                continue;
            }
            Ok(Some(PluginToolBridgeSignal::Finished { ok, content })) => {
                final_result = (ok, content);
                break;
            }
            Ok(None) => {
                final_result = (false, "插件工具执行通道已意外关闭".to_string());
                break;
            }
            Err(_) => {
                final_result = (
                    false,
                    format!(
                        "插件 {} 的工具 {} 执行超时（超过 {} 秒未响应）",
                        route.plugin_name,
                        route.tool_name,
                        PLUGIN_TOOL_IDLE_TIMEOUT.as_secs()
                    ),
                );
                break;
            }
        }
    }

    if let Ok(mut waiters) = state.plugin_tool_waiters.lock() {
        waiters.remove(&call.id);
    }

    let (ok, raw_content) = final_result;
    let truncated = if raw_content.chars().count() > MAX_PLUGIN_TOOL_OUTPUT_CHARS {
        let prefix: String = raw_content
            .chars()
            .take(MAX_PLUGIN_TOOL_OUTPUT_CHARS)
            .collect();
        format!("{prefix}\n\n... [插件输出已截断]")
    } else {
        raw_content
    };

    ToolResult {
        tool_call_id: call.id.clone(),
        tool_name: call.name.clone(),
        content: truncated,
        is_error: !ok,
    }
}
