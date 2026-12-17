use chrono::Utc;
use futures_util::future::join_all;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::ai::events::{
    AgentChatMessage, AgentEvent, AiAgentEventPayload, AiAgentStreamRequest, ToolCall,
    ToolDefinition, ToolResult,
};
use crate::ai::plugin_mcp::{
    build_plugin_mcp_tools, format_plugin_tool_confirm_key, invoke_plugin_mcp_tool,
};
use crate::ai::prompts::{
    build_agent_system_prompt, compact_summary_system_prompt, current_prompt_version,
};
use crate::ai::provider::{register_stream, stream_model_turn, unregister_stream};
use crate::ai::tools::{
    build_agent_tools, check_tool_write_gate, execute_agent_tool, validate_plugin_for_open,
    AgentToolContext, WriteGateCheck,
};
use crate::app_state::{ensure_data_dir, AppState};
use crate::error::AppError;
use crate::services::source_service::SourceService;
use crate::storage::ai_repo::{
    get_ai_config_with_secret, insert_ai_prompt_audit, AiConfigRecord, AiPromptAuditRecord,
};

/// 默认最大 Agent 循环轮数。
const DEFAULT_MAX_TURNS: usize = 20;
/// 触发上下文压缩的水位比例（可用历史预算的 75%）。
const COMPACT_TRIGGER_RATIO: f64 = 0.75;
/// 压缩后的目标水位比例（可用历史预算的 45%，防止连续每轮都触发压缩抖动）。
const COMPACT_TARGET_RATIO: f64 = 0.45;
/// Tier 1 裁剪时保留完整结果的最近消息条数。
const COMPACT_RECENT_KEEP_COUNT: usize = 4;
/// Tier 1 裁剪工具输出的字符阈值。
const TOOL_OUTPUT_PRUNE_THRESHOLD_CHARS: usize = 600;
/// 审计落盘时单个字段最大保留字符数，防止异常大载荷撑爆 SQLite。
const MAX_AUDIT_JSON_CHARS: usize = 200_000;

/// 发射一条 Agent 事件到前端 `ai-agent-event` 通道。
fn emit_agent_event(app: &AppHandle, session_id: &str, event: AgentEvent) {
    let _ = app.emit(
        "ai-agent-event",
        AiAgentEventPayload {
            session_id: session_id.to_string(),
            event,
        },
    );
}

/// 组装本轮用户输入上下文（工作区状态、选区、编辑器草稿、`@` 引用对象、图片提示与报错信息）。
fn build_user_prompt_with_context(req: &AiAgentStreamRequest) -> String {
    let mut sections = Vec::new();

    if !req.workspace_context_summary.trim().is_empty() {
        sections.push(format!(
            "[当前工作区状态]:\n{}",
            req.workspace_context_summary.trim()
        ));
    }
    if !req.mentioned_objects.is_empty() {
        sections.push(format!(
            "[用户引用的对象/表]: {}",
            req.mentioned_objects.join(", ")
        ));
    }
    if !req.selected_editor_sql.trim().is_empty() {
        sections.push(format!(
            "[编辑器当前选中片段]:\n```sql\n{}\n```",
            req.selected_editor_sql.trim()
        ));
    } else if !req.current_editor_sql.trim().is_empty() {
        let clipped: String = req.current_editor_sql.trim().chars().take(4000).collect();
        sections.push(format!("[当前编辑器内容]:\n```sql\n{clipped}\n```"));
    }
    if !req.images.is_empty() {
        let names: Vec<&str> = req.images.iter().map(|img| img.name.as_str()).collect();
        sections.push(format!("[随消息附带的图片]: {}", names.join(", ")));
    }
    if !req.error_message.trim().is_empty() {
        sections.push(format!("[最近一次执行报错]:\n{}", req.error_message.trim()));
    }

    sections.push(format!("[用户问题]:\n{}", req.prompt.trim()));
    sections.join("\n\n")
}

/// 估算文本 Token 数量（区分 ASCII 与 CJK 字符以提升中英文混合估算精度）。
pub fn estimate_text_tokens(text: &str) -> usize {
    let mut ascii_chars = 0usize;
    let mut non_ascii_chars = 0usize;
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii_chars += 1;
        } else {
            non_ascii_chars += 1;
        }
    }
    // 行内注释：英文约 4 chars/token，中文/日文等约 1.5 chars/token（即 * 2 / 3）。
    ascii_chars.div_ceil(4) + (non_ascii_chars * 2).div_ceil(3)
}

