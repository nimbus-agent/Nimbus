//! The gateway notifications the desktop shell acts on itself, beyond forwarding every one to the
//! renderer (`gateway://notification`): matched by METHOD name, so a gateway rename must land here
//! too. Moved out of `gateway_bridge.rs`, which is past the 500-line cap (Phase 9 slice 4c-1).

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use crate::gateway_bridge::{pending_hitl_from_params, HitlInbox};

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
        "connector.healthChanged" => {
            if let Some(p) = params.cloned() {
                let _ = app.emit("connector://health-changed", p);
            }
        }
        "profile.switched" => {
            if let Some(p) = params.cloned() {
                let _ = app.emit("profile://switched", p);
            }
        }
        // Phase 9 slice 4c-1: `nimbus update` in a desktop install. The gateway sends it only to
        // connections that declared `ui`; the app checks its own release manifest, installs nothing.
        DESKTOP_CHECK_REQUESTED => crate::desktop_update_run::check_on_request(app),
        _ => {}
    }
}
