//! Approving an outside agent's proposal from the desktop app (I7, I28; owner ruling 2026-12-23).
//!
//! `approvals.approve` is not on the renderer's allowlist, and this command is the only code here
//! that sends it. A compromised renderer can answer any prompt the popup draws, so the approval
//! starts with something it cannot draw or answer: dialogs the operating system shows, holding the
//! gateway's own text of the WHOLE action, read by this file and never taken from the renderer.
//! The executor's normal prompt follows in the popup.
//!
//! Bound (owner-accepted): a program running as the owner's OS user can imitate or drive the app.

use crate::bridge_proof::{send_on, BridgeState, SendFailure, OFFLINE};
use crate::dialog_text::literal;
use serde_json::{json, Value};
use std::future::Future;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[path = "approve_proposal_text.rs"]
mod text;
use text::{pages, read_proposal};

const READ_TIMEOUT: Duration = Duration::from_secs(30);
const FIRST_WAIT: Duration = Duration::from_secs(5);
const LONGEST_WAIT: Duration = Duration::from_secs(300);
/// Quiet for this long after the last pause, and the next pause starts small again.
const FORGET_AFTER: Duration = Duration::from_secs(600);
/// A page answered faster was not read (the second click of a double-click): it is shown again.
const LEAST_READ: Duration = Duration::from_secs(1);

const CANCEL: &str = "Cancel";
const NEXT_PAGE: &str = "Next page";
const APPROVE: &str = "Review and approve";
const CLOSE: &str = "Close";

/// One dialog. `go_on` labels the only button that continues.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Page {
    pub(crate) title: String,
    pub(crate) body: String,
    pub(crate) go_on: &'static str,
}

#[derive(Default)]
struct Turn {
    busy: bool,
    /// The owner accepted every page: the popup's question or the action itself is what is left.
    sent: bool,
    /// Dialogs in a row that did not end in an approval, whatever proposal they were about.
    turned_down: u32,
    not_before: Option<Instant>,
}

/// One approval at a time, and a growing pause after a dialog the owner turned down, so a
/// compromised renderer cannot wear the owner down with dialogs.
#[derive(Default)]
pub(crate) struct ApproveTurn(Mutex<Turn>);

/// Held for one approval; the turn is given back however it ends.
struct Held<'a> {
    turn: &'a ApproveTurn,
    shown: bool,
    sent: bool,
}

impl ApproveTurn {
    fn lock(&self) -> std::sync::MutexGuard<'_, Turn> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn take(&self, now: Instant) -> Result<Held<'_>, String> {
        let mut t = self.lock();
        if t.busy {
            return Err(if t.sent {
                "ERR_APPROVE_RUNNING".into()
            } else {
                "ERR_APPROVE_BUSY".into()
            });
        }
        if let Some(left) = t
            .not_before
            .and_then(|at| at.checked_duration_since(now))
            .filter(|left| !left.is_zero())
        {
            return Err(format!("ERR_APPROVE_WAIT:{}", left.as_secs() + 1));
        }
        if t.not_before
            .is_some_and(|at| now.duration_since(at) >= FORGET_AFTER)
        {
            t.turned_down = 0;
        }
        t.busy = true;
        t.sent = false;
        Ok(Held {
            turn: self,
            shown: false,
            sent: false,
        })
    }
}

impl Held<'_> {
    fn mark_sent(&mut self) {
        self.sent = true;
        self.turn.lock().sent = true;
    }
}

/// The pause after the `n`th dialog in a row that was turned down (`n` from 1).
fn pause_after(n: u32) -> Duration {
    let doubled = FIRST_WAIT.saturating_mul(2u32.saturating_pow(n.saturating_sub(1)));
    doubled.min(LONGEST_WAIT)
}

impl Drop for Held<'_> {
    fn drop(&mut self) {
        let mut t = self.turn.lock();
        t.busy = false;
        if self.sent {
            t.turned_down = 0;
            t.not_before = None;
        } else if self.shown {
            t.turned_down = t.turned_down.saturating_add(1);
            t.not_before = Some(Instant::now() + pause_after(t.turned_down));
        }
    }
}

