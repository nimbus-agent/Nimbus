//! Phase 9 slice 4c-2b: rolling the desktop app back to the version an update left. The decisions
//! only; `desktop_rollback_run.rs` runs them and `desktop_rollback_db.rs` moves the index.
//!
//! The target comes only from the local rollback record (`update-state.json`, written by
//! `desktop_update_run.rs` before every install), never from a server. The index is restored from
//! the pre-migration backup the new gateway recorded before its first schema step
//! (`packages/gateway/src/updater/desktop-migration-record.ts`), because an older gateway refuses a
//! newer index (slice 3a).

use serde::{Deserialize, Serialize};

use crate::desktop_update::{valid_version, UpdateChannel, UpdateState};
use crate::gateway_endpoint::Os;
use crate::supervisor_run::GatewayHealth;

/// The first release whose Windows installer accepts `/NIMBUSROLLBACK`. A Windows rollback runs
/// the PREVIOUS release's installer, so an older one refuses the downgrade (Tauri's
/// `allowDowngrades: false` and `NimbusGuiInit`). macOS and the AppImage have no such floor.
pub const FIRST_WINDOWS_ROLLBACK: &str = "12.5.0";

/// The release a rollback installs from: that tag's own manifest, never `latest`.
pub fn rollback_manifest_url(previous: &str) -> String {
    format!(
        "https://github.com/nimbus-agent/Nimbus/releases/download/v{previous}/desktop-latest.json"
    )
}

/// The gateway's record of the migration this version ran (`migration` in the state file).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationRecord {
    pub for_version: String,
    pub from_schema: u64,
    /// The backup's file name in `<dataDir>/backups`; null for a version-0 index (no backup).
    pub backup: Option<String>,
    pub at: String,
}

/// A rollback under way: written after the gateway stopped and before the index moves, so the
/// next start can finish or undo it (Windows never returns from the installer).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollingBack {
    pub from: String,
    pub to: String,
    pub at: u64,
    /// The folder in the data directory holding the index files moved aside; None when the
    /// rollback moved nothing (no migration to undo).
    pub aside: Option<String>,
}

/// What a rollback does to the index.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum IndexPlan {
    /// The new version changed no schema: the index stays.
    Keep,
    /// Restore this backup (a file name in `<dataDir>/backups`).
    #[serde(rename_all = "camelCase")]
    Restore { backup: String, recorded_at: String },
    /// The new version built a fresh index (it had none): move it aside, the older gateway builds
    /// its own.
    #[serde(rename_all = "camelCase")]
    Fresh { recorded_at: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackOffer {
    pub previous_version: String,
    pub index: IndexPlan,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    NotManaged,
    NoRecord,
    NotThisVersion,
    BadPrevious,
    WindowsFloor(String),
    Busy,
    GatewayNotRunning,
    BackupMissing(String),
    BadMigrationRecord,
}

impl Refusal {
    pub fn message(&self) -> String {
        match self {
            Refusal::NotManaged => "this install does not update itself".into(),
            Refusal::NoRecord => "no update to roll back".into(),
            Refusal::NotThisVersion => {
                "the last update was not to the version that is running".into()
            }
            Refusal::BadPrevious => "the recorded previous version is not a release".into(),
            Refusal::WindowsFloor(v) => format!(
                "Nimbus {v}'s Windows installer cannot roll back; install it from the releases page"
            ),
            Refusal::Busy => "an update or a rollback is already under way".into(),
            Refusal::GatewayNotRunning => {
                "the gateway is not running under the app; wait for it to start".into()
            }
            Refusal::BackupMissing(why) => format!("the index backup cannot be used: {why}"),
            Refusal::BadMigrationRecord => "the gateway's migration record is unreadable".into(),
        }
    }
}

/// Whether a backup file can be restored, as the effects module found it on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackupCheck {
    Usable,
    Unusable(String),
}

/// A backup name exactly as the gateway writes it: `pre-migration-<v>-<ms>-<uuid>.db.gz`, one path
/// component, no traversal.
pub fn valid_backup_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("pre-migration-") else {
        return false;
    };
    let Some(rest) = rest.strip_suffix(".db.gz") else {
        return false;
    };
    let mut parts = rest.splitn(3, '-');
    let (Some(v), Some(ms), Some(uuid)) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    digits(v)
        && digits(ms)
        && !uuid.is_empty()
        && uuid.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// The gateway's migration record, when there is one. `Err` when the field exists but is not one.
pub fn migration_of(state: &UpdateState) -> Result<Option<MigrationRecord>, ()> {
    match state.other.get("migration") {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(v) => serde_json::from_value(v.clone()).map(Some).map_err(|_| ()),
    }
}

pub fn rolling_back_of(state: &UpdateState) -> Option<RollingBack> {
    serde_json::from_value(state.other.get("rollingBack")?.clone()).ok()
}

/// `verified: { version, at }` names `running`: its gateway once stayed up for `STABLE_AFTER`
/// under this app, so it is no longer a newly installed version (slice 4c-3).
pub fn verified_for(state: &UpdateState, running: &str) -> bool {
    state
        .other
        .get("verified")
        .and_then(|v| v.get("version"))
        .and_then(|v| v.as_str())
        == Some(running)
}

/// The state with `running` verified (`at` in Unix seconds), every other field kept; `None` when
/// there is nothing to record (no update to `running`, already verified, or a rollback under way).
pub fn state_verified(prior: &UpdateState, running: &str, now: u64) -> Option<UpdateState> {
    let record = prior.rollback.as_ref()?;
    if record.target_version != running
        || verified_for(prior, running)
        || prior.other.contains_key("rollingBack")
    {
        return None;
    }
    let mut next = prior.clone();
    next.other.insert(
        "verified".into(),
        serde_json::json!({ "version": running, "at": now }),
    );
    Some(next)
}

