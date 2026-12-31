//! Phase 9 slice 5a (B1 finding S4-F6): the renderer never names the backup `data.import` reads.
//!
//! `data_import_pick` opens the native open dialog from Rust and keeps the chosen path here,
//! returning only a random token and the file's name. `data_import_run` turns the token back into
//! that path and calls the gateway itself (`bridge_proof::call`, the proven channel `data.import`
//! needs as a secret-carrying method, I62). `data.import` is not in `ALLOWED_METHODS`, so
//! `rpc_call` cannot forward a renderer-supplied path; a compromised renderer can at most open the
//! dialog, and the owner chooses the file.

use std::path::PathBuf;
use std::sync::Mutex;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::gateway_bridge::BridgeState;
use crate::hitl_inbox::HitlInbox;
use crate::supervisor_run::{gateway_health, restart_own_gateway, GatewayHealth};

const TOKEN_BYTES: usize = 32;

/// The backup the owner chose: the path and the token that names it to the renderer. The path is
/// kept as text: the gateway takes it in JSON, and a lossy conversion would name another file.
struct Picked {
    token: String,
    path: String,
}

#[derive(Default)]
struct Slot {
    picked: Option<Picked>,
    /// One `data.import` at a time: a double click (or a hostile renderer) must not race two
    /// imports against the same Vault and index.
    running: bool,
}

/// The last pick. A new pick replaces it; a successful import clears it; a failed or declined one
/// keeps it, so a retry after a wrong passphrase needs no second pick.
#[derive(Default)]
pub struct ImportPick(Mutex<Slot>);

/// What the renderer learns of a pick.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PickedView {
    token: String,
    name: String,
}

fn new_token() -> Result<String, String> {
    let mut bytes = [0u8; TOKEN_BYTES];
    getrandom::fill(&mut bytes).map_err(|_| "no randomness for the pick token".to_string())?;
    Ok(hex::encode(bytes))
}

/// Constant-time over equal lengths (I10); the length of a token is no secret.
fn token_matches(stored: &str, given: &str) -> bool {
    let (a, b) = (stored.as_bytes(), given.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Marks the running import finished when dropped, on every path out of `data_import_run`.
struct RunGuard<'a>(&'a ImportPick);

impl Drop for RunGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut slot) = self.0 .0.lock() {
            slot.running = false;
        }
    }
}

const LOCK_LOST: &str = "the import state is unavailable";

impl ImportPick {
    fn store(&self, path: PathBuf) -> Result<PickedView, String> {
        let path = path.into_os_string().into_string().map_err(|_| {
            "the chosen file's path is not valid text; rename or move it".to_string()
        })?;
        let token = new_token()?;
        let name = PathBuf::from(&path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let mut slot = self.0.lock().map_err(|_| LOCK_LOST)?;
        slot.picked = Some(Picked {
            token: token.clone(),
            path,
        });
        Ok(PickedView { token, name })
    }

    /// The path a token names, with the import marked running, if it names the last pick and no
    /// import is running.
    fn begin(&self, token: &str) -> Result<(String, RunGuard<'_>), String> {
        let mut slot = self.0.lock().map_err(|_| LOCK_LOST)?;
        if slot.running {
            return Err("an import is already running".into());
        }
        let path = slot
            .picked
            .as_ref()
            .filter(|p| token_matches(&p.token, token))
            .map(|p| p.path.clone())
            .ok_or("choose the backup again")?;
        slot.running = true;
        Ok((path, RunGuard(self)))
    }

    /// Forgets the pick a token names (after a successful import); a newer pick stays.
    fn clear(&self, token: &str) {
        if let Ok(mut slot) = self.0.lock() {
            if slot
                .picked
                .as_ref()
                .is_some_and(|p| token_matches(&p.token, token))
            {
                slot.picked = None;
            }
        }
    }
}

/// Opens the native "open" dialog for a Nimbus backup. `None` when the owner cancels (an earlier
/// pick is kept).
#[tauri::command]
pub async fn data_import_pick(
    app: AppHandle,
    pick: State<'_, ImportPick>,
) -> Result<Option<PickedView>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    // The callback form: the blocking one must not run on the async runtime.
    app.dialog()
        .file()
        .add_filter("Nimbus backup", &["tar.gz"])
        .pick_file(move |chosen| {
            let _ = tx.send(chosen);
        });
    let Some(chosen) = rx.await.map_err(|_| "the file dialog closed".to_string())? else {
        return Ok(None);
    };
    let path = chosen
        .into_path()
        .map_err(|_| "the chosen file has no local path".to_string())?;
    pick.store(path).map(Some)
}