/// `cap_` and 32 lowercase hex digits, the gateway's own id shape (`mcp-sink/capture-id.ts`).
fn is_proposal_id(id: &str) -> bool {
    id.strip_prefix("cap_").is_some_and(|hex| {
        hex.len() == 32
            && hex
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn read_error(f: SendFailure) -> String {
    match f {
        SendFailure::Reply(Value::String(s)) => s,
        SendFailure::Reply(e) => e.to_string(),
        SendFailure::Timeout => "ERR_TIMEOUT".into(),
        SendFailure::Closed => OFFLINE.into(),
    }
}

/// The whole approval, with the dialog injected. Every call goes out on ONE connection: a profile
/// switch in between restarts the gateway under another configuration, and the owner must then
/// read the proposal again.
async fn approve<A, F>(
    state: &BridgeState,
    turn: &ApproveTurn,
    id: &str,
    now_ms: u64,
    least_read: Duration,
    ask: A,
) -> Result<Value, String>
where
    A: Fn(Page) -> F,
    F: Future<Output = bool>,
{
    if !is_proposal_id(id) {
        return Err("ERR_APPROVE_BAD_ID".into());
    }
    let mut held = turn.take(Instant::now())?;
    let snap = state.conn.lock().await.clone().ok_or(OFFLINE)?;
    let params = json!({ "id": id });
    let view = send_on(
        state,
        &snap,
        "approvals.get",
        params.clone(),
        Some(READ_TIMEOUT),
    )
    .await
    .map_err(read_error)?;
    let proposal = read_proposal(&view, id, now_ms)?;
    let bodies = pages(&proposal, now_ms).ok_or("ERR_APPROVE_TOO_LONG")?;
    let last = bodies.len();
    for (i, body) in bodies.into_iter().enumerate() {
        held.shown = true;
        let page = Page {
            title: format!("Approve an agent's action (page {} of {last})", i + 1),
            body,
            go_on: if i + 1 == last { APPROVE } else { NEXT_PAGE },
        };
        loop {
            let opened = Instant::now();
            if !ask(page.clone()).await {
                return Ok(json!({ "outcome": "cancelled" }));
            }
            if opened.elapsed() >= least_read {
                break;
            }
        }
    }
    if state.current_generation().await != Some(snap.generation) {
        // Every page was accepted: this was not turned down, so the next try has no pause.
        held.shown = false;
        return Err("ERR_APPROVE_CONNECTION_CHANGED".into());
    }
    held.mark_sent();
    // No timeout: the reply comes once the owner has answered the popup and the action has run.
    match send_on(state, &snap, "approvals.approve", params, None).await {
        Ok(result) => Ok(json!({ "outcome": "settled", "result": result })),
        // The connection went away with the request out: the action may have run.
        Err(SendFailure::Closed | SendFailure::Timeout) => Ok(json!({ "outcome": "unknown" })),
        Err(SendFailure::Reply(Value::String(s))) if s == OFFLINE => {
            Ok(json!({ "outcome": "unknown" }))
        }
        Err(SendFailure::Reply(e)) => Err(e.to_string()),
    }
}

/// Shows one page as a native dialog; true only when its `go_on` button was clicked. Cancel is the
/// first and default button, so a stray Enter does not approve. Esc, closing the window, a dialog
/// that cannot be shown and a dropped callback are all "no".
async fn ask_native(window: &tauri::WebviewWindow, page: Page) -> bool {
    use tauri_plugin_dialog::{
        DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    let go_on = page.go_on;
    window
        .dialog()
        .message(literal(&page.body))
        .title(page.title)
        .kind(MessageDialogKind::Warning)
        .parent(window)
        .buttons(MessageDialogButtons::YesNoCancelCustom(
            CANCEL.into(),
            go_on.into(),
            CLOSE.into(),
        ))
        .show_with_result(move |answer| {
            let _ = tx.send(answer);
        });
    matches!(rx.await, Ok(MessageDialogResult::Custom(label)) if label == go_on)
}

/// The main window's Approve button.
#[tauri::command]
pub async fn approve_proposal(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, BridgeState>,
    turn: tauri::State<'_, ApproveTurn>,
    id: String,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("ERR_APPROVE_WRONG_WINDOW".into());
    }
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(u64::MAX, |d| {
            u64::try_from(d.as_millis()).unwrap_or(u64::MAX)
        });
    approve(&state, &turn, &id, now_ms, LEAST_READ, |page| {
        ask_native(&window, page)
    })
    .await
}

#[cfg(test)]
#[path = "approve_proposal_tests.rs"]
mod tests;
