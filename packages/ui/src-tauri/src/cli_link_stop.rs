//! R-STOP: stops a headless gateway before the links move, through the [`LinkSystem`] seam.
//! A `#[path]` child of `cli_link_exec`, re-exported there.

use std::path::PathBuf;
use std::time::Duration;

use super::{LinkSystem, Sig, StopError};
use crate::cli_link::gateway_pids;

/// R-STOP's poll interval and the number of polls after each step.
const POLL_INTERVAL: Duration = Duration::from_secs(1);
const POLLS_AFTER_STOP: u32 = 10;
const POLLS_AFTER_TERM: u32 = 10;
const POLLS_AFTER_KILL: u32 = 5;

/// A pid and the headless exe its `comm` matched.
type Running = Vec<(u32, PathBuf)>;

/// The step-1 pids that a fresh `ps` still shows running one of `exes` (so a recycled pid now
/// running something else is never a survivor).
fn survivors(
    sys: &dyn LinkSystem,
    snapshot: &[(u32, PathBuf)],
    exes: &[PathBuf],
) -> Result<Running, String> {
    let ps = sys
        .processes()
        .map_err(|e| format!("cannot list processes: {e}"))?;
    let fresh = gateway_pids(&ps, exes);
    Ok(snapshot
        .iter()
        .filter(|(pid, _)| fresh.iter().any(|(p, _)| p == pid))
        .cloned()
        .collect())
}

/// Up to `polls` checks, one interval apart; stops at the first that finds none. A failed `ps`
/// in the middle is followed by the next poll; only the last reading is returned.
fn poll(
    sys: &dyn LinkSystem,
    snapshot: &[(u32, PathBuf)],
    exes: &[PathBuf],
    polls: u32,
) -> Result<Running, String> {
    let mut last = Err("not polled".to_string());
    for _ in 0..polls {
        sys.sleep(POLL_INTERVAL);
        last = survivors(sys, snapshot, exes);
        if last.as_ref().is_ok_and(Vec::is_empty) {
            break;
        }
    }
    last
}

/// Signals each target and logs each signal sent (R-LOG); an error is logged and never ends the
/// step (the final check decides).
fn signal_all(sys: &dyn LinkSystem, targets: &[(u32, PathBuf)], sig: Sig) {
    for (pid, exe) in targets {
        match sys.signal(*pid, sig) {
            Ok(()) => sys.log(&format!(
                "cli-link: sent {sig:?} to pid {pid} ({})",
                exe.display()
            )),
            Err(e) => sys.log(&format!(
                "cli-link: signal {sig:?} to pid {pid} failed: {e}"
            )),
        }
    }
}

/// R-STOP: stops every headless gateway running from one of `exes`. `Err` when one is still
/// running after `nimbus stop`, TERM and KILL, or when `ps` cannot say. `Err` too, before any
/// signal, when the gateway refuses because an approved infrastructure change runs: a signal
/// would cut that change off, and the next launch tries again.
///
/// A window whose last `ps` failed is read once more before its signal; if that fails too, the
/// step fails rather than skip the signal, so no pid ever gets SIGKILL without a SIGTERM first.
pub fn stop_headless(sys: &dyn LinkSystem, exes: &[PathBuf]) -> Result<(), String> {
    let ps = sys
        .processes()
        .map_err(|e| format!("cannot list processes: {e}"))?;
    let found = gateway_pids(&ps, exes);
    if found.is_empty() {
        return Ok(());
    }
    // `nimbus stop` signals gateway.json's pid, which may be a gateway outside `exes` (a
    // `nimbus start` that replaced an unreachable one); then only the filtered signals run.
    match sys.recorded_gateway_pid() {
        Some(pid) if found.iter().any(|(p, _)| *p == pid) => match sys.bundled_stop() {
            Ok(()) => {}
            Err(StopError::Refused) => {
                return Err(format!(
                        "the headless gateway (pid {pid}) is running an approved infrastructure change, so it was not stopped"
                    ));
            }
            Err(StopError::Failed(e)) => {
                sys.log(&format!("cli-link: nimbus stop failed: {e}"));
            }
        },
        Some(pid) => sys.log(&format!(
            "cli-link: nimbus stop skipped: gateway.json names pid {pid}, not a headless gateway"
        )),
        None => sys.log("cli-link: nimbus stop skipped: no gateway.json pid"),
    }
    let mut left = poll(sys, &found, exes, POLLS_AFTER_STOP);
    let mut termed: Vec<u32> = Vec::new();
    for (sig, polls) in [(Sig::Term, POLLS_AFTER_TERM), (Sig::Kill, POLLS_AFTER_KILL)] {
        let current = match left {
            Ok(v) => v,
            Err(_) => survivors(sys, &found, exes)?,
        };
        if current.is_empty() {
            left = Ok(current);
            break;
        }
        let targets: Running = match sig {
            Sig::Term => current,
            Sig::Kill => current
                .into_iter()
                .filter(|(pid, _)| termed.contains(pid))
                .collect(),
        };
        if sig == Sig::Term {
            termed = targets.iter().map(|(pid, _)| *pid).collect();
        }
        signal_all(sys, &targets, sig);
        left = poll(sys, &found, exes, polls);
    }
    let left = left?;
    if !left.is_empty() {
        let pids: Vec<u32> = left.iter().map(|(pid, _)| *pid).collect();
        return Err(format!(
            "the headless gateway is still running (pid {pids:?}) after SIGKILL"
        ));
    }
    // A gateway started while the snapshot's pids were stopping (a concurrent `nimbus start`)
    // is not in the snapshot; the links must not move under it. Fail, and the next launch
    // stops it from the start (TERM before KILL).
    let ps = sys
        .processes()
        .map_err(|e| format!("cannot list processes: {e}"))?;
    let started: Vec<u32> = gateway_pids(&ps, exes).iter().map(|(p, _)| *p).collect();
    if !started.is_empty() {
        return Err(format!(
            "a headless gateway started while the others stopped (pid {started:?})"
        ));
    }
    for exe in exes {
        let n = found.iter().filter(|(_, e)| e == exe).count();
        if n > 0 {
            sys.log(&format!(
                "cli-link: Stopped {n} running Nimbus process(es) from {}.",
                exe.display()
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "cli_link_stop_tests.rs"]
mod tests;
