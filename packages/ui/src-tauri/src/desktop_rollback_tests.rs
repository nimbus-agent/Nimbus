use super::*;
use crate::desktop_update::RollbackRecord;
use crate::supervisor_run::GatewayHealth;

const NAME: &str = "pre-migration-115-1765000000000-0a1b2c3d-4e5f-6789-abcd-ef0123456789.db.gz";

fn state(previous: &str, target: &str, migration: Option<serde_json::Value>) -> UpdateState {
    let mut s = UpdateState {
        rollback: Some(RollbackRecord {
            previous_version: previous.into(),
            target_version: target.into(),
            started_at: 1,
        }),
        ..UpdateState::default()
    };
    if let Some(m) = migration {
        s.other.insert("migration".into(), m);
    }
    s
}

fn migration(for_version: &str, backup: Option<&str>) -> serde_json::Value {
    serde_json::json!({ "forVersion": for_version, "fromSchema": 114, "backup": backup, "at": "t" })
}

fn offer_with(
    s: Option<&UpdateState>,
    os: Os,
    busy: bool,
    gateway_running: bool,
    check: BackupCheck,
) -> Result<RollbackOffer, Refusal> {
    let gateway = if gateway_running {
        GatewayHealth::Own
    } else {
        GatewayHealth::Other
    };
    offer_in(s, os, busy, gateway, check)
}

fn offer_in(
    s: Option<&UpdateState>,
    os: Os,
    busy: bool,
    gateway: GatewayHealth,
    check: BackupCheck,
) -> Result<RollbackOffer, Refusal> {
    let input = OfferInput {
        channel: &UpdateChannel::Managed,
        state: s,
        running: "12.6.0",
        os,
        busy,
        gateway,
    };
    rollback_offer(&input, |_| check.clone())
}

fn offer(s: &UpdateState) -> Result<RollbackOffer, Refusal> {
    offer_with(Some(s), Os::Linux, false, true, BackupCheck::Usable)
}

#[test]
fn backup_names_are_exactly_the_gateways() {
    assert!(valid_backup_name(NAME));
    for bad in [
        "pre-migration-115-1-.db.gz",
        "pre-migration-x-1-ab.db.gz",
        "pre-migration-115-1-ab.db",
        "../pre-migration-115-1-ab.db.gz",
        "pre-migration-115-1-ab/../x.db.gz",
        "pre-migration-115-1-ab\\x.db.gz",
        "nimbus.db.gz",
    ] {
        assert!(!valid_backup_name(bad), "{bad}");
    }
}

#[test]
fn the_manifest_is_the_previous_tags_own() {
    assert_eq!(
        rollback_manifest_url("12.5.0"),
        "https://github.com/nimbus-agent/Nimbus/releases/download/v12.5.0/desktop-latest.json"
    );
}

#[test]
fn no_migration_keeps_the_index() {
    let s = state("12.5.0", "12.6.0", None);
    assert_eq!(
        offer(&s),
        Ok(RollbackOffer {
            previous_version: "12.5.0".into(),
            index: IndexPlan::Keep
        })
    );
}

#[test]
fn a_migration_restores_its_backup() {
    let s = state("12.5.0", "12.6.0", Some(migration("12.6.0", Some(NAME))));
    assert_eq!(
        offer(&s).map(|o| o.index),
        Ok(IndexPlan::Restore {
            backup: NAME.into(),
            recorded_at: "t".into()
        })
    );
}

#[test]
fn a_fresh_index_moves_aside() {
    let s = state("12.5.0", "12.6.0", Some(migration("12.6.0", None)));
    assert_eq!(
        offer(&s).map(|o| o.index),
        Ok(IndexPlan::Fresh {
            recorded_at: "t".into()
        })
    );
}

