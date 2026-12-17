use std::collections::VecDeque;
use std::net::{Ipv4Addr, TcpListener};
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::services::plugin_package_service::validate_cli_binary_name;

/// 单任务内存中最多保留的增量输出行数。
const MAX_BUFFERED_LINES: usize = 500;
/// 单次调用最多允许传入的参数个数。
const MAX_ARGS_COUNT: usize = 64;
/// 单个参数最大字节数（16 KiB）。
const MAX_ARG_BYTES: usize = 16 * 1024;

/// 通用受控 CLI 启动请求；不接受 Shell 字符串或自定义环境变量。
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CliStartRequest {
    /// 目标可执行程序名（必须在插件 manifest.cliBinaries 白名单内）。
    pub binary: String,
    /// 参数数组（直接作为 argv 传递给操作系统，不经过 Shell）。
    #[serde(default)]
    pub args: Vec<String>,
    /// 可选：启动前预检本地 TCP 端口是否可用。
    pub check_local_port: Option<u16>,
}

impl CliStartRequest {
    /// 校验通用参数安全性与本地端口可用性。
    pub fn validate(&self) -> Result<(), String> {
        validate_cli_binary_name(&self.binary).map_err(|e| e.to_string_error())?;
        if self.args.len() > MAX_ARGS_COUNT {
            return Err(format!("CLI 参数数量过多（上限 {MAX_ARGS_COUNT}）。"));
        }
        for arg in &self.args {
            if arg.len() > MAX_ARG_BYTES {
                return Err("单个 CLI 参数体积超出限制。".into());
            }
            if arg.bytes().any(|b| b == 0) {
                return Err("CLI 参数包含非法空字节。".into());
            }
        }
        if let Some(port) = self.check_local_port {
            if port == 0 {
                return Err("本地端口必须在 1 至 65535 之间。".into());
            }
            // 行内注释：预检后即释放句柄，供子进程后续实际监听。
            TcpListener::bind((Ipv4Addr::LOCALHOST, port))
                .map_err(|_| format!("本地端口 {port} 不可用，请更换端口。"))?;
        }
        Ok(())
    }

    /// 构造无 Shell 隔离的底层 `Command`。
    pub(super) fn command(&self) -> Command {
        let mut command = Command::new(self.binary.trim());
        command.args(&self.args);
        command
    }
}

/// 通用 CLI 任务生命周期。
#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    /// 进程正在启动。
    Starting,
    /// 进程已启动并处于运行中。
    Running,
    /// 已收到停止请求，正在回收进程树。
    Stopping,
    /// 进程已自行退出（通过 `exitCode` 区分成功或失败）。
    Exited,
    /// 已按用户或宿主请求停止。
    Stopped,
    /// 启动失败或参数/进程异常。
    Failed,
}

impl Phase {
    /// 是否仍占用运行配额。
    pub(super) fn active(self) -> bool {
        matches!(self, Self::Starting | Self::Running | Self::Stopping)
    }
}

/// 增量输出行结构。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliOutputLine {
    /// 输出流名称（`stdout` 或 `stderr`）。
    pub stream: &'static str,
    /// 单行文本内容。
    pub text: String,
}

/// 对外暴露的通用 CLI 任务状态视图。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliTaskView {
    /// 宿主分配的唯一任务 ID。
    pub id: String,
    /// 目标可执行程序名。
    pub binary: String,
    /// 启动参数列表。
    pub args: Vec<String>,
    /// 当前生命周期阶段。
    pub phase: Phase,
    /// 进程退出码（仅在退出后存在）。
    pub exit_code: Option<i32>,
    /// 人类可读状态描述。
    pub message: String,
    /// 当前最新输出游标。
    pub next_cursor: usize,
}

/// 增量轮询响应：包含当前状态与自上次游标以来的新输出行。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliPollResponse {
    /// 当前任务状态快照。
    pub view: CliTaskView,
    /// 新增输出行。
    pub lines: Vec<CliOutputLine>,
    /// 下一次轮询应传入的游标。
    pub next_cursor: usize,
}

/// 有界输出环形缓冲：支持单调游标增量拉取。
#[derive(Default)]
pub(super) struct OutputBuffer {
    /// 当前队列首元素对应的全局行号。
    base_seq: usize,
    /// 缓冲的输出行。
    lines: VecDeque<CliOutputLine>,
}

impl OutputBuffer {
    /// 追加一行输出，超出上限时淘汰最旧行。
    pub(super) fn push(&mut self, stream: &'static str, text: String) -> usize {
        if self.lines.len() >= MAX_BUFFERED_LINES {
            self.lines.pop_front();
            self.base_seq += 1;
        }
        self.lines.push_back(CliOutputLine { stream, text });
        self.next_cursor()
    }

    /// 返回当前全局行号游标。
    pub(super) fn next_cursor(&self) -> usize {
        self.base_seq + self.lines.len()
    }

    /// 从指定游标读取新增输出行。
    pub(super) fn read_from(&self, cursor: usize) -> (Vec<CliOutputLine>, usize) {
        let start = cursor.saturating_sub(self.base_seq);
        let lines = if start >= self.lines.len() {
            Vec::new()
        } else {
            self.lines.iter().skip(start).cloned().collect()
        };
        (lines, self.next_cursor())
    }
}