/// Orders two versions that passed [`valid_version`].
fn older(a: &str, b: &str) -> bool {
    let nums = |v: &str| -> Vec<u64> { v.split('.').map(|p| p.parse().unwrap_or(0)).collect() };
    nums(a) < nums(b)
}

/// The rollback the app may offer, or why not. Checked again by prepare and by confirm.
pub struct OfferInput<'a> {
    pub channel: &'a UpdateChannel,
    pub state: Option<&'a UpdateState>,
    pub running: &'a str,
    pub os: Os,
    pub busy: bool,
    /// `Own` offers it (slice 4c-2b); `Failing` offers it until this version is verified (4c-3).
    pub gateway: GatewayHealth,
}

pub fn rollback_offer(
    input: &OfferInput<'_>,
    check_backup: impl Fn(&str) -> BackupCheck,
) -> Result<RollbackOffer, Refusal> {
    if *input.channel != UpdateChannel::Managed {
        return Err(Refusal::NotManaged);
    }
    let state = input.state.ok_or(Refusal::NoRecord)?;
    let record = state.rollback.as_ref().ok_or(Refusal::NoRecord)?;
    if record.target_version != input.running {
        return Err(Refusal::NotThisVersion);
    }
    let previous = &record.previous_version;
    if !valid_version(previous) || !valid_version(input.running) || !older(previous, input.running)
    {
        return Err(Refusal::BadPrevious);
    }
    if input.os == Os::Windows && older(previous, FIRST_WINDOWS_ROLLBACK) {
        return Err(Refusal::WindowsFloor(previous.clone()));
    }
    if input.busy {
        return Err(Refusal::Busy);
    }
    match input.gateway {
        GatewayHealth::Own => {}
        GatewayHealth::Failing if !verified_for(state, input.running) => {}
        GatewayHealth::Failing | GatewayHealth::Other => return Err(Refusal::GatewayNotRunning),
    }
    let migration = migration_of(state).map_err(|()| Refusal::BadMigrationRecord)?;
    let index = match migration {
        // A record from an earlier update (the app clears it at each install, so only a hand edit).
        Some(m) if m.for_version != input.running => return Err(Refusal::BadMigrationRecord),
        None => IndexPlan::Keep,
        Some(MigrationRecord {
            backup: None, at, ..
        }) => IndexPlan::Fresh { recorded_at: at },
        Some(MigrationRecord {
            backup: Some(name),
            at,
            ..
        }) => {
            if !valid_backup_name(&name) {
                return Err(Refusal::BackupMissing(
                    "its name is not a Nimbus backup".into(),
                ));
            }
            if let BackupCheck::Unusable(why) = check_backup(&name) {
                return Err(Refusal::BackupMissing(why));
            }
            IndexPlan::Restore {
                backup: name,
                recorded_at: at,
            }
        }
    };
    Ok(RollbackOffer {
        previous_version: previous.clone(),
        index,
    })
}

/// The rollback's `version_comparator`: exactly the recorded previous version, and only downward.
pub fn accepts_rollback(current: &str, release: &str, previous: &str) -> bool {
    release == previous
        && valid_version(previous)
        && valid_version(current)
        && older(previous, current)
}

/// The aside folder's name in the data directory.
pub fn aside_folder(from: &str, ms: u128) -> String {
    format!("rollback-{from}-{ms}")
}

/// The state while the rollback runs: the record and the migration stay (a failed rollback is
/// offered again), plus what the next start needs to finish or undo it.
pub fn state_rolling_back(prior: &UpdateState, rolling: RollingBack) -> UpdateState {
    let mut next = prior.clone();
    next.last_error = None;
    next.other.insert(
        "rollingBack".into(),
        serde_json::to_value(rolling).unwrap_or(serde_json::Value::Null),
    );
    next
}

/// What the next start does with a rollback it finds under way.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StartupAction {
    None,
    /// The rollback installed: record it, offer nothing more.
    Finished(RollingBack),
    /// The installer never ran or aborted (this is still the version rolled back from): put the
    /// index back and say so.
    Undo(RollingBack),
    /// A rollback record for a version that is neither end: leave the files, drop the marker.
    Stale(RollingBack),
}

pub fn startup_action(state: Option<&UpdateState>, running: &str) -> StartupAction {
    let Some(rolling) = state.and_then(rolling_back_of) else {
        return StartupAction::None;
    };
    if rolling.to == running {
        StartupAction::Finished(rolling)
    } else if rolling.from == running {
        StartupAction::Undo(rolling)
    } else {
        StartupAction::Stale(rolling)
    }
}

/// The state once a rollback finished: no record (the version left is gone), what happened, and
/// the folder holding the newer index (kept: the owner deletes it).
pub fn state_rolled_back(rolling: &RollingBack, now: u64) -> UpdateState {
    let mut next = UpdateState::default();
    next.other.insert(
        "rolledBack".into(),
        serde_json::json!({
            "from": rolling.from,
            "to": rolling.to,
            "at": now,
            "aside": rolling.aside,
        }),
    );
    next
}

/// The state after a rollback that did not happen: as before it, with the error, kind rollback.
pub fn state_rollback_failed(prior: &UpdateState, to: &str, err: &str, now: u64) -> UpdateState {
    let mut next = crate::desktop_update::state_after_failure(Some(prior.clone()), to, err, now);
    next.other.remove("rollingBack");
    if let Some(e) = next.last_error.as_mut() {
        e.kind = Some("rollback".into());
    }
    next
}

#[cfg(test)]
#[path = "desktop_rollback_tests.rs"]
mod tests;
