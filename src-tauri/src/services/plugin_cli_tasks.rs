use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

mod types;
mod worker;

pub use types::{CliPollResponse, CliStartRequest, CliTaskView, Phase};

use crate::services::plugin_audit_service::{PluginAuditService, MAX_AUDIT_DETAIL_BYTES};
use crate::services::plugin_package_service::{validate_cli_binary_name, ExternalPluginManifest};
use crate::storage::plugin_audit_repo::PluginAuditInsert;
use crate::storage::{plugin_repo, Storage};
use types::OutputBuffer;
use worker::run;

/// 活跃任务上限，避免插件滥用本机进程。
const MAX_ACTIVE: usize = 8;
/// 仅在内存中保留最近的任务条目，不写入 SQLite。
const MAX_TASKS: usize = 24;

/// 单任务的宿主所有权、取消标记与共享状态。
pub(super) struct TaskEntry {
    /// 来自经宿主鉴权后的插件 ID。
    owner: String,
    /// 后台线程取消信号。
    cancel: AtomicBool,
    /// 本地进程树已回收完成标记。
    local_done: AtomicBool,
    /// 关联的权限审计记录主键（可选）。
    audit_id: Option<i64>,
    /// 任务启动时刻（用于计算总耗时）。
    started_at: Instant,
    /// 共享任务状态视图。
    view: Mutex<CliTaskView>,
    /// 增量输出缓冲。
    output: Mutex<OutputBuffer>,
    /// 审计用聚合输出缓冲（上限 64 KiB）。
    audit_output: Mutex<String>,
}

/// 通用受控 CLI 任务注册表。
#[derive(Default)]
pub struct PluginCliTasks {
    /// 已启动任务按时间倒序保存，活跃任务不会被淘汰。
    entries: Mutex<VecDeque<Arc<TaskEntry>>>,
}

impl PluginCliTasks {
    /// 二次校验插件是否已启用、拥有 `cli:exec` 权限且目标程序在 `cliBinaries` 白名单内。
    pub fn authorize(
        storage: &Storage,
        owner: &str,
        binary: Option<&str>,
    ) -> Result<String, String> {
        let record = storage
            .read(|conn| plugin_repo::get_installed_plugin(conn, owner))
            .map_err(|_| "无法核验插件授权。".to_string())?
            .ok_or_else(|| "插件尚未安装。".to_string())?;
        if !record.enabled {
            return Err("插件当前未启用。".into());
        }
        let permissions =
            serde_json::from_str::<Vec<String>>(&record.granted_permissions).unwrap_or_default();
        if !permissions.iter().any(|p| p == "cli:exec") {
            return Err("插件未获授 cli:exec 权限。".into());
        }
        if let Some(target_bin) = binary {
            validate_cli_binary_name(target_bin).map_err(|e| e.to_string_error())?;
            let manifest = serde_json::from_str::<ExternalPluginManifest>(&record.manifest_json)
                .map_err(|_| "无法解析插件清单以核验 cliBinaries。".to_string())?;
            if !manifest
                .cli_binaries
                .iter()
                .any(|allowed| allowed.trim() == target_bin.trim())
            {
                return Err(format!(
                    "程序 {target_bin} 未在插件 manifest.cliBinaries 白名单中声明。"
                ));
            }
        }
        Ok(record.name)
    }

