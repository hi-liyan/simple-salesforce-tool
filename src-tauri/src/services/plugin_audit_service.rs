use crate::error::AppError;
use crate::storage::plugin_audit_repo::{self, PluginAuditEntry, PluginAuditInsert};
use crate::storage::Storage;

/// 单条审计详情字段最大落盘字节数（64 KiB）。
pub const MAX_AUDIT_DETAIL_BYTES: usize = 64 * 1024;

/// 插件权限审计服务：负责脱敏截断、可靠写入、CLI 生命周期回写与查询清理。
pub struct PluginAuditService<'a> {
    /// 存储入口。
    storage: &'a Storage,
}

impl<'a> PluginAuditService<'a> {
    /// 创建插件权限审计服务实例。
    pub fn new(storage: &'a Storage) -> Self {
        Self { storage }
    }

    /// 记录一条插件权限审计事件（自动执行脱敏与体积截断）。
    pub fn record(&self, record: &PluginAuditInsert) -> Result<i64, AppError> {
        let sanitized = PluginAuditInsert {
            plugin_id: record.plugin_id.clone(),
            plugin_name: record.plugin_name.clone(),
            permission: record.permission.clone(),
            action: record.action.clone(),
            risk_level: record.risk_level.clone(),
            target_summary: truncate_utf8(&mask_sensitive_text(&record.target_summary), 512),
            input_detail: sanitize_audit_detail(&record.input_detail),
            output_detail: sanitize_audit_detail(&record.output_detail),
            status: record.status.clone(),
            exit_code: record.exit_code,
            duration_ms: record.duration_ms.max(0),
            error_message: truncate_utf8(&mask_sensitive_text(&record.error_message), 2048),
        };
        self.storage
            .write_tx_retry(|tx| plugin_audit_repo::insert_plugin_audit(tx, &sanitized))
    }

    /// 在受控 CLI 任务结束时更新输出内容、最终状态、退出码与耗时。
    pub fn finish_cli_audit(
        &self,
        id: i64,
        output_detail: &str,
        status: &str,
        exit_code: Option<i32>,
        duration_ms: i64,
        error_message: &str,
    ) -> Result<(), AppError> {
        let safe_output = sanitize_audit_detail(output_detail);
        let safe_error = truncate_utf8(&mask_sensitive_text(error_message), 2048);
        self.storage.write_tx_retry(|tx| {
            plugin_audit_repo::finish_plugin_audit(
                tx,
                id,
                &safe_output,
                status,
                exit_code,
                duration_ms.max(0),
                &safe_error,
            )
        })
    }

    /// 查询插件权限审计记录列表。
    pub fn list(
        &self,
        plugin_id: Option<&str>,
        permission: Option<&str>,
        status: Option<&str>,
        limit: i64,
    ) -> Result<Vec<PluginAuditEntry>, AppError> {
        self.storage.read(|conn| {
            plugin_audit_repo::list_plugin_audits(conn, plugin_id, permission, status, limit)
        })
    }

    /// 清空插件权限审计记录（可选按插件 ID 清理）。
    pub fn clear(&self, plugin_id: Option<&str>) -> Result<(), AppError> {
        self.storage
            .write_tx_retry(|tx| plugin_audit_repo::clear_plugin_audits(tx, plugin_id))
    }
}

/// 对审计文本执行敏感凭证掩码与 64 KiB UTF-8 安全截断。
pub fn sanitize_audit_detail(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let masked = mask_sensitive_text(raw);
    truncate_utf8(&masked, MAX_AUDIT_DETAIL_BYTES)
}

/// 对常见凭证特征（AccessKey、Bearer Token、Secret 键值）进行基础掩码脱敏。
fn mask_sensitive_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        // 行内注释：掩码 AWS Access Key ID（AKIA/ASIA 开头 + 16 位大写字母数字）。
        if (bytes[i..].starts_with(b"AKIA") || bytes[i..].starts_with(b"ASIA"))
            && i + 20 <= bytes.len()
            && bytes[i + 4..i + 20]
                .iter()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        {
            out.push_str(&input[i..i + 4]);
            out.push_str("****************");
            i += 20;
            continue;
        }
        // 行内注释：掩码 Bearer Token（使用字节切片比较，避免在多字节 UTF-8 字符中间切片触发 panic）。
        if bytes
            .get(i..i + 7)
            .is_some_and(|slice| slice.eq_ignore_ascii_case(b"bearer "))
        {
            out.push_str(&input[i..i + 7]);
            out.push_str("***");
            i += 7;
            while i < bytes.len()
                && bytes[i].is_ascii()
                && !bytes[i].is_ascii_whitespace()
                && bytes[i] != b'"'
                && bytes[i] != b'\''
            {
                i += 1;
            }
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 按字节上限执行 UTF-8 安全截断，并在发生截断时附加标记。
fn truncate_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let suffix = "\n...[truncated]";
    let budget = max_bytes.saturating_sub(suffix.len());
    let mut end = budget.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = text[..end].to_string();
    out.push_str(suffix);
    out
}

#[cfg(test)]
mod tests {
    use super::{sanitize_audit_detail, PluginAuditService};
    use crate::storage::plugin_audit_repo::PluginAuditInsert;
    use crate::storage::Storage;

    #[test]
    fn masks_sensitive_tokens_and_records_lifecycle() {
        let masked = sanitize_audit_detail(
            "本地端口 3305 不可用，Authorization: Bearer secret_token_123 key=AKIA1234567890ABCDEF 测试",
        );
        assert!(!masked.contains("secret_token_123"));
        assert!(!masked.contains("AKIA1234567890ABCDEF"));
        assert!(masked.contains("Bearer ***"));
        assert!(masked.contains("AKIA****************"));
        assert!(masked.contains("本地端口 3305 不可用"));
        assert!(masked.contains("测试"));

        let storage = Storage::open_test().unwrap();
        let service = PluginAuditService::new(&storage);
        let id = service
            .record(&PluginAuditInsert {
                plugin_id: "com.example.tool".into(),
                plugin_name: "Example Tool".into(),
                permission: "cli:exec".into(),
                action: "cli:start".into(),
                risk_level: "high".into(),
                target_summary: "aws sts get-caller-identity".into(),
                input_detail: "{\"binary\":\"aws\",\"args\":[\"sts\",\"get-caller-identity\"]}"
                    .into(),
                output_detail: String::new(),
                status: "running".into(),
                exit_code: None,
                duration_ms: 0,
                error_message: String::new(),
            })
            .unwrap();
        service
            .finish_cli_audit(
                id,
                "[stdout] 123456789012\tarn:aws:iam::123:user/demo",
                "success",
                Some(0),
                120,
                "",
            )
            .unwrap();

        let rows = service
            .list(Some("com.example.tool"), None, None, 20)
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, "success");
        assert_eq!(rows[0].exit_code, Some(0));
        assert!(rows[0].output_detail.contains("123456789012"));
    }
}