/// 估算单条对话消息占用的 Token 数量（含工具调用参数与多模态图片占位）。
pub fn estimate_message_tokens(msg: &AgentChatMessage) -> usize {
    let mut tokens = 12 + estimate_text_tokens(&msg.content);
    for call in &msg.tool_calls {
        let args_str = serde_json::to_string(&call.arguments).unwrap_or_default();
        tokens += 16 + estimate_text_tokens(&call.name) + estimate_text_tokens(&args_str);
    }
    // 行内注释：多模态图片按常规视觉模型分片粗略折算 1024 tokens/张。
    tokens += msg.images.len() * 1024;
    tokens
}

/// 估算整组消息列表的总 Token 数量。
pub fn estimate_messages_tokens(messages: &[AgentChatMessage]) -> usize {
    messages.iter().map(estimate_message_tokens).sum()
}

/// 计算可用于对话历史的 Token 预算（扣除输出预留、System Prompt 与 Tools 定义开销）。
fn compute_history_token_budget(
    context_window_k: i64,
    system_prompt: &str,
    tools: &[ToolDefinition],
) -> usize {
    let total_tokens = (context_window_k.clamp(8, 2048) as usize) * 1024;
    let output_reserve = (total_tokens / 8).clamp(4096, 16384);
    let system_tokens = estimate_text_tokens(system_prompt) + 32;
    let tools_json = serde_json::to_string(tools).unwrap_or_default();
    let tools_tokens = estimate_text_tokens(&tools_json);

    total_tokens
        .saturating_sub(output_reserve)
        .saturating_sub(system_tokens)
        .saturating_sub(tools_tokens)
        .max(2048)
}

/// 上下文压缩结果元信息。
#[derive(Debug, Clone)]
struct CompactOutcome {
    /// 被移除或压缩的消息条数。
    removed_count: usize,
    /// 压缩后剩余消息条数。
    remaining_count: usize,
    /// 估算释放的 Token 数量。
    freed_tokens_est: usize,
    /// 使用的压缩策略：`prune`（工具结果裁剪）或 `summarize`（语义摘要）。
    strategy: String,
}

/// 寻找安全切分点（避免切断 `assistant(tool_calls)` 与后续 `tool` 消息配对）。
fn find_safe_compact_cut(messages: &[AgentChatMessage], target_keep: usize) -> usize {
    let mut cut = messages.len().saturating_sub(target_keep);
    while cut > 1 && messages.get(cut).map(|m| m.role == "tool").unwrap_or(false) {
        cut -= 1;
    }
    cut
}

/// Tier 1：对早期轮次中过长的 `tool` 返回结果进行轻量归档裁剪，保留近期完整上下文。
fn prune_old_tool_outputs(messages: &mut [AgentChatMessage]) -> (usize, usize) {
    let protect_from = messages.len().saturating_sub(COMPACT_RECENT_KEEP_COUNT);
    let mut pruned_count = 0usize;
    let mut freed_tokens = 0usize;

    for msg in messages.iter_mut().take(protect_from) {
        if msg.role != "tool" {
            continue;
        }
        let char_count = msg.content.chars().count();
        if char_count <= TOOL_OUTPUT_PRUNE_THRESHOLD_CHARS {
            continue;
        }
        let before_tokens = estimate_text_tokens(&msg.content);
        let preview: String = msg.content.chars().take(180).collect();
        let tool_label = msg.tool_name.as_deref().unwrap_or("tool");
        msg.content = format!(
            "[早期工具 `{tool_label}` 输出已归档（原长 {char_count} 字符）]\n摘要片段: {preview}..."
        );
        let after_tokens = estimate_text_tokens(&msg.content);
        freed_tokens += before_tokens.saturating_sub(after_tokens);
        pruned_count += 1;
    }
    (pruned_count, freed_tokens)
}

/// Tier 2 降级：当摘要模型请求不可用时，使用确定性规则提取关键对话摘要。
fn build_fallback_rule_summary(removed: &[AgentChatMessage]) -> String {
    let summary_lines: Vec<String> = removed
        .iter()
        .filter(|m| m.role == "user" || (m.role == "assistant" && !m.content.trim().is_empty()))
        .take(10)
        .map(|m| {
            let preview: String = m.content.trim().chars().take(180).collect();
            format!("- [{}] {}", m.role, preview.replace('\n', " "))
        })
        .collect();
    format!("[早期对话上下文摘要]\n{}", summary_lines.join("\n"))
}

