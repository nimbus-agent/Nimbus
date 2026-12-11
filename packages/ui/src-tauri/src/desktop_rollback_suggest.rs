//! Phase 9 slice 4c-3: the rollback offered without being asked for. When an update's gateway
//! fails to start twice (`GatewayHealth::Failing`), the app opens Settings → Updates once per run,
//! where the rollback of slice 4c-2b waits for the owner's confirmation. Nothing rolls back on its
//! own.
//!
//! "Newly installed" ends when the version's gateway first stays up for `STABLE_AFTER`: the app
//! then records `verified` in `update-state.json`, and later failures are no longer offered.
//!
//! Called from `supervisor_run::publish` with every new snapshot. The checks that decide whether
//! there is anything to do read only the snapshot and two flags; the rest runs off the policy loop.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Emitter, Manager};

use crate::desktop_rollback::state_verified;
use crate::desktop_update::UpdateChannel;
use crate::desktop_update_run::{channel, now, update_state, DesktopUpdate};
use crate::supervisor::StateSnapshot;
use crate::supervisor_run::{booted, gateway_health, quit_started, GatewayHealth};

/// Tells an open Updates panel to reload: a rollback is suggested.
pub const SUGGESTED_EVENT: &str = "desktop-rollback://suggested";
const UPDATES_ROUTE: &str = "/settings/updates";

const VERIFY_ATTEMPTS: u32 = 3;
const VERIFY_RETRY: std::time::Duration = std::time::Duration::from_secs(5);

/// Once per app run: a second failing streak does not open the window again.
static SUGGESTED: AtomicBool = AtomicBool::new(false);
/// Once per app run: the version is verified (or found verified) once.
static VERIFIED: AtomicBool = AtomicBool::new(false);

/// What a snapshot asks of this module, decided from the snapshot alone.
#[derive(Debug, PartialEq, Eq)]
pub enum Step {
    Nothing,
    /// This app's gateway stayed up: record the version as verified.
    Verify,
    /// The update's gateway failed twice: offer the rollback.
    Suggest,
}

pub fn step(s: &StateSnapshot, health: GatewayHealth) -> Step {
    // `Own` is booted, no quit begun, `Running`, this app's version.
    if health == GatewayHealth::Own && s.stable {
        return Step::Verify;
    }
    if health == GatewayHealth::Failing {
        return Step::Suggest;
    }
    Step::Nothing
}

pub fn on_state(app: &AppHandle, snap: &StateSnapshot) {
    let health = GatewayHealth::of(snap, booted(), quit_started());
    match step(snap, health) {
        Step::Nothing => {}
        Step::Verify => {
            if VERIFIED.swap(true, Ordering::SeqCst) {
                return;
            }
            let app = app.clone();
            // File work never runs on the policy loop.
            tauri::async_runtime::spawn_blocking(move || {
                if !record_verified(&app) {
                    // Every write failed: the next stable attempt tries again.
                    VERIFIED.store(false, Ordering::SeqCst);
                }
            });
        }
        Step::Suggest => {
            if SUGGESTED.swap(true, Ordering::SeqCst) {
                return;
            }
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if !suggest(&app) {
                    SUGGESTED.store(false, Ordering::SeqCst);
                }
            });
        }
    }
}

/// Writes `verified` under the state lock (`update_state`), so it never lands between another
/// of the app's reads and writes of the file. `state_verified` declines while a rollback is under
/// way, and an install's record names another version, so neither is overwritten. Retried a few
/// times on a failed write: `Stable` comes once per attempt. True when done or nothing to record.
fn record_verified(app: &AppHandle) -> bool {
    let running = app.package_info().version.to_string();
    for attempt in 1..=VERIFY_ATTEMPTS {
        match update_state(app, |s| state_verified(s, &running, now())) {
            Ok(_) => return true,
            Err(e) => {
                log::warn!("rollback: could not record {running} as verified ({attempt}): {e}");
                std::thread::sleep(VERIFY_RETRY);
            }
        }
    }
    false
}

/// Opens Settings → Updates when a rollback is on offer. False when nothing was shown and a later
/// snapshot may try again (busy, a quit began, or the gateway is no longer failing: a retry that
/// connected may fail again).
fn suggest(app: &AppHandle) -> bool {
    if quit_started() || gateway_health(app) != GatewayHealth::Failing {
        return false;
    }
    let ch = channel(app);
    if ch != UpdateChannel::Managed {
        return true;
    }
    let busy = app.try_state::<DesktopUpdate>().is_some_and(|u| u.busy());
    if busy {
        return false;
    }
    let view = crate::desktop_rollback_run::rollback_view(app, &ch, false);
    let Some(previous) = view.suggested_version() else {
        // The view read the health again: if it moved on, a later failure may still offer one.
        // Otherwise there is no rollback to offer (no record, verified, a refusal).
        return gateway_health(app) == GatewayHealth::Failing;
    };
    crate::tray::focus_main(app);
    let _ = app.emit("tray://navigate", UPDATES_ROUTE);
    let _ = app.emit(SUGGESTED_EVENT, previous);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::Phase;

    fn snap(
        phase: Phase,
        gateway: Option<&str>,
        failed_starts: u32,
        stable: bool,
    ) -> StateSnapshot {
        StateSnapshot {
            phase,
            log_path: None,
            gateway_version: gateway.map(str::to_string),
            app_version: "12.6.0".into(),
            detail: None,
            failed_starts,
            stable,
        }
    }

    #[test]
    fn a_stable_own_gateway_is_verified() {
        let s = snap(Phase::Running, Some("12.6.0"), 0, true);
        assert_eq!(step(&s, GatewayHealth::Own), Step::Verify);
        // Not booted, or a quit begun: the health is Other.
        assert_eq!(step(&s, GatewayHealth::Other), Step::Nothing);
        let not_yet = snap(Phase::Running, Some("12.6.0"), 0, false);
        assert_eq!(step(&not_yet, GatewayHealth::Own), Step::Nothing);
        let newer = snap(Phase::NewerGateway, Some("13.0.0"), 0, true);
        assert_eq!(step(&newer, GatewayHealth::Other), Step::Nothing);
    }

    #[test]
    fn a_failing_gateway_is_suggested() {
        let s = snap(Phase::Failed, None, 3, false);
        assert_eq!(step(&s, GatewayHealth::Failing), Step::Suggest);
        assert_eq!(step(&s, GatewayHealth::Other), Step::Nothing);
    }
}
