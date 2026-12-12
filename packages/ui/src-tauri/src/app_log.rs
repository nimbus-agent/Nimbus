//! The app's own log, in every build: `Nimbus.log` in the OS log folder (Windows
//! `%LOCALAPPDATA%\dev.nimbus.desktop\logs`, macOS `~/Library/Logs/dev.nimbus.desktop`, Linux
//! `~/.local/share/dev.nimbus.desktop/logs`). Until 12.7.2 only a debug build had one, so a
//! released app's warnings and errors (an update or rollback that failed, the supervisor giving
//! up, a refused socket folder) went nowhere.
//!
//! The app's own lines are kept from Info up, a dependency's from Warn up, so the file holds what
//! the app did and not the webview's chatter. No line carries a secret: the app never holds one
//! (the Vault is the gateway's, I62) and its messages name versions, paths and errors.

use log::LevelFilter;
use tauri::plugin::TauriPlugin;
use tauri::Runtime;
use tauri_plugin_log::{RotationStrategy, Target, TargetKind};

/// One file's size before it rotates.
pub const MAX_FILE_BYTES: u128 = 1_000_000;
/// The rotated files kept beside the current one.
pub const KEEP_FILES: usize = 3;

/// The module path every line of this crate starts with.
const OWN_TARGET: &str = "app_lib";

/// The lowest level kept for a line from `target` (a module path).
pub fn level_for(target: &str) -> LevelFilter {
    let own = target == OWN_TARGET || target.starts_with("app_lib::");
    if own {
        LevelFilter::Info
    } else {
        LevelFilter::Warn
    }
}

/// The log plugin. A debug build also writes to stdout, as it did before.
pub fn plugin<R: Runtime>(debug: bool) -> TauriPlugin<R> {
    let mut targets = vec![Target::new(TargetKind::LogDir { file_name: None })];
    if debug {
        targets.push(Target::new(TargetKind::Stdout));
    }
    tauri_plugin_log::Builder::new()
        .clear_targets()
        .targets(targets)
        .level(LevelFilter::Info)
        .filter(|meta| meta.level() <= level_for(meta.target()))
        .max_file_size(MAX_FILE_BYTES)
        .rotation_strategy(RotationStrategy::KeepSome(KEEP_FILES))
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_lines_are_kept_from_info() {
        assert_eq!(level_for("app_lib"), LevelFilter::Info);
        assert_eq!(level_for("app_lib::supervisor_run"), LevelFilter::Info);
    }

    #[test]
    fn dependency_lines_are_kept_from_warn() {
        for target in [
            "tao::platform_impl",
            "wry",
            "reqwest::connect",
            "app_library",
        ] {
            assert_eq!(level_for(target), LevelFilter::Warn, "{target}");
        }
    }
}
