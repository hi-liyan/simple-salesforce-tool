use super::{CliStartRequest, Phase, TaskEntry, MAX_AUDIT_DETAIL_BYTES};
use crate::app_state::AppState;
use crate::services::plugin_audit_service::PluginAuditService;
use crate::services::plugin_cli_process::{ManagedProcess, Output, POLL_INTERVAL};
use std::sync::{atomic::Ordering, Arc};
use tauri::Manager;

/// 通用受控 CLI 后台工作线程：管理进程生命周期并采集 stdout/stderr 增量行流。
pub(super) fn run(
    entry: Arc<TaskEntry>,
    request: CliStartRequest,
    app_handle: Option<tauri::AppHandle>,
) {
    let mut final_phase = Phase::Failed;
    let mut final_exit_code: Option<i32> = None;
    let mut final_message = format!("{} 执行未完成。", request.binary.trim());

    if entry.cancel.load(Ordering::Acquire) {
        final_phase = Phase::Stopped;
        final_message = "任务已停止。".into();
    } else if let Ok((mut child, output)) = ManagedProcess::spawn(request.command()) {
        if let Ok(mut view) = entry.view.lock() {
            if view.phase == Phase::Starting {
                view.phase = Phase::Running;
                view.message = format!("{} 运行中。", request.binary.trim());
            }
        }
        let mut exited = None;
        let mut drain_ticks = 0;
        loop {
            if entry.cancel.load(Ordering::Acquire) {
                final_phase = Phase::Stopped;
                final_message = "任务已按请求停止。".into();
                break;
            }
            match output.recv_timeout(POLL_INTERVAL) {
                Ok(Output::Stdout(line)) => push_output(&entry, "stdout", line),
                Ok(Output::Stderr(line)) => push_output(&entry, "stderr", line),
                Err(_) => {
                    if exited.is_some() {
                        drain_ticks += 1;
                    } else {
                        std::thread::sleep(POLL_INTERVAL);
                    }
                }
            }
            if exited.is_none() {
                match child.try_wait() {
                    Ok(status) => exited = status,
                    Err(_) => break,
                }
            }
            // 行内注释：进程退出后短暂消费剩余管道输出，避免遗漏尾部 stdout/stderr。
            if let Some(status) = exited {
                if drain_ticks >= 2 {
                    final_phase = Phase::Exited;
                    final_exit_code = status.code();
                    final_message = if status.success() {
                        format!("{} 已正常退出。", request.binary.trim())
                    } else {
                        format!(
                            "{} 已退出（退出码：{}）。",
                            request.binary.trim(),
                            status
                                .code()
                                .map(|c| c.to_string())
                                .unwrap_or_else(|| "未知".into())
                        )
                    };
                    break;
                }
            }
        }
        // 行内注释：显式释放进程包装器以立即回收整个进程树与本地监听端口。
        drop(child);
    } else {
        final_phase = Phase::Failed;
        final_message = format!(
            "无法启动 {}。请确认其已安装并在系统 PATH 中可见。",
            request.binary.trim()
        );
    }

    entry.local_done.store(true, Ordering::Release);
    if let (Some(audit_id), Some(app)) = (entry.audit_id, app_handle.as_ref()) {
        if let Some(state) = app.try_state::<AppState>() {
            let status_str = match final_phase {
                Phase::Exited if final_exit_code == Some(0) => "success",
                Phase::Stopped => "stopped",
                _ => "failed",
            };
            let error_msg = if status_str == "success" || status_str == "stopped" {
                ""
            } else {
                final_message.as_str()
            };
            let output_text = entry
                .audit_output
                .lock()
                .map(|s| s.clone())
                .unwrap_or_default();
            let duration_ms = entry.started_at.elapsed().as_millis() as i64;
            let _ = PluginAuditService::new(&state.storage).finish_cli_audit(
                audit_id,
                &output_text,
                status_str,
                final_exit_code,
                duration_ms,
                error_msg,
            );
        }
    }
    if let Ok(mut view) = entry.view.lock() {
        view.phase = final_phase;
        view.exit_code = final_exit_code;
        view.message = final_message;
        if let Ok(buf) = entry.output.lock() {
            view.next_cursor = buf.next_cursor();
        }
    }
}

/// 将单行输出写入任务环形缓冲与审计聚合缓冲，并同步更新视图游标。
fn push_output(entry: &TaskEntry, stream: &'static str, raw_line: String) {
    let cleaned = raw_line.trim_end_matches(&['\r', '\n'][..]).to_string();
    if let Ok(mut audit_buf) = entry.audit_output.lock() {
        if audit_buf.len() < MAX_AUDIT_DETAIL_BYTES {
            let line_entry = format!("[{stream}] {cleaned}\n");
            let remaining = MAX_AUDIT_DETAIL_BYTES.saturating_sub(audit_buf.len());
            if line_entry.len() <= remaining {
                audit_buf.push_str(&line_entry);
            } else {
                let mut end = remaining;
                while end > 0 && !line_entry.is_char_boundary(end) {
                    end -= 1;
                }
                audit_buf.push_str(&line_entry[..end]);
            }
        }
    }
    let cursor = if let Ok(mut buf) = entry.output.lock() {
        buf.push(stream, cleaned)
    } else {
        return;
    };
    if let Ok(mut view) = entry.view.lock() {
        view.next_cursor = cursor;
    }
}
