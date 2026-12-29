//! Runs one CLI command for the supervisor, with no Tauri types so it can be tested on its own.
//!
//! The wait for the CLI's exit runs alongside the reads of its output, not after them. The
//! gateway that `nimbus start` spawns can inherit the CLI's pipe handles (Windows handle
//! inheritance, or a POSIX child that keeps the fds), and then the pipes reach EOF only when the
//! gateway exits. So once the CLI has exited, the reads get a short grace and whatever they read
//! by then is the output. On Windows an aborted read on an inherited pipe cannot be cancelled:
//! it holds one blocking-pool thread until that gateway exits.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::task::JoinHandle;

/// How long the output reads may continue after the CLI exited.
const READ_GRACE: Duration = Duration::from_secs(2);

/// The exit code of a `nimbus stop` the gateway refused, because an approved infrastructure change
/// runs (`STOP_REFUSED_EXIT_CODE` in the CLI's `stop.ts`). The gateway goes on working.
pub const STOP_REFUSED_CODE: i32 = 3;
/// How the line of the CLI's refusal that names the change begins.
const REFUSED_CHANGE: &str = "An approved change is running: ";

/// The outcome of one CLI run: whether it exited successfully, its exit code (none when it was
/// killed or did not run), its combined output, and why it failed.
#[derive(Debug)]
pub struct CliRun {
    pub ok: bool,
    pub code: Option<i32>,
    pub output: String,
    pub detail: Option<String>,
}

impl CliRun {
    pub fn failed(detail: String) -> Self {
        Self {
            ok: false,
            code: None,
            output: String::new(),
            detail: Some(detail),
        }
    }

    /// For a `nimbus stop`: why the gateway may still run, in words for the owner; `None` when it
    /// stopped.
    pub fn stop_failure(&self) -> Option<String> {
        if self.ok {
            return None;
        }
        if self.code != Some(STOP_REFUSED_CODE) {
            return Some("nimbus stop failed, so the gateway may still be running".into());
        }
        let change = self
            .output
            .lines()
            .find_map(|l| l.trim().strip_prefix(REFUSED_CHANGE))
            .map_or("an infrastructure change", |c| c.trim_end_matches('.'));
        Some(format!(
            "an approved change is still running ({change}); try again when it is done"
        ))
    }
}

/// Copies a pipe into `buf` chunk by chunk, so a read cut off by the grace keeps what it read.
fn collect<R>(pipe: Option<R>, buf: Arc<Mutex<Vec<u8>>>) -> JoinHandle<()>
where
    R: AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let Some(mut pipe) = pipe else {
            return;
        };
        let mut chunk = [0u8; 4096];
        while let Ok(n) = pipe.read(&mut chunk).await {
            if n == 0 {
                break;
            }
            if let Ok(mut b) = buf.lock() {
                b.extend_from_slice(&chunk[..n]);
            }
        }
    })
}

fn take_text(buf: &Mutex<Vec<u8>>) -> String {
    buf.lock()
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default()
}

/// Spawns `cmd` (stdout and stderr piped, `kill_on_drop(true)`) and waits up to `limit` for it
/// to exit. A run past `limit` is killed and waited for. Killing the CLI never kills the gateway
/// it spawned: that is detached on Windows, `unref`'d and writing to its own log on POSIX, and
/// `start_kill` signals only the CLI's pid.
pub async fn run_child(mut cmd: Command, limit: Duration) -> CliRun {
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return CliRun::failed(format!("cannot run the CLI: {e}")),
    };
    let (out_buf, err_buf) = (Arc::default(), Arc::default());
    let mut out_task = collect(child.stdout.take(), Arc::clone(&out_buf));
    let mut err_task = collect(child.stderr.take(), Arc::clone(&err_buf));

    let waited = tokio::time::timeout(limit, child.wait()).await;
    let status = match waited {
        Ok(status) => status,
        Err(_) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            Err(std::io::Error::other(format!(
                "the CLI did not finish within {} s",
                limit.as_secs()
            )))
        }
    };
    let _ = tokio::time::timeout(READ_GRACE, async {
        let _ = (&mut out_task).await;
        let _ = (&mut err_task).await;
    })
    .await;
    out_task.abort();
    err_task.abort();

    let output = format!("{}\n{}", take_text(&out_buf), take_text(&err_buf));
    match status {
        Ok(status) => CliRun {
            ok: status.success(),
            code: status.code(),
            detail: (!status.success()).then(|| failure_detail(&output, &status.to_string())),
            output,
        },
        Err(e) => CliRun {
            ok: false,
            code: None,
            output,
            detail: Some(e.to_string()),
        },
    }
}

