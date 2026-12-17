use process_wrap::std::{ChildWrapper, CommandWrap};
use std::io::{self, BufRead, BufReader, Read};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

/// 只在宿主内部传递的 CLI 输出事件。
pub(super) enum Output {
    /// 标准输出行。
    Stdout(String),
    /// 标准错误行。
    Stderr(String),
}

/// 托管进程及其子进程树，回收时一起终止衍生子进程。
pub(super) struct ManagedProcess {
    /// CLI 主进程。
    child: Box<dyn ChildWrapper>,
}

impl ManagedProcess {
    /// 启动独立进程，不经过 shell，隐藏控制台并隔离进程树。
    pub(super) fn spawn(mut command: Command) -> io::Result<(Self, Receiver<Output>)> {
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut command = CommandWrap::from(command);
        #[cfg(unix)]
        command.wrap(process_wrap::std::ProcessGroup::leader());
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW：保留管道和系统浏览器，不额外弹出控制台窗口。
            command.wrap(process_wrap::std::CreationFlags(
                windows::Win32::System::Threading::CREATE_NO_WINDOW,
            ));
            command.wrap(process_wrap::std::JobObject);
        }
        let mut child = command.spawn()?;
        let (tx, rx) = mpsc::sync_channel(64);
        for (pipe, stderr) in [
            (
                child
                    .stdout()
                    .take()
                    .map(|p| Box::new(p) as Box<dyn Read + Send>),
                false,
            ),
            (
                child
                    .stderr()
                    .take()
                    .map(|p| Box::new(p) as Box<dyn Read + Send>),
                true,
            ),
        ] {
            let Some(pipe) = pipe else { continue };
            let tx = tx.clone();
            std::thread::spawn(move || {
                // 按块读取并限制每行大小，避免无限增长的输出缓冲。
                let mut reader = BufReader::new(pipe);
                let mut line = Vec::new();
                loop {
                    let Ok(buf) = reader.fill_buf() else { break };
                    if buf.is_empty() {
                        if !line.is_empty() {
                            let text = String::from_utf8_lossy(&line).into_owned();
                            let _ = tx.send(if stderr {
                                Output::Stderr(text)
                            } else {
                                Output::Stdout(text)
                            });
                        }
                        break;
                    }
                    let end = buf.iter().position(|&b| b == b'\n');
                    let used = end.map_or(buf.len(), |i| i + 1);
                    line.extend_from_slice(&buf[..used.min(8192 - line.len())]);
                    reader.consume(used);
                    if end.is_some() {
                        let text = String::from_utf8_lossy(&line).into_owned();
                        if tx
                            .send(if stderr {
                                Output::Stderr(text)
                            } else {
                                Output::Stdout(text)
                            })
                            .is_err()
                        {
                            break;
                        }
                        line.clear();
                    }
                }
            });
        }
        Ok((Self { child }, rx))
    }

    /// 非阻塞地观察主进程退出。
    pub(super) fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }

    /// 终止整个进程树；等待由回收逻辑负责。
    pub(super) fn stop(&mut self) {
        // 由包装库只终止当前任务的作业对象或进程组。
        let _ = self.child.kill();
    }
}

impl Drop for ManagedProcess {
    fn drop(&mut self) {
        // 兜底回收意外退出的启动器及残留子进程。
        self.stop();
        let _ = self.child.wait();
    }
}

/// 每次等待输出的上限，兼顾停止响应与 CPU 占用。
pub(super) const POLL_INTERVAL: Duration = Duration::from_millis(150);