#[test]
fn refusals() {
    let s = state("12.5.0", "12.6.0", None);
    let pm = UpdateChannel::PackageManager(crate::desktop_update::PackageManager::Apt);
    let input = OfferInput {
        channel: &pm,
        state: Some(&s),
        running: "12.6.0",
        os: Os::Linux,
        busy: false,
        gateway: GatewayHealth::Own,
    };
    assert_eq!(
        rollback_offer(&input, |_| BackupCheck::Usable),
        Err(Refusal::NotManaged)
    );
    let ok = BackupCheck::Usable;
    assert_eq!(
        offer_with(None, Os::Linux, false, true, ok.clone()),
        Err(Refusal::NoRecord)
    );
    assert_eq!(
        offer(&state("12.5.0", "12.7.0", None)),
        Err(Refusal::NotThisVersion)
    );
    assert_eq!(
        offer(&state("12.6.0", "12.6.0", None)),
        Err(Refusal::BadPrevious)
    );
    assert_eq!(
        offer(&state("12.5.0-rc.1", "12.6.0", None)),
        Err(Refusal::BadPrevious)
    );
    assert_eq!(
        offer_with(Some(&s), Os::Linux, true, true, ok.clone()),
        Err(Refusal::Busy)
    );
    assert_eq!(
        offer_with(Some(&s), Os::Linux, false, false, ok),
        Err(Refusal::GatewayNotRunning)
    );
}

#[test]
fn windows_needs_a_previous_installer_that_knows_the_flag() {
    let old = state("12.4.0", "12.6.0", None);
    assert_eq!(
        offer_with(Some(&old), Os::Windows, false, true, BackupCheck::Usable),
        Err(Refusal::WindowsFloor("12.4.0".into()))
    );
    assert!(offer_with(Some(&old), Os::Mac, false, true, BackupCheck::Usable).is_ok());
    let floor = state(FIRST_WINDOWS_ROLLBACK, "12.6.0", None);
    assert!(offer_with(Some(&floor), Os::Windows, false, true, BackupCheck::Usable).is_ok());
}

#[test]
fn a_bad_or_missing_backup_refuses() {
    let gone = BackupCheck::Unusable("it has been removed".into());
    let s = state("12.5.0", "12.6.0", Some(migration("12.6.0", Some(NAME))));
    assert_eq!(
        offer_with(Some(&s), Os::Linux, false, true, gone),
        Err(Refusal::BackupMissing("it has been removed".into()))
    );
    let named = state(
        "12.5.0",
        "12.6.0",
        Some(migration("12.6.0", Some("../nimbus.db.gz"))),
    );
    assert!(matches!(offer(&named), Err(Refusal::BackupMissing(_))));
    let other_version = state("12.5.0", "12.6.0", Some(migration("12.5.0", Some(NAME))));
    assert_eq!(offer(&other_version), Err(Refusal::BadMigrationRecord));
    let garbled = state("12.5.0", "12.6.0", Some(serde_json::json!({ "ran": true })));
    assert_eq!(offer(&garbled), Err(Refusal::BadMigrationRecord));
}

#[test]
fn the_comparator_accepts_only_the_recorded_previous_version_downward() {
    assert!(accepts_rollback("12.6.0", "12.5.0", "12.5.0"));
    assert!(!accepts_rollback("12.6.0", "12.4.0", "12.5.0"));
    assert!(!accepts_rollback("12.6.0", "12.7.0", "12.7.0"));
    assert!(!accepts_rollback("12.6.0", "12.6.0", "12.6.0"));
    assert!(!accepts_rollback("12.6.0", "12.5.0-rc.1", "12.5.0-rc.1"));
}

fn rolling(aside: Option<&str>) -> RollingBack {
    RollingBack {
        from: "12.6.0".into(),
        to: "12.5.0".into(),
        at: 5,
        aside: aside.map(Into::into),
    }
}

#[test]
fn the_state_while_rolling_back_keeps_the_record_and_migration() {
    let prior = state("12.5.0", "12.6.0", Some(migration("12.6.0", Some(NAME))));
    let next = state_rolling_back(&prior, rolling(Some("rollback-12.6.0-9")));
    assert_eq!(next.rollback, prior.rollback);
    assert_eq!(migration_of(&next), migration_of(&prior));
    assert_eq!(
        rolling_back_of(&next),
        Some(rolling(Some("rollback-12.6.0-9")))
    );
}