/// 将待压缩的历史消息格式化为供摘要模型消费的紧凑文本。
fn format_messages_for_summarizer(removed: &[AgentChatMessage]) -> String {
    let mut lines = Vec::new();
    for msg in removed {
        let preview: String = msg.content.trim().chars().take(600).collect();
        if msg.role == "assistant" && !msg.tool_calls.is_empty() {
            let names: Vec<&str> = msg.tool_calls.iter().map(|c| c.name.as_str()).collect();
            lines.push(format!(
                "[assistant 调用工具: {}] {}",
                names.join(", "),
                preview
            ));
        } else if msg.role == "tool" {
            let tname = msg.tool_name.as_deref().unwrap_or("tool");
            lines.push(format!("[tool:{tname} 结果] {preview}"));
        } else {
            lines.push(format!("[{}] {preview}", msg.role));
        }
    }
    lines.join("\n")
}

/// 两级自适应上下文压缩：
/// - Tier 1：裁剪早期超长 `tool` 输出（零额外 LLM 开销）。
/// - Tier 2：若仍超过触发水位，调用 LLM 生成结构化语义摘要（失败时降级为规则摘要）。
#[allow(clippy::too_many_arguments)]
async fn maybe_compact_messages(
    app: &AppHandle,
    config: &AiConfigRecord,
    api_key: &str,
    session_id: &str,
    conversation_id: &str,
    source_id: &str,
    source_name: &str,
    system_prompt: &str,
    tools: &[ToolDefinition],
    messages: &mut Vec<AgentChatMessage>,
    last_input_tokens: u64,
    cancel_notify: &std::sync::Arc<tokio::sync::Notify>,
) -> Option<CompactOutcome> {
    if messages.len() <= COMPACT_RECENT_KEEP_COUNT + 2 {
        return None;
    }

    let history_budget =
        compute_history_token_budget(config.context_window_k, system_prompt, tools);
    let trigger_tokens = ((history_budget as f64) * COMPACT_TRIGGER_RATIO) as usize;
    let target_tokens = ((history_budget as f64) * COMPACT_TARGET_RATIO) as usize;

    let est_tokens = estimate_messages_tokens(messages);
    let total_window_trigger = ((config.context_window_k.clamp(8, 2048) as u64) * 1024 * 3) / 4;
    let should_compact = est_tokens > trigger_tokens || last_input_tokens > total_window_trigger;
    if !should_compact {
        return None;
    }

    // Tier 1：先尝试裁剪早期过长的工具输出。
    let (pruned_count, pruned_freed) = prune_old_tool_outputs(messages);
    let after_prune_tokens = estimate_messages_tokens(messages);
    if pruned_count > 0 && after_prune_tokens <= target_tokens {
        return Some(CompactOutcome {
            removed_count: pruned_count,
            remaining_count: messages.len(),
            freed_tokens_est: pruned_freed,
            strategy: "prune".to_string(),
        });
    }

    // Tier 2：安全切分早期消息并进行 LLM 语义摘要。
    let cut = find_safe_compact_cut(messages, COMPACT_RECENT_KEEP_COUNT);
    if cut <= 1 {
        return if pruned_count > 0 {
            Some(CompactOutcome {
                removed_count: pruned_count,
                remaining_count: messages.len(),
                freed_tokens_est: pruned_freed,
                strategy: "prune".to_string(),
            })
        } else {
            None
        };
    }

    let before_tier2_tokens = estimate_messages_tokens(messages);
    let removed: Vec<AgentChatMessage> = messages.drain(0..cut).collect();
    let removed_count = removed.len();

    let summary_input_text = format_messages_for_summarizer(&removed);
    let summary_messages = vec![AgentChatMessage {
        role: "user".to_string(),
        content: format!("请压缩以下早期对话记录：\n\n{summary_input_text}"),
        tool_calls: Vec::new(),
        tool_call_id: None,
        tool_name: None,
        images: Vec::new(),
    }];
    let summary_sys_prompt = compact_summary_system_prompt();
    let started = std::time::Instant::now();

    let summary_result = stream_model_turn(
        config,
        api_key,
        summary_sys_prompt,
        &summary_messages,
        &[],
        cancel_notify,
        |_| {},
        |_| {},
    )
    .await;

    let (summary_text, audit_status, audit_err, in_tok, out_tok) = match summary_result {
        Ok(out) if !out.text.trim().is_empty() => (
            format!("[早期对话语义摘要]\n{}", out.text.trim()),
            "success".to_string(),
            String::new(),
            out.input_tokens as i64,
            out.output_tokens as i64,
        ),
        Ok(out) => (
            build_fallback_rule_summary(&removed),
            "error".to_string(),
            "摘要模型返回空文本，已降级为规则摘要".to_string(),
            out.input_tokens as i64,
            out.output_tokens as i64,
        ),
        Err(err) => (
            build_fallback_rule_summary(&removed),
            "error".to_string(),
            format!("摘要请求失败已降级: {err}"),
            0,
            0,
        ),
    };

    // 异步记录 Tier 2 摘要提示词审计，便于追踪摘要消耗与效果。
    record_prompt_audit_async(
        app,
        AiPromptAuditRecord {
            id: format!("aud-{}", uuid::Uuid::new_v4()),
            session_id: session_id.to_string(),
            conversation_id: conversation_id.to_string(),
            turn: 0,
            call_kind: "context_compact_summary".to_string(),
            source_id: source_id.to_string(),
            source_name: source_name.to_string(),
            config_id: config.id.clone(),
            provider: config.provider.clone(),
            model: config.model.clone(),
            context_window_k: config.context_window_k,
            prompt_version: current_prompt_version().to_string(),
            system_prompt: summary_sys_prompt.to_string(),
            messages_json: sanitize_messages_for_audit(&summary_messages),
            tools_json: "[]".to_string(),
            response_text: summary_text.clone(),
            reasoning_text: String::new(),
            tool_calls_json: "[]".to_string(),
            input_tokens: in_tok,
            output_tokens: out_tok,
            latency_ms: started.elapsed().as_millis() as i64,
            status: audit_status,
            error_message: audit_err,
            created_at: Utc::now().to_rfc3339(),
        },
    );

    messages.insert(
        0,
        AgentChatMessage {
            role: "user".to_string(),
            content: summary_text,
            tool_calls: Vec::new(),
            tool_call_id: None,
            tool_name: None,
            images: Vec::new(),
        },
    );

    let after_tier2_tokens = estimate_messages_tokens(messages);
    let total_freed = pruned_freed + before_tier2_tokens.saturating_sub(after_tier2_tokens);

    Some(CompactOutcome {
        removed_count,
        remaining_count: messages.len(),
        freed_tokens_est: total_freed,
        strategy: "summarize".to_string(),
    })
}

