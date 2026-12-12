//! The supervisor's pure helpers (the runner's after-lock checks, versions, `nimbus start` output), moved out of `supervisor.rs` to keep
//! it under the 500-line cap (Phase 9 slice 5b). Re-exported from there.

use std::cmp::Ordering;

/// The `failed` detail after the gateway disconnected `MAX_FAILED_STARTS` times without
/// staying up for `STABLE_AFTER`.
pub const CRASH_LOOP_DETAIL: &str = "The gateway stopped repeatedly.";
/// The `failed` detail when a newer gateway this app did not start disconnects. The app does
/// not start its own older gateway on its own.
pub const NEWER_GATEWAY_STOPPED_DETAIL: &str = "The newer Nimbus gateway stopped. This app is older; update the app, or click Start Gateway to run this app's gateway.";
/// The detail when the stop of a profile-switch restart failed (slice 5b).
pub const RESTART_STOP_FAILED_DETAIL: &str =
    "The gateway could not be stopped to apply the profile switch; restart it to apply.";

pub const CONNECT_TIMEOUT_DETAIL: &str = "nimbus start succeeded, but the gateway did not connect";

/// The runner's after-lock check: a start whose `gen` is no longer current must not spawn.
pub fn still_current(current: u64, gen: u64) -> bool {
    current == gen
}

/// The runner's after-lock check for a start: it must still be current, and no quit (Quit
/// Nimbus, or the stop that runs when the OS ends the app) may have begun.
pub fn should_run_start(current: u64, gen: u64, quitting: bool) -> bool {
    !quitting && still_current(current, gen)
}

fn major_minor_patch(v: &str) -> Option<(u64, u64, u64)> {
    let core = v.trim().split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// Compares `major.minor.patch` only (pre-release and build suffixes are ignored). `None` when
/// either side cannot be parsed.
pub fn compare_versions(gateway: &str, app: &str) -> Option<Ordering> {
    Some(major_minor_patch(gateway)?.cmp(&major_minor_patch(app)?))
}

/// The path from the last `Log:` line of `nimbus start`'s output. A failed start deletes
/// `gateway.json` but still prints this line.
pub fn log_path_from_output(out: &str) -> Option<String> {
    out.lines()
        .filter_map(|line| line.trim_start().strip_prefix("Log:"))
        .map(str::trim)
        .rfind(|p| !p.is_empty())
        .map(str::to_string)
}

/// The app log's line for a failed start or an unexpected exit: a warning while the supervisor
/// still retries, an error once it gives up (`MAX_FAILED_STARTS`). The 2026-12-12 Windows smoke
/// pass found the log empty through crashes and the supervisor giving up.
///
/// `CRASH_LOOP_DETAIL` is the owner-facing text for the supervisor that gave up; while it still
/// retries, an exit is logged as one exit (12.7.3 logged "stopped repeatedly" on failure 1).
pub fn failure_log_line(failures: u32, detail: Option<&str>) -> (log::Level, String) {
    let max = crate::supervisor::MAX_FAILED_STARTS;
    let why = match detail {
        Some(d) if d == CRASH_LOOP_DETAIL && failures < max => "it exited unexpectedly",
        Some(d) => d,
        None => "no detail",
    };
    if failures < max {
        (
            log::Level::Warn,
            format!("supervisor: gateway failure {failures} of {max} ({why}); restarting"),
        )
    } else {
        (
            log::Level::Error,
            format!(
                "supervisor: gateway failed {failures} times ({why}); giving up until Start Gateway"
            ),
        )
    }
}
