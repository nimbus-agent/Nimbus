//! The gateway notifications the desktop shell acts on itself, beyond forwarding every one to the
//! renderer (`gateway://notification`): matched by METHOD name, so a gateway rename must land here
//! too. Moved out of `gateway_bridge.rs`, which is past the 500-line cap (Phase 9 slice 4c-1).

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, EventTarget, Manager};

use crate::gateway_bridge::{is_global_broadcast_method, pending_hitl_from_params, HitlInbox};

/// Sends `event` to every open window, one by one through the window registry, for a gateway
/// method in `GLOBAL_BROADCAST_METHODS` only (B1 S4-F8): app-wide state is the one thing every
/// window must hear. `emit_to` per label, never a window's own `emit`, which reaches every target.
pub(crate) fn broadcast_global<S: Serialize + Clone>(
    app: &AppHandle,
    method: &str,
    event: &str,
    payload: &S,
) {
    if !is_global_broadcast_method(method) {
        log::warn!("bridge: {method} is not a global broadcast method; {event} not sent");
        return;
    }
    for label in app.webview_windows().into_keys() {
        let _ = app.emit_to(EventTarget::WebviewWindow { label }, event, payload.clone());
    }
}

/// The prompt the gateway dropped without an answer (the time limit, a shutdown), from its
/// `hitl.resolved` event, which then carries a reason. An ANSWERED prompt has none and is left to
/// `hitl_resolved`: that runs after the answer's own reply, and a restart that waits for the inbox
/// must not come before it.
fn dropped_prompt(params: &Value) -> Option<&str> {
    if params.get("kind")?.as_str()? != "hitl.resolved" {
        return None;
    }
    let payload = params.get("payload")?;
    payload.get("reason")?;
    payload.get("requestId")?.as_str()
}

/// The gateway's `DESKTOP_CHECK_REQUESTED_NOTIFICATION` (`ipc/updater-rpc.ts`).
pub const DESKTOP_CHECK_REQUESTED: &str = "updater.desktopCheckRequested";

pub(crate) fn classify_notification(app: &AppHandle, method: &str, params: Option<&Value>) {
    match method {
        "consent.request" => {
            let Some(params) = params else {
                return;
            };
            let received_at_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let Some(record) = pending_hitl_from_params(params, received_at_ms) else {
                return;
            };
            if let Some(inbox) = app.try_state::<HitlInbox>() {
                if inbox.push_dedup(record.clone()) {
                    let _ = app.emit("consent://request", &record);
                    let _ = crate::hitl_popup::open_or_focus(app);
                }
            }
        }
        // A prompt nobody answered in time can no longer be answered. Left in the inbox it would be
        // shown ahead of every later one, and answering it only fails.
        "gateway.event" => {
            let Some(id) = params.and_then(dropped_prompt) else {
                return;
            };
            if app.try_state::<HitlInbox>().is_some_and(|i| i.remove(id)) {
                announce_settled(app, id, false);
            }
        }
        "connector.healthChanged" => {
            if let Some(p) = params.cloned() {
                let _ = app.emit("connector://health-changed", p);
            }
        }
        // Phase 9 slice 5b: the shell applies the switch (restarting its own gateway, never over
        // a pending approval) and tells every window once.
        crate::profile_switch::SWITCHED_METHOD => crate::profile_switch::on_switched(app, params),
        // Phase 9 slice 4c-1: `nimbus update` in a desktop install. The gateway sends it only to
        // connections that declared `ui`; the app checks its own release manifest, installs nothing.
        DESKTOP_CHECK_REQUESTED => crate::desktop_update_run::check_on_request(app),
        _ => {}
    }
}

/// Tells every window that a prompt left the inbox, and lets a restart that waited for it go on.
pub(crate) fn announce_settled(app: &AppHandle, request_id: &str, approved: bool) {
    crate::profile_switch::on_inbox_changed(app);
    let _ = app.emit(
        "consent://resolved",
        json!({ "request_id": request_id, "approved": approved }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dropped_prompt_is_read_from_the_gateways_own_event() {
        // The timeout's exact shape (`ipc/consent.ts`, through `emitGatewayEvent`).
        let timed_out = json!({ "kind": "hitl.resolved", "ts": 1,
            "payload": { "requestId": "r1", "approved": false, "reason": "no answer" } });
        assert_eq!(dropped_prompt(&timed_out), Some("r1"));
    }

    #[test]
    fn an_answered_prompt_and_any_other_event_drop_nothing() {
        for params in [
            json!({ "kind": "hitl.resolved", "payload": { "requestId": "r1", "approved": true } }),
            json!({ "kind": "hitl.requested", "payload": { "requestId": "r1", "reason": "x" } }),
            json!({ "kind": "hitl.resolved", "payload": { "reason": "x" } }),
            json!({ "kind": "hitl.resolved" }),
            json!(null),
        ] {
            assert_eq!(dropped_prompt(&params), None, "{params}");
        }
    }
}