/// 将消息列表序列化为审计 JSON（自动将图片 Data URL 脱敏替换为体积占位符）。
pub fn sanitize_messages_for_audit(messages: &[AgentChatMessage]) -> String {
    let sanitized: Vec<Value> = messages
        .iter()
        .map(|msg| {
            let images_meta: Vec<Value> = msg
                .images
                .iter()
                .map(|img| {
                    json!({
                        "name": img.name,
                        "redacted": format!("[image: {}, {} bytes]", img.name, img.data_url.len())
                    })
                })
                .collect();
            json!({
                "role": msg.role,
                "content": msg.content,
                "toolCalls": msg.tool_calls,
                "toolCallId": msg.tool_call_id,
                "toolName": msg.tool_name,
                "images": images_meta
            })
        })
        .collect();
    let raw = serde_json::to_string(&sanitized).unwrap_or_else(|_| "[]".to_string());
    clip_audit_text(raw)
}

/// 限制单条审计大字段字符数，防止异常载荷撑爆 SQLite。
fn clip_audit_text(raw: String) -> String {
    if raw.chars().count() <= MAX_AUDIT_JSON_CHARS {
        return raw;
    }
    let clipped: String = raw.chars().take(MAX_AUDIT_JSON_CHARS).collect();
    format!("{clipped}...[audit truncated]")
}

/// 在后台线程池异步写入提示词审计记录，不阻塞流式事件循环。
fn record_prompt_audit_async(app: &AppHandle, record: AiPromptAuditRecord) {
    let app_handle = app.clone();
    tokio::task::spawn_blocking(move || {
        let state = app_handle.state::<AppState>();
        let _ = insert_ai_prompt_audit(&state.storage, &record);
    });
}

/// 解析本次请求应使用的 AI 配置与密钥。
fn resolve_active_config(
    state: &AppState,
    config_id: Option<&str>,
) -> Result<(AiConfigRecord, String), AppError> {
    if let Some((cfg, key)) = get_ai_config_with_secret(&state.storage, config_id)? {
        return Ok((cfg, key));
    }
    Err(AppError::Biz(
        "尚未配置 AI 模型，请先在「设置 -> AI 与大模型」中添加并启用至少一个模型配置。".to_string(),
    ))
}

/// 运行多轮流式 Agent 循环，并持续向前端发射 `ai-agent-event`。
pub async fn run_agent_stream(
    app: AppHandle,
    state: &AppState,
    request: AiAgentStreamRequest,
) -> Result<(), String> {
    let session_id = request.session_id.trim().to_string();
    if session_id.is_empty() {
        return Err("sessionId 不能为空".to_string());
    }
    if request.prompt.trim().is_empty() {
        return Err("请输入问题或指令".to_string());
    }

    let cancel_notify = register_stream(&session_id);
    let outcome = run_agent_stream_inner(&app, state, &request, &cancel_notify).await;
    unregister_stream(&session_id);

    if let Err(err) = outcome {
        emit_agent_event(
            &app,
            &session_id,
            AgentEvent::Error {
                message: err.clone(),
            },
        );
        return Err(err);
    }
    Ok(())
}