#[test]
fn start_up_finishes_undoes_or_drops_a_rollback() {
    let s = state_rolling_back(&state("12.5.0", "12.6.0", None), rolling(None));
    assert_eq!(
        startup_action(Some(&s), "12.5.0"),
        StartupAction::Finished(rolling(None))
    );
    assert_eq!(
        startup_action(Some(&s), "12.6.0"),
        StartupAction::Undo(rolling(None))
    );
    assert_eq!(
        startup_action(Some(&s), "13.0.0"),
        StartupAction::Stale(rolling(None))
    );
    assert_eq!(
        startup_action(Some(&state("12.5.0", "12.6.0", None)), "12.6.0"),
        StartupAction::None
    );
    assert_eq!(startup_action(None, "12.6.0"), StartupAction::None);
}

#[test]
fn a_finished_rollback_leaves_no_record_to_roll_back() {
    let done = state_rolled_back(&rolling(Some("rollback-12.6.0-9")), 7);
    assert_eq!(done.rollback, None);
    assert_eq!(
        done.other.get("rolledBack"),
        Some(&serde_json::json!({
            "from": "12.6.0", "to": "12.5.0", "at": 7, "aside": "rollback-12.6.0-9"
        }))
    );
}

#[test]
fn a_failed_rollback_restores_the_state_with_a_rollback_error() {
    let prior = state("12.5.0", "12.6.0", Some(migration("12.6.0", Some(NAME))));
    let during = state_rolling_back(&prior, rolling(None));
    let failed = state_rollback_failed(&during, "12.5.0", "disk full", 9);
    assert_eq!(failed.rollback, prior.rollback);
    assert_eq!(migration_of(&failed), migration_of(&prior));
    assert_eq!(rolling_back_of(&failed), None);
    let e = failed.last_error.expect("an error");
    assert_eq!(e.kind.as_deref(), Some("rollback"));
    assert_eq!(e.message, "disk full");
    assert_eq!(e.target_version, "12.5.0");
}

#[test]
fn aside_folders_name_the_version_left() {
    assert_eq!(aside_folder("12.6.0", 42), "rollback-12.6.0-42");
}

#[test]
fn a_failing_gateway_is_offered_until_the_version_is_verified() {
    let s = state("12.5.0", "12.6.0", None);
    let failing = |s: &UpdateState| {
        offer_in(
            Some(s),
            Os::Linux,
            false,
            GatewayHealth::Failing,
            BackupCheck::Usable,
        )
    };
    assert_eq!(failing(&s), offer(&s));
    assert!(failing(&s).is_ok());
    let verified = state_verified(&s, "12.6.0", 9).expect("recorded");
    assert!(verified_for(&verified, "12.6.0"));
    assert_eq!(failing(&verified), Err(Refusal::GatewayNotRunning));
    // A running gateway is still offered after it was verified (Settings, slice 4c-2b).
    assert!(offer(&verified).is_ok());
}

#[test]
fn verified_is_recorded_once_and_only_for_the_update_target() {
    let s = state("12.5.0", "12.6.0", Some(migration("12.6.0", Some(NAME))));
    let v = state_verified(&s, "12.6.0", 9).expect("recorded");
    assert_eq!(v.rollback, s.rollback);
    assert_eq!(v.other.get("migration"), s.other.get("migration"));
    assert_eq!(
        v.other["verified"],
        serde_json::json!({ "version": "12.6.0", "at": 9 })
    );
    assert_eq!(state_verified(&v, "12.6.0", 10), None);
    assert_eq!(state_verified(&s, "12.7.0", 9), None);
    assert_eq!(state_verified(&UpdateState::default(), "12.6.0", 9), None);
    let mut rolling = s.clone();
    rolling.other.insert(
        "rollingBack".into(),
        serde_json::json!({ "from": "12.6.0" }),
    );
    assert_eq!(state_verified(&rolling, "12.6.0", 9), None);
    // An earlier version's mark does not count for this one.
    let mut old = s.clone();
    old.other.insert(
        "verified".into(),
        serde_json::json!({ "version": "12.5.0", "at": 1 }),
    );
    assert!(!verified_for(&old, "12.6.0"));
}
