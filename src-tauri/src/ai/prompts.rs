use serde::Serialize;
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

/// Agent 主系统提示词基础模板（集中维护，支持编译期内嵌与版本指纹追踪）。
const SYSTEM_AGENT_TEMPLATE: &str = include_str!("prompts/system_agent.md");
/// 上下文 Tier 2 LLM 语义摘要压缩专用提示词模板。
const COMPACT_SUMMARY_TEMPLATE: &str = include_str!("prompts/compact_summary.md");
/// 兼容单轮接口默认提示词模板。
const COMPAT_TURN_TEMPLATE: &str = include_str!("prompts/compat_turn.md");

/// 计算集中提示词模板集合的短版本指纹（`v1-<sha256_8>`），用于提示词审计与版本对比。
static PROMPT_VERSION_HASH: LazyLock<String> = LazyLock::new(|| {
    let mut hasher = Sha256::new();
    hasher.update(SYSTEM_AGENT_TEMPLATE.as_bytes());
    hasher.update(b"\n---\n");
    hasher.update(COMPACT_SUMMARY_TEMPLATE.as_bytes());
    hasher.update(b"\n---\n");
    hasher.update(COMPAT_TURN_TEMPLATE.as_bytes());
    let digest = hasher.finalize();
    let hex_prefix: String = digest.iter().take(4).map(|b| format!("{b:02x}")).collect();
    format!("v1-{hex_prefix}")
});

/// 提示词注册表条目视图（供前端设置/审计中心只读审阅）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptTemplateEntryView {
    /// 模板唯一标识。
    pub key: String,
    /// 模板中文名称。
    pub name: String,
    /// 模板用途说明。
    pub description: String,
    /// 模板原始内容。
    pub content: String,
}

/// 提示词集中注册表元信息视图。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptRegistryInfoView {
    /// 当前提示词集合版本号（SHA-256 短指纹）。
    pub prompt_version: String,
    /// 内置模板列表。
    pub templates: Vec<PromptTemplateEntryView>,
}

/// 返回当前集中提示词注册表的版本指纹。
pub fn current_prompt_version() -> &'static str {
    PROMPT_VERSION_HASH.as_str()
}

/// 获取集中提示词注册表详情（供审计中心查看与对比）。
pub fn get_prompt_registry_info() -> PromptRegistryInfoView {
    PromptRegistryInfoView {
        prompt_version: current_prompt_version().to_string(),
        templates: vec![
            PromptTemplateEntryView {
                key: "system_agent".to_string(),
                name: "Agent 主系统提示词".to_string(),
                description: "定义 Agent 角色、数据源环境护栏、技能指令及控制台调度规范。"
                    .to_string(),
                content: SYSTEM_AGENT_TEMPLATE.to_string(),
            },
            PromptTemplateEntryView {
                key: "compact_summary".to_string(),
                name: "上下文 Tier 2 摘要提示词".to_string(),
                description: "当对话接近上下文窗口上限时，用于提炼结构化语义摘要。".to_string(),
                content: COMPACT_SUMMARY_TEMPLATE.to_string(),
            },
            PromptTemplateEntryView {
                key: "compat_turn".to_string(),
                name: "兼容单轮提示词".to_string(),
                description: "供兼容接口使用的基础问答提示词。".to_string(),
                content: COMPAT_TURN_TEMPLATE.to_string(),
            },
        ],
    }
}

/// 解析快捷技能对应的目标提示语。
fn resolve_skill_hint(action: Option<&str>) -> &'static str {
    match action.unwrap_or("general") {
        "generate" => "用户目标：根据需求与真实 Schema 生成精确可执行的查询或变更语句。",
        "explain" => "用户目标：结合上下文或表结构，逐段解释语句的语义、关联关系与预期结果。",
        "optimize" => "用户目标：分析索引命中、扫描范围与写法瓶颈，必要时执行 EXPLAIN 分析，给出可落地的优化方案。",
        "fix" => "用户目标：定位报错原因（语法、字段不存在、类型或权限问题），并给出修复后的完整语句。",
        "explore" => "用户目标：主动探索数据源结构、核心表关系，输出结构化总结。",
        _ => "用户目标：高效解决用户的数据库查询、分析与开发问题。",
    }
}

/// 解析数据源运行环境安全护栏提示。
fn resolve_env_guard(environment: &str, read_only: bool) -> &'static str {
    if read_only {
        "注意：当前数据源被标记为【只读】，严禁生成或尝试执行任何修改数据的语句。"
    } else if environment.eq_ignore_ascii_case("prod") {
        "注意：当前数据源为【生产环境】，请格外谨慎，优先使用只读查询验证条件。"
    } else {
        "当前数据源允许常规查询与受安全网关保护的变更操作。"
    }
}

/// 根据数据源驱动能力与快捷技能动态装配 Agent 系统提示词（零数据源硬编码）。
pub fn build_agent_system_prompt(
    source_name: &str,
    query_language: &str,
    environment: &str,
    read_only: bool,
    action: Option<&str>,
    custom_instructions: &str,
) -> String {
    let lang_upper = query_language.to_uppercase();
    let env_guard = resolve_env_guard(environment, read_only);
    let skill_hint = resolve_skill_hint(action);

    let mut prompt = SYSTEM_AGENT_TEMPLATE
        .replace("{{source_name}}", source_name)
        .replace("{{query_language_upper}}", &lang_upper)
        .replace("{{query_language}}", query_language)
        .replace("{{environment}}", environment)
        .replace("{{env_guard}}", env_guard)
        .replace("{{skill_hint}}", skill_hint)
        .trim_end()
        .to_string();

    if !custom_instructions.trim().is_empty() {
        prompt.push_str("\n\n用户全局自定义规范：\n");
        prompt.push_str(custom_instructions.trim());
    }
    prompt
}

/// 获取 Tier 2 上下文语义摘要提示词。
pub fn compact_summary_system_prompt() -> &'static str {
    COMPACT_SUMMARY_TEMPLATE.trim()
}

/// 获取兼容单轮接口提示词。
pub fn compat_turn_system_prompt() -> &'static str {
    COMPAT_TURN_TEMPLATE.trim()
}
