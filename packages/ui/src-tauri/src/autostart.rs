//! Start at login. The login-item plugin is added in `lib.rs` with the `--hidden` flag; this
//! file decides when to turn it on (once, on the first launch) and gives the Settings toggle
//! its two commands. The renderer never gets the plugin's own JS API or an `autostart:*`
//! capability: the toggle reads the plugin's real state each time and stores nothing.

use std::path::Path;

use tauri::{AppHandle, Manager};
use tauri_plugin_autostart::ManagerExt;

const MARKER: &str = "desktop-first-run";

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum FirstRun {
    EnableAndMark,
    Nothing,
}

/// A launch with no marker file is the first one: turn start-at-login on, then leave the
/// marker so an owner's later "off" is never undone.
pub fn first_run_action(marker_exists: bool) -> FirstRun {
    if marker_exists {
        FirstRun::Nothing
    } else {
        FirstRun::EnableAndMark
    }
}

fn write_marker(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    std::fs::write(dir.join(MARKER), b"")
}

pub fn first_run(app: &AppHandle) {
    let Ok(dir) = app.path().app_config_dir() else {
        log::warn!("autostart: no app config dir; start-at-login left unchanged");
        return;
    };
    if first_run_action(dir.join(MARKER).exists()) == FirstRun::Nothing {
        return;
    }
    // Mark first: if the marker cannot be written, enabling would be repeated on every launch
    // and undo an owner's "off".
    let marked = write_marker(&dir);
    if let Err(err) = &marked {
        log::warn!("autostart: writing the first-run marker failed: {err}");
    }
    if should_enable_after_mark(marked.is_ok()) {
        if let Err(err) = app.autolaunch().enable() {
            // The marker stays, so the toggle shows the real (off) state.
            log::warn!("autostart: enabling start-at-login failed: {err}");
        }
    }
}

/// Enable only once the marker is safely on disk.
pub fn should_enable_after_mark(marker_written: bool) -> bool {
    marker_written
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
