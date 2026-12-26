//! Phase 9 slice 4a: the desktop app updates itself (gateway and CLI included, they are bundled)
//! through `tauri-plugin-updater`. The decisions are in `desktop_update.rs`; this module runs
//! them. No `updater:*` permission is granted to the renderer (capabilities/default.json): the
//! plugin's own JS commands would install without the channel guard, the gateway stop and the
//! rollback record, so the renderer reaches the updater only through the three commands here.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::cli_link::{bundle_of_exe, install_location, Location};
use crate::desktop_update::{
    install_guard, offerable, parse_state, progress_percent, record_for, state_after_failure,
    state_before_install, state_path, update_channel, LastError, UpdateChannel, UpdateState,
};
use crate::gateway_endpoint::{current_os, runtime_dir, Os};
use crate::supervisor_run::UpdateStopError;

pub const PROGRESS_EVENT: &str = "desktop-update://progress";
pub const AVAILABLE_EVENT: &str = "desktop-update://available";
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
/// The whole download (the AppImage is the largest artifact, ~150 MB).
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const FIRST_CHECK_AFTER: Duration = Duration::from_secs(60);
const CHECK_EVERY: Duration = Duration::from_secs(24 * 60 * 60);

/// The update found by the last check, and whether an install is under way.
#[derive(Default)]
pub struct DesktopUpdate {
    pending: Mutex<Option<Update>>,
    installing: AtomicBool,
    /// A check `nimbus update` asked for is running (slice 4c-1): later requests join it.
    requested_check: AtomicBool,
}

/// Clears `requested_check` however the requested check ends.
struct RequestedCheckGuard<'a>(&'a AtomicBool);

impl Drop for RequestedCheckGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Clears `installing` when an install (or a rollback, slice 4c-2b) fails before the gateway is
/// stopped.
pub(crate) struct InstallingGuard<'a>(&'a AtomicBool);

impl Drop for InstallingGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl DesktopUpdate {
    /// Takes the one slot an install and a rollback share; `None` while either runs.
    pub(crate) fn try_begin(&self) -> Option<InstallingGuard<'_>> {
        self.installing
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| InstallingGuard(&self.installing))
    }

    pub(crate) fn busy(&self) -> bool {
        self.installing.load(Ordering::SeqCst)
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Available {
    version: String,
    date: Option<String>,
    notes: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateView {
    channel: &'static str,
    reason: Option<&'static str>,
    current_version: String,
    available: Option<Available>,
    installing: bool,
    last_error: Option<LastError>,
    /// Slice 4c-2b: the rollback the app offers, or why it cannot.
    rollback: crate::desktop_rollback_run::RollbackView,
}

pub(crate) fn channel(app: &AppHandle) -> UpdateChannel {
    let marker = crate::supervisor_run::resolve_paths(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p.sidecar_dir.join("nimbus-channel")).ok());
    let os = current_os();
    let mac_location = (os == Os::Mac).then(|| mac_location(app)).flatten();
    update_channel(
        marker.as_deref(),
        os,
        std::env::var_os("APPIMAGE").is_some(),
        mac_location,
        !cfg!(debug_assertions),
    )
}

/// Where the macOS bundle runs from, classified as slice 3d's first launch does.
fn mac_location(app: &AppHandle) -> Option<Location> {
    let exe = std::env::current_exe().ok()?;
    let exe = std::fs::canonicalize(&exe).unwrap_or(exe);
    let home = app.path().home_dir().ok()?;
    let home = std::fs::canonicalize(&home).unwrap_or(home);
    Some(install_location(bundle_of_exe(&exe).as_deref(), &home))
}

pub(crate) fn state_file(app: &AppHandle) -> Option<PathBuf> {
    let home = app.path().home_dir().ok();
    let env = |k: &str| std::env::var(k).ok();
    let dir = runtime_dir(current_os(), &env, home.as_deref().and_then(|h| h.to_str()))?;
    Some(state_path(&dir))
}

pub(crate) fn read_state(app: &AppHandle) -> Option<UpdateState> {
    parse_state(&std::fs::read_to_string(state_file(app)?).ok()?)
}

/// Serialises the app's writes of the state file, and the verified mark's read-modify-write
/// (slice 4c-3), without taking the install slot (the panel would show an install).
static STATE_LOCK: Mutex<()> = Mutex::new(());

fn lock_state() -> std::sync::MutexGuard<'static, ()> {
    STATE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Writes the state file atomically (a temp file beside it, then a rename), owner-only on Unix.
pub(crate) fn write_state(app: &AppHandle, state: &UpdateState) -> Result<(), String> {
    let _held = lock_state();
    write_state_locked(app, state)
}

/// Reads the state and writes what `change` makes of it, under one hold of the state lock, so no
/// other write of the app's lands in between. `Ok(false)`: no state, or nothing to change.
pub(crate) fn update_state(
    app: &AppHandle,
    change: impl FnOnce(&UpdateState) -> Option<UpdateState>,
) -> Result<bool, String> {
    let _held = lock_state();
    let Some(next) = read_state(app).and_then(|s| change(&s)) else {
        return Ok(false);
    };
    write_state_locked(app, &next).map(|()| true)
}

fn write_state_locked(app: &AppHandle, state: &UpdateState) -> Result<(), String> {
    let path = state_file(app).ok_or("cannot locate the Nimbus data folder")?;
    let dir = path.parent().ok_or("the state file has no folder")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let text = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!(".update-state.{}.tmp", std::process::id()));
    std::fs::write(&tmp, text).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("cannot write {}: {e}", path.display())
    })
}

pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn available(u: &Update) -> Available {
    Available {
        version: u.version.clone(),
        date: u.date.map(|d| d.to_string()),
        notes: u.body.clone(),
    }
}

fn view(app: &AppHandle, state: &DesktopUpdate) -> UpdateView {
    let ch = channel(app);
    let pending = state
        .pending
        .lock()
        .ok()
        .and_then(|p| p.as_ref().map(available));
    let rollback = crate::desktop_rollback_run::rollback_view(app, &ch, state.busy());
    UpdateView {
        channel: ch.name(),
        reason: ch.reason(),
        current_version: app.package_info().version.to_string(),
        available: pending,
        installing: state.installing.load(Ordering::SeqCst) && !rollback.in_progress(),
        last_error: read_state(app).and_then(|s| s.last_error),
        rollback,
    }
}

/// Checks the release's `desktop-latest.json`; offers only a newer stable release.
async fn check_now(app: &AppHandle) -> Result<Option<Update>, String> {
    let for_exit = app.clone();
    app.updater_builder()
        .timeout(CHECK_TIMEOUT)
        .version_comparator(|current, release| {
            offerable(&current.to_string(), &release.version.to_string())
        })
        // Windows: the plugin ends the process with `std::process::exit`, which skips Tauri's
        // cleanup; release the single-instance lock first so the installer's relaunch is not
        // handed to this exiting process.
        .on_before_exit(move || tauri_plugin_single_instance::destroy(&for_exit))
        .build()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())
}

/// Stores a check's result, shows it in the tray and tells an open Updates panel, including when
/// a check finds nothing any more (the panel must drop its Install button). Never while an install
/// runs: the install owns the update it took.
///
/// The pending lock is held until the tray and the event are published: the background check, the
/// panel's check and a requested check (slice 4c-1) can overlap, and publishing outside the lock
/// could leave the tray offering one version while Settings offers another. The install flag is
/// read under the same lock, and the install sets it under that lock too, so a check that ends as
/// an install starts can never withdraw the offer the install took.
fn record_check(app: &AppHandle, state: &DesktopUpdate, found: Option<Update>) {
    let version = found.as_ref().map(|u| u.version.clone());
    let Ok(mut pending) = state.pending.lock() else {
        return;
    };
    if state.installing.load(Ordering::SeqCst) {
        return;
    }
    let before = pending.as_ref().map(|u| u.version.clone());
    *pending = found;
    crate::tray::set_available_update(app, version.clone());
    if version.is_some() || before.is_some() {
        let _ = app.emit(AVAILABLE_EVENT, version);
    }
}

/// The Updates panel's first read: local only, no network.
#[tauri::command]
pub fn desktop_update_status(app: AppHandle, state: State<'_, DesktopUpdate>) -> UpdateView {
    view(&app, &state)
}

#[tauri::command]
pub async fn desktop_update_check(
    app: AppHandle,
    state: State<'_, DesktopUpdate>,
) -> Result<UpdateView, String> {
    if channel(&app) == UpdateChannel::Managed {
        if state.installing.load(Ordering::SeqCst) {
            return Err("an update or a rollback is under way".into());
        }
        let found = check_now(&app).await?;
        record_check(&app, &state, found);
    }
    Ok(view(&app, &state))
}

