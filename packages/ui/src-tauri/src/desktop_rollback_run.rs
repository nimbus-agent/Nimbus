//! Phase 9 slice 4c-2b: runs a rollback. The decisions are in `desktop_rollback.rs`, the index
//! moves in `desktop_rollback_db.rs`. Two steps, both from Settings → Updates: prepare downloads
//! and verifies the previous release from its own tag's manifest (nothing is touched), confirm
//! stops the gateway, puts the index the previous release can open in place, and installs. Every
//! check runs again at each step. Install and rollback share one slot (`DesktopUpdate::try_begin`).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::desktop_rollback::{
    accepts_rollback, aside_folder, migration_of, rollback_manifest_url, rollback_offer,
    startup_action, state_rollback_failed, state_rolled_back, state_rolling_back, BackupCheck,
    IndexPlan, MigrationRecord, OfferInput, Refusal, RollbackOffer, RollingBack, StartupAction,
};
use crate::desktop_rollback_db::{
    check_backup, index_opened_since_move, move_aside, put_back, restore_backup,
};
use crate::desktop_update::{UpdateChannel, UpdateState};
use crate::desktop_update_run::{channel, now, read_state, state_file, write_state, DesktopUpdate};
use crate::gateway_endpoint::{current_os, Os};
use crate::supervisor_run::{gateway_health, stop_for_rollback, GatewayHealth, UpdateStopError};

/// Passed to the previous release's Windows installer, which refuses a downgrade without it
/// (`nsis/installer-hooks.nsh`), and with it unless `update-state.json` names this rollback.
pub const ROLLBACK_INSTALLER_ARG: &str = "/NIMBUSROLLBACK";
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// The previous release, downloaded and verified by prepare, waiting for confirm.
#[derive(Default)]
pub struct DesktopRollback {
    prepared: Mutex<Option<Prepared>>,
    /// Prepare is downloading (it holds the shared slot, so `installing` is set too).
    preparing: AtomicBool,
    /// Confirm has stopped the gateway: the app ends in an exit or a restart.
    rolling_back: AtomicBool,
}

/// Clears `preparing` however prepare ends.
struct PreparingGuard<'a>(&'a AtomicBool);

impl Drop for PreparingGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

struct Prepared {
    update: Update,
    bytes: Vec<u8>,
    offer: RollbackOffer,
    /// The migration record prepare saw: confirm goes on only if the state still holds it.
    migration: Option<MigrationRecord>,
}

/// The Updates panel's rollback section.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RollbackView {
    offer: Option<RollbackOffer>,
    /// Why there is an update to roll back but no rollback is offered.
    refused: Option<String>,
    /// The version prepare downloaded, ready to confirm.
    ready: Option<String>,
    preparing: bool,
    rolling_back: bool,
    /// The rollback the last start found finished: `{ from, to, at, aside }`.
    rolled_back: Option<serde_json::Value>,
    /// Offered because this update's gateway failed to start twice (slice 4c-3).
    suggested: bool,
}

impl RollbackView {
    /// A rollback holds the shared slot (downloading, or past the stop): no update installs.
    pub fn in_progress(&self) -> bool {
        self.preparing || self.rolling_back
    }

    /// The version a suggested rollback returns to.
    pub fn suggested_version(&self) -> Option<String> {
        self.offer
            .as_ref()
            .filter(|_| self.suggested)
            .map(|o| o.previous_version.clone())
    }
}

fn data_dir(app: &AppHandle) -> Option<PathBuf> {
    Some(state_file(app)?.parent()?.to_path_buf())
}