async fn run_agent_stream_inner(
    app: &AppHandle,
    state: &AppState,
    request: &AiAgentStreamRequest,
    cancel_notify: &std::sync::Arc<tokio::sync::Notify>,
) -> Result<(), String> {
    let (mut config, api_key) =
        resolve_active_config(state, request.config_id.as_deref()).map_err(|e| e.to_string())?;
    // 行内注释：若前端对话窗口临时选择了同配置下的其他模型，则覆盖本次请求使用的模型名。
    if let Some(override_model) = request
        .model
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
    {
        config.model = override_model.to_string();
    }

    let source = SourceService::new(&state.storage)
        .get_runtime_source(&request.source_id)
        .map_err(|e| e.to_string())?;
    let driver = state
        .driver_registry
        .get(&source.source_type)
        .map_err(|e| e.to_string())?;
    let capabilities = driver.capabilities();

    let environment = crate::services::sql_guard::resolve_source_environment(&source);
    let read_only = crate::services::sql_guard::resolve_source_read_only(&source);

    let system_prompt = build_agent_system_prompt(
        &source.name,
        &capabilities.query_language,
        &environment,
        read_only,
        request.action.as_deref(),
        &request.custom_instructions,
    );

    let mut tools: Vec<ToolDefinition> = build_agent_tools(&capabilities);
    // 注入已启用且授权 ai:provider 的外部插件 MCP 工具。
    let (plugin_tools, plugin_routes) = build_plugin_mcp_tools(app, &state.storage);
    tools.extend(plugin_tools);
    let tools_audit_json = clip_audit_text(
        serde_json::to_string(
            &tools
                .iter()
                .map(|t| json!({ "name": t.name, "description": t.description }))
                .collect::<Vec<_>>(),
        )
        .unwrap_or_else(|_| "[]".to_string()),
    );

    let confirmed_plugin_set: std::collections::HashSet<&str> = request
        .confirmed_plugin_tools
        .iter()
        .map(String::as_str)
        .collect();
    let plugins_dir = ensure_data_dir(app).ok().map(|d| d.join("plugins"));
    let tool_ctx = AgentToolContext {
        storage: &state.storage,
        driver_registry: &state.driver_registry,
        source_id: source.id.clone(),
        environment,
        read_only,
        capabilities,
        confirmed_write_sql: request.confirmed_write_sql.clone(),
        confirmed_source_id: request.confirmed_source_id.clone(),
        plugins_dir,
    };

    let mut messages = request.history.clone();
    messages.push(AgentChatMessage {
        role: "user".to_string(),
        content: build_user_prompt_with_context(request),
        tool_calls: Vec::new(),
        tool_call_id: None,
        tool_name: None,
        images: request.images.clone(),
    });

    let max_turns = request.max_turns.unwrap_or(DEFAULT_MAX_TURNS).clamp(5, 40);
    let mut total_input_tokens = 0u64;
    let mut total_output_tokens = 0u64;
    let mut last_input_tokens = 0u64;

    for turn in 1..=max_turns {
        if let Some(compact) = maybe_compact_messages(
            app,
            &config,
            &api_key,
            &request.session_id,
            &request.conversation_id,
            &source.id,
            &source.name,
            &system_prompt,
            &tools,
            &mut messages,
            last_input_tokens,
            cancel_notify,
        )
        .await
        {
            emit_agent_event(
                app,
                &request.session_id,
                AgentEvent::ContextCompacted {
                    removed_count: compact.removed_count,
                    remaining_count: compact.remaining_count,
                    freed_tokens_est: compact.freed_tokens_est,
                    strategy: compact.strategy,
                },
            );
        }

        emit_agent_event(app, &request.session_id, AgentEvent::TurnStart { turn });

        let turn_started = std::time::Instant::now();
        let messages_snapshot_json = sanitize_messages_for_audit(&messages);
        let mut reasoning_buffer = String::new();
        let turn_res = stream_model_turn(
            &config,
            &api_key,
            &system_prompt,
            &messages,
            &tools,
            cancel_notify,
            |delta| {
                emit_agent_event(app, &request.session_id, AgentEvent::TextDelta { delta });
            },
            |delta| {
                reasoning_buffer.push_str(&delta);
                emit_agent_event(
                    app,
                    &request.session_id,
                    AgentEvent::ReasoningDelta { delta },
                );
            },
        )
        .await;

        let turn_latency_ms = turn_started.elapsed().as_millis() as i64;
        let turn_output = match turn_res {
            Ok(out) => {
                record_prompt_audit_async(
                    app,
                    AiPromptAuditRecord {
                        id: format!("aud-{}", uuid::Uuid::new_v4()),
                        session_id: request.session_id.clone(),
                        conversation_id: request.conversation_id.clone(),
                        turn: turn as i64,
                        call_kind: "agent_turn".to_string(),
                        source_id: source.id.clone(),
                        source_name: source.name.clone(),
                        config_id: config.id.clone(),
                        provider: config.provider.clone(),
                        model: config.model.clone(),
                        context_window_k: config.context_window_k,
                        prompt_version: current_prompt_version().to_string(),
                        system_prompt: system_prompt.clone(),
                        messages_json: messages_snapshot_json,
                        tools_json: tools_audit_json.clone(),
                        response_text: clip_audit_text(out.text.clone()),
                        reasoning_text: clip_audit_text(reasoning_buffer),
                        tool_calls_json: serde_json::to_string(&out.tool_calls)
                            .unwrap_or_else(|_| "[]".to_string()),
                        input_tokens: out.input_tokens as i64,
                        output_tokens: out.output_tokens as i64,
                        latency_ms: turn_latency_ms,
                        status: "success".to_string(),
                        error_message: String::new(),
                        created_at: Utc::now().to_rfc3339(),
                    },
                );
                out
            }
            Err(err) => {
                let err_msg = err.to_string();
                let status = if err_msg.contains("已停止") {
                    "cancelled"
                } else {
                    "error"
                };
                record_prompt_audit_async(
                    app,
                    AiPromptAuditRecord {
                        id: format!("aud-{}", uuid::Uuid::new_v4()),
                        session_id: request.session_id.clone(),
                        conversation_id: request.conversation_id.clone(),
                        turn: turn as i64,
                        call_kind: "agent_turn".to_string(),
                        source_id: source.id.clone(),
                        source_name: source.name.clone(),
                        config_id: config.id.clone(),
                        provider: config.provider.clone(),
                        model: config.model.clone(),
                        context_window_k: config.context_window_k,
                        prompt_version: current_prompt_version().to_string(),
                        system_prompt: system_prompt.clone(),
                        messages_json: messages_snapshot_json,
                        tools_json: tools_audit_json.clone(),
                        response_text: String::new(),
                        reasoning_text: clip_audit_text(reasoning_buffer),
                        tool_calls_json: "[]".to_string(),
                        input_tokens: 0,
                        output_tokens: 0,
                        latency_ms: turn_latency_ms,
                        status: status.to_string(),
                        error_message: err_msg.clone(),
                        created_at: Utc::now().to_rfc3339(),
                    },
                );
                return Err(err_msg);
            }
        };

        last_input_tokens = turn_output.input_tokens;
        total_input_tokens = total_input_tokens.saturating_add(turn_output.input_tokens);
        total_output_tokens = total_output_tokens.saturating_add(turn_output.output_tokens);

        // 无工具调用表示模型已完成最终答复。
        if turn_output.tool_calls.is_empty() {
            emit_agent_event(app, &request.session_id, AgentEvent::TurnEnd { turn });
            break;
        }

        // 先检查是否包含被拦截或需要二次确认的写操作工具或高危插件 MCP 工具。
        for call in &turn_output.tool_calls {
            if let Some(route) = plugin_routes.get(call.name.as_str()) {
                let confirm_key =
                    format_plugin_tool_confirm_key(&route.plugin_id, &route.tool_name);
                if route.requires_confirmation
                    && !confirmed_plugin_set.contains(confirm_key.as_str())
                {
                    emit_agent_event(
                        app,
                        &request.session_id,
                        AgentEvent::PluginToolConfirmationRequired {
                            plugin_id: route.plugin_id.clone(),
                            plugin_name: route.plugin_name.clone(),
                            tool_name: route.tool_name.clone(),
                            reason: format!(
                                "插件「{}」的工具「{}」声明了需要人工确认后才可执行。",
                                route.plugin_name, route.tool_name
                            ),
                        },
                    );
                    emit_agent_event(app, &request.session_id, AgentEvent::TurnEnd { turn });
                    emit_agent_event(
                        app,
                        &request.session_id,
                        AgentEvent::AgentEnd {
                            input_tokens: total_input_tokens,
                            output_tokens: total_output_tokens,
                        },
                    );
                    return Ok(());
                }
                continue;
            }

            match check_tool_write_gate(&tool_ctx, call) {
                WriteGateCheck::Allowed => {}
                WriteGateCheck::Blocked { sql, reason } => {
                    emit_agent_event(
                        app,
                        &request.session_id,
                        AgentEvent::ProductionWriteBlocked { sql, reason },
                    );
                    emit_agent_event(app, &request.session_id, AgentEvent::TurnEnd { turn });
                    emit_agent_event(
                        app,
                        &request.session_id,
                        AgentEvent::AgentEnd {
                            input_tokens: total_input_tokens,
                            output_tokens: total_output_tokens,
                        },
                    );
                    return Ok(());
                }
                WriteGateCheck::NeedsConfirmation { sql, reason } => {
                    emit_agent_event(
                        app,
                        &request.session_id,
                        AgentEvent::WriteSqlConfirmationRequired { sql, reason },
                    );
                    emit_agent_event(app, &request.session_id, AgentEvent::TurnEnd { turn });
                    emit_agent_event(
                        app,
                        &request.session_id,
                        AgentEvent::AgentEnd {
                            input_tokens: total_input_tokens,
                            output_tokens: total_output_tokens,
                        },
                    );
                    return Ok(());
                }
            }
        }

        messages.push(AgentChatMessage {
            role: "assistant".to_string(),
            content: turn_output.text.clone(),
            tool_calls: turn_output.tool_calls.clone(),
            tool_call_id: None,
            tool_name: None,
            images: Vec::new(),
        });

        let parallel_set: std::collections::HashSet<&str> = tools
            .iter()
            .filter(|t| t.parallel_ok)
            .map(|t| t.name.as_str())
            .collect();

        let mut parallel_calls: Vec<(usize, &ToolCall)> = Vec::new();
        let mut sequential_calls: Vec<(usize, &ToolCall)> = Vec::new();
        for (idx, call) in turn_output.tool_calls.iter().enumerate() {
            emit_agent_event(
                app,
                &request.session_id,
                AgentEvent::ToolCallStart {
                    tool_call_id: call.id.clone(),
                    tool_name: call.name.clone(),
                    args: call.arguments.clone(),
                },
            );
            if parallel_set.contains(call.name.as_str()) {
                parallel_calls.push((idx, call));
            } else {
                sequential_calls.push((idx, call));
            }
        }

        let mut ordered_results: Vec<Option<ToolResult>> = vec![None; turn_output.tool_calls.len()];

        if !parallel_calls.is_empty() {
            let futs = parallel_calls.iter().map(|(_, call)| {
                let call_ref = *call;
                let plugin_route = plugin_routes.get(call_ref.name.as_str());
                let tool_ctx_ref = &tool_ctx;
                let session_id = request.session_id.as_str();
                async move {
                    if let Some(route) = plugin_route {
                        invoke_plugin_mcp_tool(app, state, session_id, route, call_ref).await
                    } else {
                        execute_agent_tool(tool_ctx_ref, call_ref).await
                    }
                }
            });
            let res_list = join_all(futs).await;
            for ((idx, _), result) in parallel_calls.into_iter().zip(res_list.into_iter()) {
                ordered_results[idx] = Some(result);
            }
        }

        for (idx, call) in sequential_calls {
            let result = if let Some(route) = plugin_routes.get(call.name.as_str()) {
                invoke_plugin_mcp_tool(app, state, &request.session_id, route, call).await
            } else if call.name == "open_plugin_tab" {
                let plugin_id = call
                    .arguments
                    .get("pluginId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let launch_params = call
                    .arguments
                    .get("launchParams")
                    .filter(|v| v.is_object())
                    .cloned();
                match validate_plugin_for_open(
                    &state.storage,
                    tool_ctx.plugins_dir.as_ref(),
                    &plugin_id,
                ) {
                    Ok(plugin_name) => {
                        emit_agent_event(
                            app,
                            &request.session_id,
                            AgentEvent::DispatchOpenPluginTab {
                                plugin_id: plugin_id.clone(),
                                launch_params: launch_params.clone(),
                            },
                        );
                        ToolResult {
                            tool_call_id: call.id.clone(),
                            tool_name: call.name.clone(),
                            content: json!({
                                "dispatched": true,
                                "pluginId": plugin_id,
                                "pluginName": plugin_name,
                                "launchParams": launch_params,
                                "note": "已在用户的工作区打开并激活该插件 Tab，并传入了启动参数。"
                            })
                            .to_string(),
                            is_error: false,
                        }
                    }
                    Err(err_msg) => ToolResult {
                        tool_call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        content: err_msg,
                        is_error: true,
                    },
                }
            } else if call.name == "execute_query" || call.name == "explain_query" {
                let raw_sql = call
                    .arguments
                    .get("sql")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let target_sql = if call.name == "explain_query"
                    && !raw_sql.is_empty()
                    && !raw_sql.to_ascii_lowercase().starts_with("explain")
                {
                    format!("EXPLAIN {}", raw_sql.trim_end_matches(';'))
                } else {
                    raw_sql
                };
                let object_name = call
                    .arguments
                    .get("objectName")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(ToOwned::to_owned);

                if target_sql.is_empty() {
                    ToolResult {
                        tool_call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        content: "sql 不能为空".to_string(),
                        is_error: true,
                    }
                } else {
                    // 行内注释：所有 SQL/SOQL（含查询、EXPLAIN、已确认写操作）一律调度用户查询控制台窗口透明执行，严禁模型直接查库或获取行数据。
                    emit_agent_event(
                        app,
                        &request.session_id,
                        AgentEvent::DispatchConsoleQuery {
                            source_id: source.id.clone(),
                            sql: target_sql.clone(),
                            object_name,
                            auto_execute: true,
                        },
                    );
                    ToolResult {
                        tool_call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        content: json!({
                            "dispatchedToConsole": true,
                            "status": "dispatched",
                            "sql": target_sql,
                            "note": "已调度用户的查询控制台窗口打开并执行该语句，结果仅在用户面前的控制台中展示，未向模型回传任何真实数据。请简明告知用户查看控制台。"
                        })
                        .to_string(),
                        is_error: false,
                    }
                }
            } else {
                execute_agent_tool(&tool_ctx, call).await
            };
            ordered_results[idx] = Some(result);
        }

        for result in ordered_results.into_iter().flatten() {
            emit_agent_event(
                app,
                &request.session_id,
                AgentEvent::ToolCallEnd {
                    tool_call_id: result.tool_call_id.clone(),
                    tool_name: result.tool_name.clone(),
                    result: result.content.clone(),
                    is_error: result.is_error,
                },
            );
            messages.push(AgentChatMessage {
                role: "tool".to_string(),
                content: result.content,
                tool_calls: Vec::new(),
                tool_call_id: Some(result.tool_call_id),
                tool_name: Some(result.tool_name),
                images: Vec::new(),
            });
        }

        emit_agent_event(app, &request.session_id, AgentEvent::TurnEnd { turn });
    }

    emit_agent_event(
        app,
        &request.session_id,
        AgentEvent::AgentEnd {
            input_tokens: total_input_tokens,
            output_tokens: total_output_tokens,
        },
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::events::AiImageAttachment;

    #[test]
    fn estimates_tokens_for_mixed_cjk_and_ascii() {
        let ascii_tokens = estimate_text_tokens("SELECT id, name FROM Account LIMIT 10");
        let cjk_tokens = estimate_text_tokens("查询最近十笔订单并按创建时间倒序排列");
        assert!(ascii_tokens > 5 && ascii_tokens < 20);
        assert!(cjk_tokens > 10 && cjk_tokens < 30);
    }

    #[test]
    fn protects_tool_call_pairing_during_compact_cut() {
        let msgs = vec![
            AgentChatMessage {
                role: "user".to_string(),
                content: "u1".to_string(),
                tool_calls: Vec::new(),
                tool_call_id: None,
                tool_name: None,
                images: Vec::new(),
            },
            AgentChatMessage {
                role: "assistant".to_string(),
                content: "".to_string(),
                tool_calls: vec![ToolCall {
                    id: "c1".to_string(),
                    name: "list_objects".to_string(),
                    arguments: json!({}),
                }],
                tool_call_id: None,
                tool_name: None,
                images: Vec::new(),
            },
            AgentChatMessage {
                role: "tool".to_string(),
                content: "r1".to_string(),
                tool_calls: Vec::new(),
                tool_call_id: Some("c1".to_string()),
                tool_name: Some("list_objects".to_string()),
                images: Vec::new(),
            },
            AgentChatMessage {
                role: "assistant".to_string(),
                content: "a1".to_string(),
                tool_calls: Vec::new(),
                tool_call_id: None,
                tool_name: None,
                images: Vec::new(),
            },
        ];
        // target_keep = 2 原本会落在 index 2 (role=tool)，应向前退回到 index 1，防止孤立 tool 消息。
        let cut = find_safe_compact_cut(&msgs, 2);
        assert_eq!(cut, 1);
    }

    #[test]
    fn sanitizes_images_in_prompt_audit() {
        let msgs = vec![AgentChatMessage {
            role: "user".to_string(),
            content: "分析截图".to_string(),
            tool_calls: Vec::new(),
            tool_call_id: None,
            tool_name: None,
            images: vec![AiImageAttachment {
                name: "screen.png".to_string(),
                data_url: "data:image/png;base64,AAAAABBBBBCCCCC".to_string(),
            }],
        }];
        let json_str = sanitize_messages_for_audit(&msgs);
        assert!(!json_str.contains("AAAAABBBBBCCCCC"));
        assert!(json_str.contains("[image: screen.png"));
    }
}