/// How often `run_bounded_blocking` checks whether its child has exited.
const BLOCKING_POLL: Duration = Duration::from_millis(50);

/// Spawns `cmd` and blocks the calling thread for at most `limit` while it runs; a child still
/// running then is killed and reaped. `Ok` is how it exited. For the callers that cannot await:
/// the app's termination (`lib.rs`, `RunEvent::Exit`) and the first-launch step.
pub fn run_bounded_blocking(
    mut cmd: std::process::Command,
    limit: Duration,
) -> Result<std::process::ExitStatus, String> {
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("cannot run the CLI: {e}"))?;
    let deadline = std::time::Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(BLOCKING_POLL),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "the CLI did not finish within {} s",
                    limit.as_secs()
                ));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("waiting for the CLI failed: {e}"));
            }
        }
    }
}

/// How long `run_bounded_output_blocking` waits for its reader once the child is gone.
const OUTPUT_GRACE: Duration = Duration::from_secs(2);

/// The program a command runs, by file name (`ps`, `pkgutil`, `nimbus`), for error text.
fn program_label(cmd: &std::process::Command) -> String {
    let program = std::path::Path::new(cmd.get_program());
    program
        .file_name()
        .unwrap_or(program.as_os_str())
        .to_string_lossy()
        .into_owned()
}

/// Waits up to [`OUTPUT_GRACE`] for the reader's bytes. Anything but a complete read is an
/// `Err`: lost output must never pass for an empty success.
fn take_output(
    rx: &std::sync::mpsc::Receiver<std::io::Result<Vec<u8>>>,
    label: &str,
) -> Result<String, String> {
    use std::sync::mpsc::RecvTimeoutError;
    match rx.recv_timeout(OUTPUT_GRACE) {
        Ok(Ok(bytes)) => Ok(String::from_utf8_lossy(&bytes).into_owned()),
        Ok(Err(e)) => Err(format!("reading the output of {label} failed: {e}")),
        Err(RecvTimeoutError::Timeout) => Err(format!(
            "{label} exited but its output stayed open past {} s",
            OUTPUT_GRACE.as_secs()
        )),
        Err(RecvTimeoutError::Disconnected) => Err(format!("the output of {label} was lost")),
    }
}

/// Like `run_bounded_blocking`, but returns the child's stdout as well (stdin and stderr are
/// null). Stdout is drained on its own thread, so a full pipe never blocks the child. A child
/// past `limit` is killed and reaped and gives `Err`. Once the child is gone the reader is
/// waited for at most [`OUTPUT_GRACE`]; a failed or unfinished read is an `Err`, never an empty
/// success. Every error names the program.
///
/// Bound: when a grandchild inherited the pipe and keeps it open, the call returns `Err` after
/// the grace and the detached reader thread stays behind, blocked on that pipe, until the
/// grandchild closes it. It holds one idle thread and a pipe handle, nothing else.
pub fn run_bounded_output_blocking(
    mut cmd: std::process::Command,
    limit: Duration,
) -> Result<(bool, String), String> {
    use std::io::Read;
    use std::process::Stdio;
    let label = program_label(&cmd);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("cannot run {label}: {e}"))?;
    let (tx, rx) = std::sync::mpsc::channel();
    // `stdout` is always piped here; without it `tx` drops and the read is "lost".
    if let Some(mut out) = child.stdout.take() {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = tx.send(out.read_to_end(&mut buf).map(|_| buf));
        });
    }
    let deadline = std::time::Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok((status.success(), take_output(&rx, &label)?)),
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(BLOCKING_POLL),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = take_output(&rx, &label);
                return Err(format!(
                    "{label} did not finish within {} s",
                    limit.as_secs()
                ));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = take_output(&rx, &label);
                return Err(format!("waiting for {label} failed: {e}"));
            }
        }
    }
}

/// The last non-empty output line, else the exit status.
pub fn failure_detail(output: &str, status: &str) -> String {
    output
        .lines()
        .map(str::trim)
        .rfind(|l| !l.is_empty())
        .map_or_else(|| format!("the CLI exited with {status}"), str::to_string)
}

#[cfg(test)]
#[path = "supervisor_cli_tests.rs"]
mod tests;
