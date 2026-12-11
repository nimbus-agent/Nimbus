//! Phase 9 slice 5b (B1 finding S4-F8): the shell applies a profile switch itself.
//!
//! `profile.switch` only rewrites the on-disk marker; the profile takes effect when the gateway
//! next starts. The shell restarts its own gateway to apply it (owner ruling 2026-12-10), but never
//! over an approval the owner has not answered: a restart disconnects the shell, and the gateway
//! rejects the pending approvals of a connection that went away. With approvals waiting, the
//! restart waits for the answer that empties the inbox. A gateway the app does not run is never
//! restarted. Every window is told once, through the global broadcast, which of the three it is.
//!
//! Lock order: `ProfileSwitch` first, then `HitlInbox` (which never takes `ProfileSwitch`). The
//! inbox is checked and the wait recorded under the one `ProfileSwitch` lock, so the answer that
//! empties the inbox cannot slip between them and leave the restart waiting forever.

use std::sync::Mutex;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::gateway_bridge::HitlInbox;
use crate::supervisor::{StateSnapshot, RESTART_STOP_FAILED_DETAIL};
use crate::supervisor_run::{gateway_health, restart_own_gateway, GatewayHealth};

/// The renderer's event, and the gateway notification it answers.
pub const SWITCHED_EVENT: &str = "profile://switched";
pub const SWITCHED_METHOD: &str = "profile.switched";

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Restart {
    /// The app's own gateway is restarting with the profile.
    Now,
    /// It restarts once the owner has answered every pending approval.
    AfterApprovals,
    /// The app does not run this gateway (or could not restart it): the owner restarts it.
    Manual,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Switched {
    name: String,
    restart: Restart,
}

/// The profile a restart is waiting to apply (`.0`), and the profile of the last restart that was
/// started (`.1`), so a stop that fails can tell the windows (`on_supervisor_state`).
#[derive(Default)]
pub struct ProfileSwitch(Mutex<Option<String>>, Mutex<Option<String>>);

/// The profile name a `profile.switched` names, trimmed; `None` when it names none.
fn switched_name(params: Option<&Value>) -> Option<String> {
    let name = params?.get("name")?.as_str()?.trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// A switch, under the `ProfileSwitch` lock: what happens and what is left waiting. A newer switch
/// replaces a waiting one; a switch that is not deferred clears it.
fn apply_switch(
    wait: &mut Option<String>,
    name: &str,
    own: bool,
    inbox_empty: bool,
    restart: impl FnOnce() -> bool,
) -> Restart {
    if !own {
        *wait = None;
        return Restart::Manual;
    }
    if !inbox_empty {
        *wait = Some(name.to_string());
        return Restart::AfterApprovals;
    }
    *wait = None;
    if restart() {
        Restart::Now
    } else {
        Restart::Manual
    }
}

/// An answered approval, under the `ProfileSwitch` lock: the waiting profile and what happened to
/// it, once the inbox is empty. One-shot: the wait is taken.
fn apply_answer(
    wait: &mut Option<String>,
    inbox_empty: bool,
    restart: impl FnOnce() -> bool,
) -> Option<Switched> {
    if !inbox_empty {
        return None;
    }
    let name = wait.take()?;
    let restart = if restart() {
        Restart::Now
    } else {
        Restart::Manual
    };
    Some(Switched { name, restart })
}

fn restart_now(app: &AppHandle) -> bool {
    restart_own_gateway(app)
}

/// A restart's stop that failed (the supervisor's detail): the profile it was for, once.
fn failed_restart(detail: Option<&str>, restarting: &mut Option<String>) -> Option<Switched> {
    if detail != Some(RESTART_STOP_FAILED_DETAIL) {
        return None;
    }
    let name = restarting.take()?;
    Some(Switched {
        name,
        restart: Restart::Manual,
    })
}

/// Every supervisor state the runner publishes: a profile restart whose stop failed leaves the
/// gateway on the old profile, so the windows' "restarting" becomes the manual restart.
pub(crate) fn on_supervisor_state(app: &AppHandle, snap: &StateSnapshot) {
    let Some(state) = app.try_state::<ProfileSwitch>() else {
        return;
    };
    let told = {
        let Ok(mut restarting) = state.1.lock() else {
            return;
        };
        failed_restart(snap.detail.as_deref(), &mut restarting)
    };
    if let Some(s) = told {
        tell_windows(app, &s);
    }
}

/// Records the profile a `Now` restart is for.
fn note_restart(state: &ProfileSwitch, s: &Switched) {
    if s.restart == Restart::Now {
        if let Ok(mut r) = state.1.lock() {
            *r = Some(s.name.clone());
        }
    }
}

/// The bridge's `profile.switched` arm.
pub(crate) fn on_switched(app: &AppHandle, params: Option<&Value>) {
    let Some(name) = switched_name(params) else {
        return;
    };
    let (Some(state), Some(inbox)) = (
        app.try_state::<ProfileSwitch>(),
        app.try_state::<HitlInbox>(),
    ) else {
        return;
    };
    let restart = {
        let Ok(mut wait) = state.0.lock() else {
            return;
        };
        let own = gateway_health(app) == GatewayHealth::Own;
        apply_switch(&mut wait, &name, own, inbox.is_empty(), || restart_now(app))
    };
    let s = Switched { name, restart };
    note_restart(&state, &s);
    tell_windows(app, &s);
}

/// After `hitl_resolved` removed an answered approval.
pub(crate) fn on_inbox_changed(app: &AppHandle) {
    let (Some(state), Some(inbox)) = (
        app.try_state::<ProfileSwitch>(),
        app.try_state::<HitlInbox>(),
    ) else {
        return;
    };
    let switched = {
        let Ok(mut wait) = state.0.lock() else {
            return;
        };
        apply_answer(&mut wait, inbox.is_empty(), || restart_now(app))
    };
    if let Some(s) = switched {
        note_restart(&state, &s);
        tell_windows(app, &s);
    }
}

/// The bridge lost its connection. The gateway rejected that connection's pending approvals, so
/// the inbox is emptied and every window drops them. A waiting restart is given up: the owner is
/// told to restart (a gateway the supervisor starts again reads the new profile anyway).
pub(crate) fn on_disconnected(app: &AppHandle) {
    let (Some(state), Some(inbox)) = (
        app.try_state::<ProfileSwitch>(),
        app.try_state::<HitlInbox>(),
    ) else {
        return;
    };
    let (given_up, dropped) = {
        let Ok(mut wait) = state.0.lock() else {
            return;
        };
        (wait.take(), inbox.drain_ids())
    };
    for request_id in dropped {
        let _ = app.emit(
            "consent://resolved",
            json!({ "request_id": request_id, "approved": false }),
        );
    }
    if let Some(name) = given_up {
        tell_windows(
            app,
            &Switched {
                name,
                restart: Restart::Manual,
            },
        );
    }
}

fn tell_windows(app: &AppHandle, s: &Switched) {
    crate::bridge_notifications::broadcast_global(app, SWITCHED_METHOD, SWITCHED_EVENT, s);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_switch_names_a_non_blank_profile() {
        assert_eq!(
            switched_name(Some(&json!({ "name": " work " }))),
            Some("work".into())
        );
        assert_eq!(switched_name(Some(&json!({ "name": "  " }))), None);
        assert_eq!(switched_name(Some(&json!({ "name": 3 }))), None);
        assert_eq!(switched_name(Some(&json!({}))), None);
        assert_eq!(switched_name(None), None);
    }

    #[test]
    fn a_gateway_the_app_does_not_run_is_never_restarted() {
        let mut wait = Some("old".to_string());
        let r = apply_switch(&mut wait, "work", false, true, || panic!("restarted"));
        assert_eq!(r, Restart::Manual);
        assert_eq!(wait, None);
    }

    #[test]
    fn pending_approvals_defer_the_restart_and_a_newer_switch_replaces_the_wait() {
        let mut wait = None;
        let r = apply_switch(&mut wait, "a", true, false, || panic!("restarted"));
        assert_eq!(r, Restart::AfterApprovals);
        assert_eq!(wait.as_deref(), Some("a"));
        apply_switch(&mut wait, "b", true, false, || panic!("restarted"));
        assert_eq!(wait.as_deref(), Some("b"));
    }

    #[test]
    fn with_no_approval_pending_it_restarts_now_or_says_manual_when_refused() {
        let mut wait = Some("old".to_string());
        assert_eq!(
            apply_switch(&mut wait, "a", true, true, || true),
            Restart::Now
        );
        assert_eq!(wait, None);
        assert_eq!(
            apply_switch(&mut wait, "a", true, true, || false),
            Restart::Manual
        );
        assert_eq!(wait, None);
    }

    #[test]
    fn the_answer_that_empties_the_inbox_restarts_once() {
        let mut wait = Some("b".to_string());
        assert_eq!(apply_answer(&mut wait, false, || panic!("restarted")), None);
        assert_eq!(wait.as_deref(), Some("b"));
        let s = apply_answer(&mut wait, true, || true).expect("applied");
        assert_eq!(
            s,
            Switched {
                name: "b".into(),
                restart: Restart::Now
            }
        );
        assert_eq!(
            apply_answer(&mut wait, true, || panic!("restarted twice")),
            None
        );
    }

    #[test]
    fn a_refused_restart_after_the_answer_says_manual_and_waits_no_more() {
        let mut wait = Some("b".to_string());
        let s = apply_answer(&mut wait, true, || false).expect("told");
        assert_eq!(s.restart, Restart::Manual);
        assert_eq!(wait, None);
    }

    #[test]
    fn a_failed_restart_stop_tells_the_windows_once_and_only_for_that_detail() {
        let mut r = Some("work".to_string());
        assert_eq!(failed_restart(None, &mut r), None);
        assert_eq!(failed_restart(Some("other"), &mut r), None);
        assert_eq!(
            failed_restart(Some(RESTART_STOP_FAILED_DETAIL), &mut r),
            Some(Switched {
                name: "work".into(),
                restart: Restart::Manual
            })
        );
        assert_eq!(
            failed_restart(Some(RESTART_STOP_FAILED_DETAIL), &mut r),
            None
        );
    }

    #[test]
    fn the_switch_is_sent_through_the_global_broadcast() {
        // `broadcast_global` drops any method off `GLOBAL_BROADCAST_METHODS`.
        assert!(crate::gateway_bridge::is_global_broadcast_method(
            SWITCHED_METHOD
        ));
    }

    #[test]
    fn the_event_payload_is_camel_case() {
        let v = serde_json::to_value(Switched {
            name: "w".into(),
            restart: Restart::AfterApprovals,
        })
        .expect("json");
        assert_eq!(v, json!({ "name": "w", "restart": "afterApprovals" }));
    }
}
