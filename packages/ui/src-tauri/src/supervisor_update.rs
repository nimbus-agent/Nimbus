//! Phase 9 slice 4a: the supervisor's side of a self-update. A child of `supervisor_run`, so it
//! shares the quit state (`LIFE`) and the runner's CLI lock instead of running `nimbus stop`
//! around them.

use std::sync::atomic::Ordering;
use std::time::Duration;

use tauri::{AppHandle, Manager};

use super::{booted, first_quit_in, SupervisorHandle, LIFE};
use crate::supervisor::{Event, Phase, StateSnapshot};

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
    stop_after_quit_flag(app, Event::UpdateStop)
        .await
        .map_err(UpdateStopError::Failed)
}

/// Phase 9 slice 4c-2b: the stop before a rollback moves the index. As [`stop_for_update`], but
/// "nothing of this app's ran" is a failure, not a success: before `boot`, and when the policy
/// found a newer gateway or one still being identified (`Event::RollbackStop` answers
/// `Stopped { ran_stop: false }` for `NewerGateway` and `Checking`), the gateway may still hold
/// the index.
/// The quit flag is set either way, so the caller restarts or exits as after an update.
pub async fn stop_for_rollback(app: &AppHandle) -> Result<(), UpdateStopError> {
    if !first_quit_in(&LIFE) {
        return Err(UpdateStopError::Quitting);
    }
    if !booted() {
        return Err(UpdateStopError::Failed(
            "the app has not started its gateway".into(),
        ));
    }
    stop_after_quit_flag(app, Event::RollbackStop)
        .await
        .map_err(UpdateStopError::Failed)?;
    let ran = app
        .try_state::<SupervisorHandle>()
        .is_some_and(|h| h.update.ran_stop.load(Ordering::SeqCst));
    if ran {
        Ok(())
    } else {
        Err(UpdateStopError::Failed(
            "a gateway this app did not identify as its own is running, so it was not stopped"
                .into(),
        ))
    }
}

/// Two counted failures (a failed start, a connect timeout or a crash) since Boot, the last
/// `Stable` or Start Gateway: the update's gateway "failed its readiness check twice" (slice 4c-3).
pub const SUGGEST_AFTER_FAILURES: u32 = 2;
const _: () = assert!(SUGGEST_AFTER_FAILURES <= crate::supervisor::MAX_FAILED_STARTS);

/// What the supervisor knows of this app's gateway, for the rollback (slices 4c-2b and 4c-3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GatewayHealth {
    /// Booted, no quit begun, `Running`, and the gateway reported this app's version (a gateway
    /// whose version could not be read is not enough).
    Own,
    /// Booted, no quit begun, still trying or given up (`Starting`, `Failed`), with at least
    /// `SUGGEST_AFTER_FAILURES` failures. Never a newer gateway, never a stop in progress, and
    /// never `Checking`: a gateway that just connected may be a newer one whose version is not
    /// known yet, and a rollback's stop would stop it.
    Failing,
    Other,
}

impl GatewayHealth {
    pub fn of(s: &StateSnapshot, booted: bool, quitting: bool) -> Self {
        if !booted || quitting {
            return GatewayHealth::Other;
        }
        match s.phase {
            Phase::Running if s.gateway_version.as_deref() == Some(s.app_version.as_str()) => {
                GatewayHealth::Own
            }
            Phase::Starting | Phase::Failed if s.failed_starts >= SUGGEST_AFTER_FAILURES => {
                GatewayHealth::Failing
            }
            _ => GatewayHealth::Other,
        }
    }
}

pub fn gateway_health(app: &AppHandle) -> GatewayHealth {
    let Some(h) = app.try_state::<SupervisorHandle>() else {
        return GatewayHealth::Other;
    };
    let Ok(s) = h.latest.lock() else {
        return GatewayHealth::Other;
    };
    let life = super::lock_life(&LIFE);
    GatewayHealth::of(&s, life.booted, life.quitting)
}

/// Phase 9 slice 5b: restarts the app's own gateway so it reads a switched profile. False when
/// the gateway is not this app's (`GatewayHealth::Own`) or the supervisor is gone; the policy
/// checks ownership again when the event arrives (`Event::Restart`).
pub fn restart_own_gateway(app: &AppHandle) -> bool {
    if gateway_health(app) != GatewayHealth::Own {
        return false;
    }
    app.try_state::<SupervisorHandle>()
        .is_some_and(|h| h.send(Event::Restart).is_ok())
}

#[derive(Debug, PartialEq, Eq)]
pub enum UpdateStopError {
    Quitting,
    Failed(String),
}

async fn stop_after_quit_flag(app: &AppHandle, stop: Event) -> Result<(), String> {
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
    h.send(stop)?;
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

    fn snap(phase: Phase, gateway: Option<&str>, failed_starts: u32) -> StateSnapshot {
        StateSnapshot {
            phase,
            log_path: None,
            gateway_version: gateway.map(str::to_string),
            app_version: "12.6.0".into(),
            detail: None,
            failed_starts,
            stable: false,
        }
    }

    #[test]
    fn own_is_this_apps_version_running() {
        let own = snap(Phase::Running, Some("12.6.0"), 0);
        assert_eq!(GatewayHealth::of(&own, true, false), GatewayHealth::Own);
        assert_eq!(GatewayHealth::of(&own, false, false), GatewayHealth::Other);
        assert_eq!(GatewayHealth::of(&own, true, true), GatewayHealth::Other);
        let unread = snap(Phase::Running, None, 0);
        assert_eq!(
            GatewayHealth::of(&unread, true, false),
            GatewayHealth::Other
        );
        let older = snap(Phase::Running, Some("12.5.0"), 0);
        assert_eq!(GatewayHealth::of(&older, true, false), GatewayHealth::Other);
    }

    #[test]
    fn failing_needs_two_failures_and_a_phase_that_is_this_apps() {
        for phase in [Phase::Starting, Phase::Failed] {
            let s = snap(phase, None, SUGGEST_AFTER_FAILURES);
            assert_eq!(GatewayHealth::of(&s, true, false), GatewayHealth::Failing);
            assert_eq!(GatewayHealth::of(&s, true, true), GatewayHealth::Other);
            assert_eq!(GatewayHealth::of(&s, false, false), GatewayHealth::Other);
            let once = snap(phase, None, SUGGEST_AFTER_FAILURES - 1);
            assert_eq!(GatewayHealth::of(&once, true, false), GatewayHealth::Other);
        }
        for phase in [Phase::Checking, Phase::NewerGateway, Phase::Stopping] {
            let s = snap(phase, Some("13.0.0"), MAX);
            assert_eq!(GatewayHealth::of(&s, true, false), GatewayHealth::Other);
        }
    }

    const MAX: u32 = crate::supervisor::MAX_FAILED_STARTS;

    #[test]
    fn the_deadline_covers_a_start_holding_the_lock_and_the_stop() {
        assert!(UPDATE_STOP_DEADLINE > Duration::from_secs(90) + STOP_TIMEOUT);
    }
}
