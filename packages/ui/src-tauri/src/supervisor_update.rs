//! Phase 9 slice 4a: the supervisor's side of a self-update. A child of `supervisor_run`, so it
//! shares the quit state (`LIFE`) and the runner's CLI lock instead of running `nimbus stop`
//! around them.

use std::sync::atomic::Ordering;
use std::time::Duration;

use tauri::{AppHandle, Manager};

use super::{booted, first_quit_in, SupervisorHandle, LIFE};
use crate::supervisor::Event;

/// The runner's stop is bounded by `STOP_TIMEOUT`; a stop waiting for an in-flight start's CLI
/// lock waits for that start too (`START_TIMEOUT` is 90 s).
const UPDATE_STOP_DEADLINE: Duration = Duration::from_secs(120);

/// Stops this app's gateway before the updater installs, through the supervisor policy
/// (`Event::UpdateStop`), so the stop holds the CLI lock (no start runs during or after it), the
/// policy is `Stopping` (a disconnect starts nothing), and the quit flag is set (no later start,
/// and the exit after the install runs no second stop). Returns once the stop finished.
///
/// - Before `boot` nothing of this app's runs (R-PREBOOT): nothing is stopped.
/// - A newer gateway is not this app's to stop (the policy answers `Stopped` at once).
/// - Refused once Quit (or another update) has started: the caller must neither install nor
///   restart (a restart would undo the owner's Quit).
/// - `Failed` means the gateway may still run: the caller must not install.
pub async fn stop_for_update(app: &AppHandle) -> Result<(), UpdateStopError> {
    if !first_quit_in(&LIFE) {
        return Err(UpdateStopError::Quitting);
    }
    stop_after_quit_flag(app)
        .await
        .map_err(UpdateStopError::Failed)
}

#[derive(Debug, PartialEq, Eq)]
pub enum UpdateStopError {
    Quitting,
    Failed(String),
}

async fn stop_after_quit_flag(app: &AppHandle) -> Result<(), String> {
    // `quitting` is set, so `booted` can no longer change (M4).
    if !booted() {
        return Ok(());
    }
    let h = app
        .try_state::<SupervisorHandle>()
        .ok_or_else(|| "the supervisor is not running".to_string())?;
    let signal = h.update.clone();
    // A newer gateway gets no stop, so nothing else sets this before `Stopped`.
    signal.ok.store(true, Ordering::SeqCst);
    let done = signal.done.notified();
    h.send(Event::UpdateStop)?;
    match tokio::time::timeout(UPDATE_STOP_DEADLINE, done).await {
        Ok(()) if signal.ok.load(Ordering::SeqCst) => Ok(()),
        Ok(()) => Err("nimbus stop failed, so the gateway may still be running".into()),
        Err(_) => Err(format!(
            "the gateway did not stop within {} s",
            UPDATE_STOP_DEADLINE.as_secs()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor_run::STOP_TIMEOUT;

    #[test]
    fn the_deadline_covers_a_start_holding_the_lock_and_the_stop() {
        assert!(UPDATE_STOP_DEADLINE > Duration::from_secs(90) + STOP_TIMEOUT);
    }
}