/// What happens to a backup's index after the import staged it (`gatewayRestart` in the result).
/// The gateway swaps the index in at its next start. This app restarts its own gateway at once,
/// unless an approval is pending (a restart would reject it, as in the profile switch's rule of
/// 2026-12-10) or the gateway is not this app's: then the owner restarts Nimbus. An approval sent
/// to another session (a CLI's) never reaches this app's inbox, so the gateway's own count across
/// every session (`pendingApprovals` in the import's result) must also be zero; an older gateway
/// that does not report it counts as pending.
fn restart_for_restore(
    own: bool,
    inbox_empty: bool,
    gateway_pending: Option<u64>,
    restart: impl FnOnce() -> bool,
) -> &'static str {
    if own && inbox_empty && gateway_pending == Some(0) && restart() {
        "restarting"
    } else {
        "manual"
    }
}

/// The gateway answers `{ status: "rejected" }` in place of a result when the approval was declined.
/// Nothing was imported then, so the pick is kept for another try.
fn was_declined(result: &Value) -> bool {
    result.get("status").and_then(Value::as_str) == Some("rejected")
}

/// Imports the backup the token names, through the gateway's `data.import` (no timeout: progress
/// arrives as `data.importProgress` notifications, as before).
#[tauri::command]
pub async fn data_import_run(
    app: AppHandle,
    bridge: State<'_, BridgeState>,
    pick: State<'_, ImportPick>,
    token: String,
    passphrase: Option<String>,
    recovery_seed: Option<String>,
) -> Result<Value, String> {
    let (path, _running) = pick.begin(&token)?;
    let mut params = json!({ "bundlePath": path });
    if let Some(p) = passphrase {
        params["passphrase"] = Value::String(p);
    }
    if let Some(s) = recovery_seed {
        params["recoverySeed"] = Value::String(s);
    }
    let mut result = crate::bridge_proof::call(&bridge, "data.import", params, None).await?;
    if was_declined(&result) {
        return Ok(result);
    }
    pick.clear(&token);
    if result.get("indexRestorePending") == Some(&Value::Bool(true)) {
        let own = gateway_health(&app) == GatewayHealth::Own;
        let inbox_empty = app.try_state::<HitlInbox>().is_none_or(|i| i.is_empty());
        let gateway_pending = result.get("pendingApprovals").and_then(Value::as_u64);
        result["gatewayRestart"] = Value::from(restart_for_restore(
            own,
            inbox_empty,
            gateway_pending,
            || restart_own_gateway(&app),
        ));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_rejected_answer_counts_as_declined() {
        assert!(was_declined(
            &json!({ "status": "rejected", "reason": "owner said no" })
        ));
        assert!(!was_declined(
            &json!({ "credentialsRestored": 2, "oauthEntriesFlagged": 0 })
        ));
    }

    #[test]
    fn a_staged_index_restarts_only_this_apps_gateway_with_no_approval_pending() {
        let mut calls = 0;
        assert_eq!(
            restart_for_restore(true, true, Some(0), || {
                calls += 1;
                true
            }),
            "restarting"
        );
        assert_eq!(
            restart_for_restore(true, false, Some(0), || {
                calls += 1;
                true
            }),
            "manual"
        );
        assert_eq!(
            restart_for_restore(false, true, Some(0), || {
                calls += 1;
                true
            }),
            "manual"
        );
        assert_eq!(
            calls, 1,
            "never restarts over a pending approval or another gateway"
        );
        assert_eq!(restart_for_restore(true, true, Some(0), || false), "manual");
    }

    #[test]
    fn an_approval_waiting_in_another_session_or_an_unreported_count_keeps_it_manual() {
        let mut calls = 0;
        assert_eq!(
            restart_for_restore(true, true, Some(1), || {
                calls += 1;
                true
            }),
            "manual"
        );
        assert_eq!(
            restart_for_restore(true, true, None, || {
                calls += 1;
                true
            }),
            "manual"
        );
        assert_eq!(
            calls, 0,
            "never restarts over a CLI session's pending approval"
        );
    }

    /// The path a token names, through `begin` (the guard ends the run at once).
    fn path_for(pick: &ImportPick, token: &str) -> Option<String> {
        pick.begin(token).ok().map(|(p, _)| p)
    }

    #[test]
    fn a_pick_is_named_by_its_token_and_its_file_name_only() {
        let pick = ImportPick::default();
        let view = pick
            .store(PathBuf::from(
                "/home/o/backups/nimbus-backup-2026-12-10.tar.gz",
            ))
            .expect("stored");
        assert_eq!(view.name, "nimbus-backup-2026-12-10.tar.gz");
        assert_eq!(view.token.len(), TOKEN_BYTES * 2);
        assert!(!view.token.contains('/'));
        assert_eq!(
            path_for(&pick, &view.token).as_deref(),
            Some("/home/o/backups/nimbus-backup-2026-12-10.tar.gz")
        );
    }

    #[test]
    fn a_wrong_or_stale_token_names_nothing() {
        let pick = ImportPick::default();
        assert_eq!(path_for(&pick, "anything"), None);
        let first = pick.store(PathBuf::from("/a.tar.gz")).expect("stored");
        let second = pick.store(PathBuf::from("/b.tar.gz")).expect("stored");
        assert_ne!(first.token, second.token);
        assert_eq!(path_for(&pick, &first.token), None);
        assert_eq!(path_for(&pick, ""), None);
        assert_eq!(path_for(&pick, &second.token[..10]), None);
        assert_eq!(path_for(&pick, &second.token).as_deref(), Some("/b.tar.gz"));
    }

    #[test]
    fn one_import_runs_at_a_time_and_the_guard_always_ends_it() {
        let pick = ImportPick::default();
        let view = pick.store(PathBuf::from("/a.tar.gz")).expect("stored");
        let (_, running) = pick.begin(&view.token).expect("first run");
        assert_eq!(
            pick.begin(&view.token).err().as_deref(),
            Some("an import is already running")
        );
        drop(running);
        assert!(pick.begin(&view.token).is_ok());
    }

    #[test]
    fn clearing_forgets_only_the_pick_it_names() {
        let pick = ImportPick::default();
        let first = pick.store(PathBuf::from("/a.tar.gz")).expect("stored");
        pick.clear("wrong");
        assert!(path_for(&pick, &first.token).is_some());
        let second = pick.store(PathBuf::from("/b.tar.gz")).expect("stored");
        pick.clear(&first.token);
        assert!(path_for(&pick, &second.token).is_some());
        pick.clear(&second.token);
        assert_eq!(path_for(&pick, &second.token), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_path_that_is_not_text_is_refused_not_mangled() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;
        let pick = ImportPick::default();
        let raw = OsString::from_vec(b"/b\xffad.tar.gz".to_vec());
        assert!(pick.store(PathBuf::from(raw)).is_err());
    }

    #[test]
    fn tokens_compare_whole() {
        assert!(token_matches("abcd", "abcd"));
        assert!(!token_matches("abcd", "abce"));
        assert!(!token_matches("abcd", "abc"));
        assert!(!token_matches("", "a"));
    }
}
