//! Pure decisions for the desktop app's self-update (Phase 9 slice 4a): which update channel this
//! install is on, the version and record checks, and the guard on an install request. The side
//! effects (the updater plugin, the gateway stop, the restart) live in `desktop_update_run.rs`.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::cli_link::Location;
use crate::gateway_endpoint::Os;

/// Where updates for this install come from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpdateChannel {
    /// The app updates itself through `tauri-plugin-updater`.
    Managed,
    /// A `.deb` (`apt`) or `.rpm` (`yum`) install: the package manager updates it, and the plugin
    /// must never run (it would `pkexec dpkg`/`rpm` the update itself).
    PackageManager(PackageManager),
    /// No self-update here, with the reason shown to the owner.
    Unsupported(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageManager {
    Apt,
    Yum,
}

impl UpdateChannel {
    /// The name the renderer receives.
    pub fn name(&self) -> &'static str {
        match self {
            UpdateChannel::Managed => "managed",
            UpdateChannel::PackageManager(PackageManager::Apt) => "apt",
            UpdateChannel::PackageManager(PackageManager::Yum) => "yum",
            UpdateChannel::Unsupported(_) => "unsupported",
        }
    }

    pub fn reason(&self) -> Option<&'static str> {
        match self {
            UpdateChannel::Unsupported(r) => Some(r),
            _ => None,
        }
    }
}

pub const DEV_BUILD: &str = "this is a development build";
pub const NOT_APPIMAGE: &str = "this copy is not running from the AppImage";
pub const NOT_IN_APPLICATIONS: &str = "move Nimbus to the Applications folder to get updates";

/// The channel of this install. `marker` is the content of the bundle's `nimbus-channel` file
/// (slice 3c: `apt` in the `.deb`, `yum` in the `.rpm`, `desktop` everywhere else), `appimage`
/// whether `$APPIMAGE` is set, `mac_location` where the macOS bundle runs from (slice 3d's
/// classification): the disk image is read-only, and a translocated or stray copy is not the one
/// the owner keeps, so only an installed bundle updates itself.
pub fn update_channel(
    marker: Option<&str>,
    os: Os,
    appimage: bool,
    mac_location: Option<Location>,
    release_build: bool,
) -> UpdateChannel {
    if !release_build {
        return UpdateChannel::Unsupported(DEV_BUILD);
    }
    match marker.map(str::trim) {
        Some("apt") => return UpdateChannel::PackageManager(PackageManager::Apt),
        Some("yum") => return UpdateChannel::PackageManager(PackageManager::Yum),
        _ => {}
    }
    if os == Os::Linux && !appimage {
        return UpdateChannel::Unsupported(NOT_APPIMAGE);
    }
    if os == Os::Mac && mac_location != Some(Location::Installed) {
        return UpdateChannel::Unsupported(NOT_IN_APPLICATIONS);
    }
    UpdateChannel::Managed
}

/// A stable release version, `MAJOR.MINOR.PATCH` with no prerelease or build part and no leading
/// zeros: the only shape the rollback record may name (spec D5: `^\d+\.\d+\.\d+$`, the tag
/// `v<version>` must exist as a stable release).
pub fn valid_version(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|p| {
            !p.is_empty()
                && p.len() <= 9
                && p.bytes().all(|b| b.is_ascii_digit())
                && (p.len() == 1 || !p.starts_with('0'))
        })
}

/// Whether the manifest's version may be offered: a stable release newer than the running one.
/// The plugin's own comparison (`>`) would offer `12.5.0-rc.1` over `12.4.0`; this is its
/// `version_comparator`, so a prerelease is never downloaded.
pub fn offerable(current: &str, candidate: &str) -> bool {
    valid_version(current)
        && valid_version(candidate)
        && compare(candidate, current) == std::cmp::Ordering::Greater
}

/// The file beside `gateway.json` that records updates: the rollback record (the version being
/// left, the only version slice 4c's rollback may install) and the last failed attempt.
pub const STATE_FILE: &str = "update-state.json";