    /// 校验并启动通用受控 CLI 后台任务（同时写入权限审计记录）。
    pub fn start(
        &self,
        storage: &Storage,
        owner: String,
        request: CliStartRequest,
        app_handle: Option<tauri::AppHandle>,
    ) -> Result<CliTaskView, String> {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let plugin_name = match Self::authorize(storage, &owner, Some(&request.binary)) {
            Ok(name) => name,
            Err(err) => {
                // 行内注释：鉴权拦截同样写入权限审计，确保越权尝试可追溯。
                let _ = PluginAuditService::new(storage).record(&PluginAuditInsert {
                    plugin_id: owner,
                    plugin_name: String::new(),
                    permission: "cli:exec".into(),
                    action: "cli:start".into(),
                    risk_level: "high".into(),
                    target_summary: format!("{} {}", request.binary.trim(), request.args.join(" ")),
                    input_detail: serde_json::to_string(&request).unwrap_or_default(),
                    output_detail: String::new(),
                    status: "denied".into(),
                    exit_code: None,
                    duration_ms: 0,
                    error_message: err.clone(),
                });
                return Err(err);
            }
        };
        if entries
            .iter()
            .filter(|entry| entry.view.lock().is_ok_and(|v| v.phase.active()))
            .count()
            >= MAX_ACTIVE
        {
            return Err("运行中的 CLI 任务过多，请停止不再使用的任务。".into());
        }
        if let Err(err) = request.validate() {
            let _ = PluginAuditService::new(storage).record(&PluginAuditInsert {
                plugin_id: owner,
                plugin_name,
                permission: "cli:exec".into(),
                action: "cli:start".into(),
                risk_level: "high".into(),
                target_summary: format!("{} {}", request.binary.trim(), request.args.join(" ")),
                input_detail: serde_json::to_string(&request).unwrap_or_default(),
                output_detail: String::new(),
                status: "failed".into(),
                exit_code: None,
                duration_ms: 0,
                error_message: err.clone(),
            });
            return Err(err);
        }
        let audit_id = PluginAuditService::new(storage)
            .record(&PluginAuditInsert {
                plugin_id: owner.clone(),
                plugin_name,
                permission: "cli:exec".into(),
                action: "cli:start".into(),
                risk_level: "high".into(),
                target_summary: format!("{} {}", request.binary.trim(), request.args.join(" ")),
                input_detail: serde_json::to_string(&request).unwrap_or_default(),
                output_detail: String::new(),
                status: "running".into(),
                exit_code: None,
                duration_ms: 0,
                error_message: String::new(),
            })
            .ok();
        let view = CliTaskView {
            id: uuid::Uuid::new_v4().to_string(),
            binary: request.binary.trim().to_string(),
            args: request.args.clone(),
            phase: Phase::Starting,
            exit_code: None,
            message: format!("正在启动 {}…", request.binary.trim()),
            next_cursor: 0,
        };
        let entry = Arc::new(TaskEntry {
            owner,
            cancel: AtomicBool::new(false),
            local_done: AtomicBool::new(false),
            audit_id,
            started_at: Instant::now(),
            view: Mutex::new(view.clone()),
            output: Mutex::new(OutputBuffer::default()),
            audit_output: Mutex::new(String::new()),
        });
        let worker = Arc::clone(&entry);
        std::thread::Builder::new()
            .name("plugin-cli-exec".into())
            .spawn(move || run(worker, request, app_handle))
            .map_err(|_| "无法创建 CLI 后台任务。".to_string())?;
        entries.push_front(entry);
        if entries.len() > MAX_TASKS {
            if let Some(index) = entries
                .iter()
                .rposition(|entry| entry.view.lock().is_ok_and(|v| !v.phase.active()))
            {
                entries.remove(index);
            }
        }
        Ok(view)
    }

    /// 查询调用方指定任务的最新状态与增量输出行。
    pub fn poll(
        &self,
        owner: &str,
        id: &str,
        cursor: Option<usize>,
    ) -> Result<CliPollResponse, String> {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = entries
            .iter()
            .find(|entry| entry.owner == owner && entry.view.lock().is_ok_and(|view| view.id == id))
            .ok_or_else(|| "该任务不存在或不属于当前插件。".to_string())?;
        let (lines, next_cursor) = entry
            .output
            .lock()
            .map_err(|_| "CLI 输出锁不可用。")?
            .read_from(cursor.unwrap_or(0));
        let mut view = entry.view.lock().map_err(|_| "CLI 状态锁不可用。")?.clone();
        view.next_cursor = next_cursor;
        Ok(CliPollResponse {
            view,
            lines,
            next_cursor,
        })
    }

    /// 只允许查询调用方自己创建的任务列表。
    pub fn list(&self, owner: &str) -> Result<Vec<CliTaskView>, String> {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(entries
            .iter()
            .filter(|entry| entry.owner == owner)
            .filter_map(|entry| entry.view.lock().ok().map(|v| v.clone()))
            .collect())
    }

    /// 请求停止指定任务并回收进程树。
    pub fn stop(&self, owner: &str, id: &str) -> Result<(), String> {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for entry in entries.iter().filter(|entry| entry.owner == owner) {
            if let Ok(mut view) = entry.view.lock() {
                if view.id == id {
                    if view.phase.active() {
                        entry.cancel.store(true, Ordering::Release);
                        view.phase = Phase::Stopping;
                        view.message = "正在停止…".into();
                    }
                    return Ok(());
                }
            }
        }
        Err("该任务不存在或不属于当前插件。".into())
    }

    /// 禁用、卸载、升级或应用退出时撤销任务，等待进程树回收到上限。
    pub fn stop_owner(&self, owner: Option<&str>) {
        let selected = if let Ok(mut entries) = self.entries.lock() {
            let mut selected = Vec::new();
            entries.retain(|entry| {
                if owner.is_none_or(|owner| entry.owner == owner) {
                    entry.cancel.store(true, Ordering::Release);
                    selected.push(Arc::clone(entry));
                    false
                } else {
                    true
                }
            });
            selected
        } else {
            return;
        };
        let until = Instant::now() + Duration::from_secs(2);
        while selected
            .iter()
            .any(|entry| !entry.local_done.load(Ordering::Acquire))
            && Instant::now() < until
        {
            std::thread::sleep(Duration::from_millis(25));
        }
    }
}