/// Downloads and verifies the update, records the version being left, stops the gateway,
/// installs, and restarts. Windows never returns from the install (the NSIS installer takes
/// over). Any failure after the stop restarts the app on the version it runs, with the error
/// kept for the Updates panel.
#[tauri::command]
pub async fn desktop_update_install(
    app: AppHandle,
    state: State<'_, DesktopUpdate>,
) -> Result<(), String> {
    // The offer is taken and the install flag set under the pending lock, the lock a check
    // publishes its result under: a check cannot withdraw the offer between the two.
    let (guard, pending) = {
        let held = state
            .pending
            .lock()
            .map_err(|_| "the update state is unavailable".to_string())?;
        let pending = held.clone();
        install_guard(
            &channel(&app),
            pending.is_some(),
            state.installing.load(Ordering::SeqCst),
        )
        .map_err(|r| r.message())?;
        let Some(guard) = state.try_begin() else {
            return Err("an update is already being installed".into());
        };
        (guard, pending)
    };
    let Some(mut update) = pending else {
        return Err("no update is waiting".into());
    };

    // 1. Nothing is touched until the update is downloaded and its signature verified.
    if update.download_url.scheme() != "https" {
        return Err(format!(
            "refusing a download over {}",
            update.download_url.scheme()
        ));
    }
    let running = app.package_info().version.to_string();
    let record = record_for(&running, &update.version, now())?;
    update.timeout = Some(DOWNLOAD_TIMEOUT);
    let mut done: u64 = 0;
    let mut last_pct: Option<u8> = None;
    let progress_app = app.clone();
    let bytes = update
        .download(
            |chunk, total| {
                done += chunk as u64;
                let pct = progress_percent(done, total);
                if pct != last_pct || pct.is_none() {
                    last_pct = pct;
                    let _ = progress_app.emit(
                        PROGRESS_EVENT,
                        serde_json::json!({ "downloaded": done, "total": total }),
                    );
                }
            },
            || {},
        )
        .await
        .map_err(|e| format!("the download failed: {e}"))?;

    // 2. The rollback record (slice 4c), before anything stops: Windows never comes back.
    let prior = read_state(&app);
    write_state(&app, &state_before_install(record))?;

    // 3. From here the quit flag is set: every outcome ends in an exit or a restart.
    std::mem::forget(guard);
    let target = update.version.clone();
    let result = match crate::supervisor_run::stop_for_update(&app).await {
        Ok(()) => tauri::async_runtime::spawn_blocking(move || update.install(bytes))
            .await
            .map_err(|e| format!("the installer did not run: {e}"))
            .and_then(|r| r.map_err(|e| format!("the install failed: {e}"))),
        // The owner quit while the update downloaded: record why, and let the quit finish.
        Err(UpdateStopError::Quitting) => {
            let e = "Nimbus was quitting, so the update was not installed".to_string();
            fail(&app, prior, &target, &e);
            return Err(e);
        }
        Err(UpdateStopError::Failed(e)) => Err(format!("the update was not installed: {e}")),
    };
    if let Err(e) = &result {
        fail(&app, prior, &target, e);
    }
    app.request_restart();
    result
}

/// Puts back the state the attempt found, with its error, for the Updates panel.
fn fail(app: &AppHandle, prior: Option<UpdateState>, target: &str, e: &str) {
    log::error!("desktop update: {e}");
    if let Err(w) = write_state(app, &state_after_failure(prior, target, e, now())) {
        log::error!("desktop update: cannot record the failure: {w}");
    }
}

/// Phase 9 slice 4c-1: `nimbus update` in a desktop install asked the gateway, which sent
/// `updater.desktopCheckRequested` to this app. Checks once, as the Updates panel's button does, and
/// shows the result in the tray. Nothing installs. Ignored where the app does not update itself,
/// while an install runs, and while an earlier request's check is still running (the bridge may
/// hold more than one gateway connection, and each gets the notification).
pub fn check_on_request(app: &AppHandle) {
    if channel(app) != UpdateChannel::Managed {
        log::info!("desktop update: check requested, but this install does not update itself");
        return;
    }
    let state = app.state::<DesktopUpdate>();
    if state.installing.load(Ordering::SeqCst)
        || state
            .requested_check
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
    {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<DesktopUpdate>();
        let _guard = RequestedCheckGuard(&state.requested_check);
        match check_now(&app).await {
            Ok(found) => record_check(&app, &state, found),
            Err(e) => log::warn!("desktop update: requested check failed: {e}"),
        }
    });
}

/// The background check: once a minute after boot, then daily. It only finds and shows an update;
/// nothing installs until the owner presses Install.
pub fn spawn_background_check(app: &AppHandle) {
    if channel(app) != UpdateChannel::Managed {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK_AFTER).await;
        loop {
            match check_now(&app).await {
                Ok(found) => record_check(&app, &app.state::<DesktopUpdate>(), found),
                Err(e) => log::warn!("desktop update: background check failed: {e}"),
            }
            tokio::time::sleep(CHECK_EVERY).await;
        }
    });
}
