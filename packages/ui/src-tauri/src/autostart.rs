//! Start at login. The login-item plugin is added in `lib.rs` with the `--hidden` flag; this
//! file decides when to turn it on (once, on a release build's first launch) and gives the Settings toggle
//! its two commands. The renderer never gets the plugin's own JS API or an `autostart:*`
//! capability: the toggle reads the plugin's real state each time and stores nothing.

use std::path::Path;

use tauri::{AppHandle, Manager};
use tauri_plugin_autostart::ManagerExt;

const MARKER: &str = "desktop-first-run";

/// What the launch does about start-at-login, given the marker and (once tried) its write.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum FirstRunPlan {
    /// Not the first launch, or the marker could not be written: leave start-at-login as is.
    Nothing,
    /// The first launch: write the marker, then ask again with the write's outcome.
    Mark,
    /// The marker is on disk: turn start-at-login on.
    MarkThenEnable,
}

/// A launch with no marker file is the first one. The marker is written first and
/// start-at-login is enabled only once it is on disk: a marker that cannot be written would
/// otherwise re-enable it on every launch and undo an owner's later "off".
pub fn first_run_plan(marker_exists: bool, write_ok: Option<bool>) -> FirstRunPlan {
    match (marker_exists, write_ok) {
        (true, _) | (false, Some(false)) => FirstRunPlan::Nothing,
        (false, None) => FirstRunPlan::Mark,
        (false, Some(true)) => FirstRunPlan::MarkThenEnable,
    }
}

fn write_marker(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    std::fs::write(dir.join(MARKER), b"")
}

pub fn first_run(app: &AppHandle) {
    // A dev build would register `target/debug` as the login item and write the marker the
    // installed app shares.
    if cfg!(debug_assertions) {
        log::info!("autostart: dev build; first-run start-at-login skipped");
        return;
    }
    let Ok(dir) = app.path().app_config_dir() else {
        log::warn!("autostart: no app config dir; start-at-login left unchanged");
        return;
    };
    let marker_exists = dir.join(MARKER).exists();
    if first_run_plan(marker_exists, None) != FirstRunPlan::Mark {
        return;
    }
    let marked = write_marker(&dir);
    if let Err(err) = &marked {
        log::warn!("autostart: writing the first-run marker failed: {err}");
    }
    if first_run_plan(marker_exists, Some(marked.is_ok())) == FirstRunPlan::MarkThenEnable {
        if let Err(err) = app.autolaunch().enable() {
            // The marker stays, so the toggle shows the real (off) state.
            log::warn!("autostart: enabling start-at-login failed: {err}");
        }
    }
}

#[tauri::command]
pub fn autostart_get(app: AppHandle) -> Result<bool, String> {
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn autostart_set(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let manager = app.autolaunch();
    if enabled {
        manager.enable()
    } else {
        manager.disable()
    }
    .map_err(|e| e.to_string())?;
    manager.is_enabled().map_err(|e| e.to_string())
}

#[cfg(test)]
#[path = "autostart_tests.rs"]
mod tests;