fn running(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

/// The state file as read now, and the rollback it allows.
fn assess(
    app: &AppHandle,
    ch: &UpdateChannel,
    busy: bool,
    gateway: GatewayHealth,
) -> (Option<UpdateState>, Result<RollbackOffer, Refusal>) {
    let state = read_state(app);
    let dir = data_dir(app);
    let running = running(app);
    let input = OfferInput {
        channel: ch,
        state: state.as_ref(),
        running: &running,
        os: current_os(),
        busy,
        gateway,
    };
    let offer = rollback_offer(&input, |name| match &dir {
        Some(d) => check_backup(d, name),
        None => BackupCheck::Unusable("cannot locate the Nimbus data folder".into()),
    });
    (state, offer)
}

pub fn rollback_view(app: &AppHandle, ch: &UpdateChannel, busy: bool) -> RollbackView {
    let rb = app.try_state::<DesktopRollback>();
    let preparing = rb
        .as_ref()
        .is_some_and(|r| r.preparing.load(Ordering::SeqCst));
    let rb_rolling_back = rb
        .as_ref()
        .is_some_and(|r| r.rolling_back.load(Ordering::SeqCst));
    // The slot prepare holds is not "busy" to its own offer.
    // Read once: `suggested` describes the same health the offer was assessed with.
    let gateway = gateway_health(app);
    let (state, offer) = assess(app, ch, busy && !preparing, gateway);
    let ready = rb.and_then(|r| {
        r.prepared
            .lock()
            .ok()
            .and_then(|p| p.as_ref().map(|p| p.offer.previous_version.clone()))
    });
    let rolled_back = state.and_then(|s| s.other.get("rolledBack").cloned());
    let suggested = offer.is_ok() && gateway == GatewayHealth::Failing;
    let (offer, refused) = match offer {
        Ok(o) => (Some(o), None),
        // Nothing to roll back: no section, no reason.
        Err(Refusal::NotManaged | Refusal::NoRecord | Refusal::NotThisVersion) => (None, None),
        Err(r) => (None, Some(r.message())),
    };
    RollbackView {
        offer,
        refused,
        ready,
        preparing,
        rolling_back: rb_rolling_back,
        rolled_back,
        suggested,
    }
}

/// Downloads and verifies the recorded previous version from its own tag's manifest. Touches
/// nothing on disk.
#[tauri::command]
pub async fn desktop_rollback_prepare(
    app: AppHandle,
    upd: State<'_, DesktopUpdate>,
    rb: State<'_, DesktopRollback>,
) -> Result<String, String> {
    let ch = channel(&app);
    let Some(_slot) = upd.try_begin() else {
        return Err(Refusal::Busy.message());
    };
    rb.preparing.store(true, Ordering::SeqCst);
    let _preparing = PreparingGuard(&rb.preparing);
    let (state, offer) = assess(&app, &ch, false, gateway_health(&app));
    let offer = offer.map_err(|r| r.message())?;
    let migration = state
        .as_ref()
        .map(migration_of)
        .transpose()
        .map_err(|()| Refusal::BadMigrationRecord.message())?
        .flatten();
    let previous = offer.previous_version.clone();
    let mut update = find_previous(&app, &previous).await?;
    if update.version != previous {
        return Err(format!(
            "the release offered {}, not {previous}",
            update.version
        ));
    }
    if update.download_url.scheme() != "https" {
        return Err(format!(
            "refusing a download over {}",
            update.download_url.scheme()
        ));
    }
    update.timeout = Some(DOWNLOAD_TIMEOUT);
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|e| format!("the download failed: {e}"))?;
    let mut slot = rb.prepared.lock().map_err(|e| e.to_string())?;
    *slot = Some(Prepared {
        update,
        bytes,
        offer,
        migration,
    });
    Ok(previous)
}

/// The previous release, from `v<previous>`'s own `desktop-latest.json` (never `latest`), signed
/// with the app's updater key like any update.
async fn find_previous(app: &AppHandle, previous: &str) -> Result<Update, String> {
    let url = tauri::Url::parse(&rollback_manifest_url(previous)).map_err(|e| e.to_string())?;
    let for_exit = app.clone();
    let wanted = previous.to_string();
    let mut builder = app
        .updater_builder()
        .endpoints(vec![url])
        .map_err(|e| e.to_string())?
        .timeout(CHECK_TIMEOUT)
        .version_comparator(move |current, release| {
            accepts_rollback(&current.to_string(), &release.version.to_string(), &wanted)
        })
        // As an update: Windows ends the process from `install`; free the single-instance lock.
        .on_before_exit(move || tauri_plugin_single_instance::destroy(&for_exit));
    if current_os() == Os::Windows {
        builder = builder.installer_arg(ROLLBACK_INSTALLER_ARG);
    }
    builder
        .build()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| format!("cannot reach Nimbus {previous}'s release: {e}"))?
        .ok_or_else(|| format!("Nimbus {previous} is not available to install"))
}

/// Drops a prepared rollback (the download is held in memory).
#[tauri::command]
pub fn desktop_rollback_cancel(rb: State<'_, DesktopRollback>) {
    if let Ok(mut p) = rb.prepared.lock() {
        *p = None;
    }
}

/// Stops the gateway, puts the index the previous release can open in place, and installs it.
/// Windows never returns from the install. Any failure puts the index back, restores the state
/// the rollback found with the error, and restarts the app on the version it runs; a Quit that
/// began first wins (nothing touched, no restart).
#[tauri::command]
pub async fn desktop_rollback_confirm(
    app: AppHandle,
    upd: State<'_, DesktopUpdate>,
    rb: State<'_, DesktopRollback>,
) -> Result<(), String> {
    let ch = channel(&app);
    let Some(slot) = upd.try_begin() else {
        return Err(Refusal::Busy.message());
    };
    let prepared = rb
        .prepared
        .lock()
        .ok()
        .and_then(|mut p| p.take())
        .ok_or("download the earlier version first")?;
    let (state, offer) = assess(&app, &ch, false, gateway_health(&app));
    let offer = match offer {
        Ok(o) if o == prepared.offer => o,
        Ok(_) => return Err("the rollback changed since it was downloaded; start again".into()),
        Err(Refusal::GatewayNotRunning) => {
            // Nothing changed yet, and the gateway may only be between two attempts: keep the
            // download for a later confirm.
            if let Ok(mut p) = rb.prepared.lock() {
                *p = Some(prepared);
            }
            return Err(Refusal::GatewayNotRunning.message());
        }
        Err(r) => return Err(r.message()),
    };
    let (Some(prior), Some(dir)) = (state, data_dir(&app)) else {
        return Err(Refusal::NoRecord.message());
    };
    let to = offer.previous_version.clone();

    // From here the quit flag is set: every outcome ends in an exit or a restart.
    std::mem::forget(slot);
    rb.rolling_back.store(true, Ordering::SeqCst);
    let result = match stop_for_rollback(&app).await {
        Ok(()) => roll_back(&app, &dir, prepared).await,
        Err(UpdateStopError::Quitting) => {
            let e = "Nimbus was quitting, so nothing was rolled back".to_string();
            fail(&app, &prior, &to, &e);
            return Err(e);
        }
        Err(UpdateStopError::Failed(e)) => Err(format!("nothing was rolled back: {e}")),
    };
    if let Err(e) = &result {
        fail(&app, &prior, &to, e);
    }
    app.request_restart();
    result
}

