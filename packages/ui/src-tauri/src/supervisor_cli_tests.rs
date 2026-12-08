use super::*;
use std::process::Stdio;
use std::time::Instant;

/// A shell command with piped output, as `sidecar::cli_command` configures the real CLI.
fn shell(script: &str) -> Command {
    #[cfg(unix)]
    let mut cmd = Command::new("sh");
    #[cfg(unix)]
    cmd.args(["-c", script]);
    #[cfg(windows)]
    let mut cmd = Command::new("cmd");
    #[cfg(windows)]
    cmd.args(["/C", script]);
    cmd.kill_on_drop(true)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

/// The CLI exits at once but leaves a grandchild holding its stdout open, as a gateway that
/// inherits the CLI's pipe handles would. The run must end when the CLI does, plus the grace,
/// and keep the `Log:` line.
#[cfg(unix)]
#[tokio::test]
async fn an_inheriting_grandchild_does_not_hold_the_run_open() {
    let started = Instant::now();
    let run = run_child(
        shell("sleep 20 & echo \"Log: /tmp/x.log\""),
        Duration::from_secs(90),
    )
    .await;
    assert!(started.elapsed() < Duration::from_secs(5), "{run:?}");
    assert!(run.ok, "{run:?}");
    assert!(run.output.contains("Log: /tmp/x.log"), "{run:?}");
}

/// The Windows twin: `start /B` runs `ping` with the CLI's inherited handles; its output in our
/// pipe proves it holds them.
#[cfg(windows)]
#[tokio::test]
async fn an_inheriting_grandchild_does_not_hold_the_run_open() {
    let started = Instant::now();
    let run = run_child(
        shell("start /B ping -n 7 127.0.0.1 & echo Log: C:\\x.log"),
        Duration::from_secs(90),
    )
    .await;
    assert!(started.elapsed() < Duration::from_secs(5), "{run:?}");
    assert!(run.ok, "{run:?}");
    assert!(run.output.contains("Log: C:\\x.log"), "{run:?}");
    assert!(run.output.contains("127.0.0.1"), "{run:?}");
}

#[tokio::test]
async fn a_failing_cli_reports_its_last_line() {
    #[cfg(unix)]
    let script = "echo 'Log: /l/g.log'; echo 'gateway did not start' >&2; exit 3";
    #[cfg(windows)]
    let script = "echo Log: C:\\l\\g.log& echo gateway did not start 1>&2& exit /b 3";
    let run = run_child(shell(script), Duration::from_secs(30)).await;
    assert!(!run.ok, "{run:?}");
    assert!(run.output.contains("g.log"), "{run:?}");
    assert_eq!(run.detail.as_deref(), Some("gateway did not start"));
}

#[tokio::test]
async fn a_cli_past_its_limit_is_killed() {
    #[cfg(unix)]
    let script = "echo started; exec sleep 30";
    #[cfg(windows)]
    let script = "echo started& ping -n 4 127.0.0.1 >NUL";
    let started = Instant::now();
    let run = run_child(shell(script), Duration::from_secs(1)).await;
    assert!(started.elapsed() < Duration::from_secs(10), "{run:?}");
    assert!(!run.ok, "{run:?}");
    assert_eq!(
        run.detail.as_deref(),
        Some("the CLI did not finish within 1 s")
    );
    assert!(run.output.contains("started"), "{run:?}");
}

#[tokio::test]
async fn a_missing_program_fails_without_panicking() {
    let mut cmd = Command::new("nimbus-supervisor-test-no-such-program");
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let run = run_child(cmd, Duration::from_secs(5)).await;
    assert!(!run.ok);
    assert!(run
        .detail
        .as_deref()
        .is_some_and(|d| d.starts_with("cannot run the CLI")));
}

#[test]
fn failure_detail_prefers_the_last_output_line() {
    assert_eq!(
        failure_detail("a\nGateway failed\n\n", "exit 1"),
        "Gateway failed"
    );
    assert_eq!(
        failure_detail("\n \n", "exit code: 1"),
        "the CLI exited with exit code: 1"
    );
}

#[test]
fn failure_detail_is_the_refusal_line() {
    let refusal = "ERR_INDEX_SCHEMA_NEWER: the Nimbus index uses schema V9999, but this Nimbus supports up to V115. It was written by a newer Nimbus; install that version or newer. The index was not changed.";
    let output = format!("Gateway pid 1 exited before binding x.\nLog: /l\n{refusal}\n");
    assert_eq!(failure_detail(&output, "exit 1"), refusal);
}

/// A blocking shell command with no output, as `sidecar::cli_std_command` configures the CLI.
fn std_shell(script: &str) -> std::process::Command {
    #[cfg(unix)]
    let mut cmd = std::process::Command::new("sh");
    #[cfg(unix)]
    cmd.args(["-c", script]);
    #[cfg(windows)]
    let mut cmd = std::process::Command::new("cmd");
    #[cfg(windows)]
    cmd.args(["/C", script]);
    cmd.stdout(Stdio::null()).stderr(Stdio::null());
    cmd
}

#[test]
fn a_blocking_run_reports_the_exit_status() {
    assert_eq!(
        run_bounded_blocking(std_shell("exit 0"), Duration::from_secs(30)),
        Ok(true)
    );
    assert_eq!(
        run_bounded_blocking(std_shell("exit 3"), Duration::from_secs(30)),
        Ok(false)
    );
}

#[test]
fn a_blocking_run_past_its_limit_is_killed() {
    #[cfg(unix)]
    let script = "exec sleep 30";
    #[cfg(windows)]
    let script = "ping -n 30 127.0.0.1";
    let started = Instant::now();
    let run = run_bounded_blocking(std_shell(script), Duration::from_secs(1));
    assert!(started.elapsed() < Duration::from_secs(10), "{run:?}");
    assert_eq!(run, Err("the CLI did not finish within 1 s".to_string()));
}

#[test]
fn a_blocking_run_of_a_missing_program_fails() {
    let cmd = std::process::Command::new("nimbus-supervisor-test-no-such-program");
    let run = run_bounded_blocking(cmd, Duration::from_secs(5));
    assert!(run.is_err_and(|d| d.starts_with("cannot run the CLI")));
}

#[test]
fn output_runner_captures_stdout() {
    let run = run_bounded_output_blocking(std_shell("echo 12.3.0"), Duration::from_secs(30));
    let (ok, out) = run.expect("ran");
    assert!(ok);
    assert_eq!(out.trim(), "12.3.0");
    let run = run_bounded_output_blocking(std_shell("exit 4"), Duration::from_secs(30));
    assert_eq!(run, Ok((false, String::new())));
}

/// Spawned DIRECTLY, not through a shell: a killed shell would leave its child holding the
/// stdout pipe, and the reader would wait for that child instead.
#[test]
fn output_runner_times_out() {
    #[cfg(unix)]
    let mut cmd = std::process::Command::new("sleep");
    #[cfg(unix)]
    cmd.arg("30");
    #[cfg(windows)]
    let mut cmd = std::process::Command::new("ping");
    #[cfg(windows)]
    cmd.args(["-n", "31", "127.0.0.1"]);
    let started = Instant::now();
    #[cfg(unix)]
    let name = "sleep";
    #[cfg(windows)]
    let name = "ping";
    let run = run_bounded_output_blocking(cmd, Duration::from_secs(1));
    assert!(started.elapsed() < Duration::from_secs(10), "{run:?}");
    assert_eq!(run, Err(format!("{name} did not finish within 1 s")));
}

/// I1: the direct child exits at once, but a grandchild keeps the stdout pipe open past the
/// grace. The output is incomplete, so the run is an `Err`, never `Ok((true, ""))`.
#[cfg(unix)]
#[test]
fn output_runner_fails_when_the_output_stays_open() {
    let started = Instant::now();
    let run =
        run_bounded_output_blocking(std_shell("sleep 4 & echo partial"), Duration::from_secs(30));
    assert!(started.elapsed() < Duration::from_secs(4), "{run:?}");
    assert_eq!(
        run,
        Err("sh exited but its output stayed open past 2 s".to_string())
    );
}

#[test]
fn output_runner_of_a_missing_program_fails() {
    let cmd = std::process::Command::new("nimbus-supervisor-test-no-such-program");
    let run = run_bounded_output_blocking(cmd, Duration::from_secs(5));
    assert!(run.is_err_and(|d| d.starts_with("cannot run nimbus-supervisor-test-no-such-program")));
}