pub fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join(STATE_FILE)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackRecord {
    pub previous_version: String,
    pub target_version: String,
    /// Seconds since the Unix epoch.
    pub started_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastError {
    pub target_version: String,
    pub message: String,
    pub at: u64,
    /// `"rollback"` for a failed rollback (slice 4c-2b); absent for an update.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollback: Option<RollbackRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<LastError>,
    /// Fields this build does not know (slice 4c's migration record): kept when a failed attempt
    /// restores the state it found.
    #[serde(flatten)]
    pub other: serde_json::Map<String, serde_json::Value>,
}

/// The rollback record written before the gateway is stopped. Refuses a version that is not a
/// stable release, and an update that is not newer than the running version.
pub fn record_for(previous: &str, target: &str, now: u64) -> Result<RollbackRecord, String> {
    if !valid_version(previous) {
        return Err(format!(
            "the running version {previous:?} is not a release version"
        ));
    }
    if !valid_version(target) {
        return Err(format!(
            "the update's version {target:?} is not a release version"
        ));
    }
    if compare(target, previous) != std::cmp::Ordering::Greater {
        return Err(format!(
            "the update's version {target} is not newer than {previous}"
        ));
    }
    Ok(RollbackRecord {
        previous_version: previous.to_string(),
        target_version: target.to_string(),
        started_at: now,
    })
}

/// Orders two versions that passed [`valid_version`].
fn compare(a: &str, b: &str) -> std::cmp::Ordering {
    let nums = |v: &str| -> Vec<u64> { v.split('.').map(|p| p.parse().unwrap_or(0)).collect() };
    nums(a).cmp(&nums(b))
}

/// The state an install starts from: only the new rollback record. Whatever the previous update
/// left (its record, its error, 4c's fields) describes a version this one replaces.
pub fn state_before_install(record: RollbackRecord) -> UpdateState {
    UpdateState {
        rollback: Some(record),
        ..UpdateState::default()
    }
}

/// The state after a failed attempt: everything as it was before the attempt (the app still runs
/// the version that state describes), plus the error, kept short.
pub fn state_after_failure(
    prior: Option<UpdateState>,
    target: &str,
    err: &str,
    now: u64,
) -> UpdateState {
    let mut message: String = err.chars().take(500).collect();
    if message.is_empty() {
        message = "unknown error".to_string();
    }
    UpdateState {
        last_error: Some(LastError {
            target_version: target.to_string(),
            message,
            at: now,
            kind: None,
        }),
        ..prior.unwrap_or_default()
    }
}

/// Parses the state file; anything unreadable is treated as no state.
pub fn parse_state(text: &str) -> Option<UpdateState> {
    serde_json::from_str(text).ok()
}

/// Whole percent of a download, when the size is known.
pub fn progress_percent(done: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|t| *t > 0)?;
    let pct = u128::from(done.min(total)) * 100 / u128::from(total);
    Some(pct as u8)
}

/// Why an install request is refused, before anything is downloaded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallRefusal {
    NotManaged(&'static str),
    NoPendingUpdate,
    InFlight,
}

impl InstallRefusal {
    pub fn message(&self) -> String {
        match self {
            InstallRefusal::NotManaged(why) => {
                format!("this install does not update itself: {why}")
            }
            InstallRefusal::NoPendingUpdate => {
                "no update is waiting; check for updates first".to_string()
            }
            InstallRefusal::InFlight => "an update is already being installed".to_string(),
        }
    }
}

/// The guard on `desktop_update_install`.
pub fn install_guard(
    channel: &UpdateChannel,
    pending: bool,
    in_flight: bool,
) -> Result<(), InstallRefusal> {
    match channel {
        UpdateChannel::Managed => {}
        UpdateChannel::PackageManager(_) => {
            return Err(InstallRefusal::NotManaged(
                "it is managed by the package manager",
            ))
        }
        UpdateChannel::Unsupported(r) => return Err(InstallRefusal::NotManaged(r)),
    }
    if in_flight {
        return Err(InstallRefusal::InFlight);
    }
    if !pending {
        return Err(InstallRefusal::NoPendingUpdate);
    }
    Ok(())
}

#[cfg(test)]
#[path = "desktop_update_tests.rs"]
mod tests;