/// The steps after the gateway stopped. On an error after the index moved, it is put back first.
async fn roll_back(app: &AppHandle, dir: &Path, prepared: Prepared) -> Result<(), String> {
    let state = read_state(app).ok_or("the update record is gone; nothing was rolled back")?;
    // An unreadable record is a change too, never "no record".
    if migration_of(&state) != Ok(prepared.migration.clone()) {
        return Err("the gateway's migration record changed; nothing was rolled back".into());
    }
    let from = running(app);
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let aside = (prepared.offer.index != IndexPlan::Keep).then(|| aside_folder(&from, ms));
    let rolling = RollingBack {
        from,
        to: prepared.offer.previous_version.clone(),
        at: now(),
        aside: aside.clone(),
    };
    write_state(app, &state_rolling_back(&state, rolling))?;
    // `move_aside` undoes its own failure (and names the folder when it cannot): a `put_back`
    // here would delete the files it already put back.
    if let Some(a) = &aside {
        move_aside(dir, a)?;
    }
    let undo = |e: String| undo_index(dir, aside.as_deref(), e);
    if let IndexPlan::Restore { backup, .. } = &prepared.offer.index {
        restore_backup(dir, backup).map_err(&undo)?;
    }
    let Prepared { update, bytes, .. } = prepared;
    tauri::async_runtime::spawn_blocking(move || update.install(bytes))
        .await
        .map_err(|e| format!("the installer did not run: {e}"))
        .and_then(|r| r.map_err(|e| format!("the install failed: {e}")))
        .map_err(&undo)
}

/// Puts the moved index back after a failure, and says so when it cannot.
fn undo_index(dir: &Path, aside: Option<&str>, e: String) -> String {
    match aside.map(|a| (a, put_back(dir, a))) {
        Some((a, Err(why))) => {
            format!("{e}; the index could not be put back ({why}): it is in the {a} folder")
        }
        _ => e,
    }
}

fn fail(app: &AppHandle, prior: &UpdateState, to: &str, e: &str) {
    log::error!("desktop rollback: {e}");
    if let Err(w) = write_state(app, &state_rollback_failed(prior, to, e, now())) {
        log::error!("desktop rollback: cannot record the failure: {w}");
    }
}

/// At start-up, before the supervisor boots the gateway: a rollback found under way is finished
/// (this is the version rolled back to) or undone (still the version rolled back from: the
/// installer never ran or refused). Windows never returns from the installer, so this is where
/// its rollback ends.
pub fn recover_at_startup(app: &AppHandle) {
    let Some(state) = read_state(app) else {
        return;
    };
    let next = match startup_action(Some(&state), &running(app)) {
        StartupAction::None => return,
        StartupAction::Finished(r) => {
            log::info!("desktop rollback: {} -> {} finished", r.from, r.to);
            state_rolled_back(&r, now())
        }
        StartupAction::Undo(r) => {
            let e = format!(
                "the installer for Nimbus {} did not finish, so Nimbus {} is still installed",
                r.to, r.from
            );
            let e = match (data_dir(app), r.aside.as_deref()) {
                (None, _) => {
                    format!("{e}; cannot locate the Nimbus data folder to put the index back")
                }
                // A gateway used the index in place since: keep it, say where the other one is.
                (Some(dir), Some(a)) if index_opened_since_move(&dir) => format!(
                    "{e}; the index in use was kept, and the earlier {} index is in the {a} folder",
                    r.from
                ),
                (Some(dir), aside) => undo_index(&dir, aside, e),
            };
            log::error!("desktop rollback: {e}");
            state_rollback_failed(&state, &r.to, &e, now())
        }
        StartupAction::Stale(r) => {
            log::warn!(
                "desktop rollback: dropping a record of {} -> {} (this is neither)",
                r.from,
                r.to
            );
            let mut s = state.clone();
            s.other.remove("rollingBack");
            s
        }
    };
    if let Err(e) = write_state(app, &next) {
        log::error!("desktop rollback: cannot record the start-up recovery: {e}");
    }
}
