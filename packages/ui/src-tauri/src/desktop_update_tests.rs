use super::*;
use crate::cli_link::Location;
use std::path::Path;

#[test]
fn development_builds_never_update() {
    for os in [Os::Windows, Os::Mac, Os::Linux] {
        for marker in [None, Some("desktop"), Some("apt"), Some("yum")] {
            assert_eq!(
                update_channel(marker, os, true, Some(Location::Installed), false),
                UpdateChannel::Unsupported(DEV_BUILD)
            );
        }
    }
}

#[test]
fn deb_and_rpm_markers_defer_to_the_package_manager() {
    assert_eq!(
        update_channel(Some("apt\n"), Os::Linux, false, None, true),
        UpdateChannel::PackageManager(PackageManager::Apt)
    );
    assert_eq!(
        update_channel(Some("yum"), Os::Linux, false, None, true),
        UpdateChannel::PackageManager(PackageManager::Yum)
    );
    // Even with $APPIMAGE set (an inherited environment), the package marker wins.
    assert_eq!(
        update_channel(Some("apt"), Os::Linux, true, None, true),
        UpdateChannel::PackageManager(PackageManager::Apt)
    );
}

#[test]
fn linux_updates_only_from_the_appimage() {
    assert_eq!(
        update_channel(Some("desktop"), Os::Linux, true, None, true),
        UpdateChannel::Managed
    );
    assert_eq!(
        update_channel(Some("desktop"), Os::Linux, false, None, true),
        UpdateChannel::Unsupported(NOT_APPIMAGE)
    );
    assert_eq!(
        update_channel(None, Os::Linux, false, Some(Location::Installed), true),
        UpdateChannel::Unsupported(NOT_APPIMAGE)
    );
}

#[test]
fn windows_and_mac_release_builds_are_managed() {
    for os in [Os::Windows, Os::Mac] {
        for marker in [None, Some("desktop"), Some("garbage")] {
            assert_eq!(
                update_channel(marker, os, false, Some(Location::Installed), true),
                UpdateChannel::Managed
            );
        }
    }
}

#[test]
fn channel_names_and_reasons() {
    assert_eq!(UpdateChannel::Managed.name(), "managed");
    assert_eq!(
        UpdateChannel::PackageManager(PackageManager::Apt).name(),
        "apt"
    );
    assert_eq!(
        UpdateChannel::PackageManager(PackageManager::Yum).name(),
        "yum"
    );
    assert_eq!(UpdateChannel::Unsupported(DEV_BUILD).name(), "unsupported");
    assert_eq!(
        UpdateChannel::Unsupported(DEV_BUILD).reason(),
        Some(DEV_BUILD)
    );
    assert_eq!(UpdateChannel::Managed.reason(), None);
}

#[test]
fn only_stable_release_versions_are_valid() {
    for ok in ["0.0.0", "12.4.0", "1.10.100", "999999999.0.1"] {
        assert!(valid_version(ok), "{ok}");
    }
    for bad in [
        "",
        "12",
        "12.4",
        "12.4.0.1",
        "v12.4.0",
        "12.4.0-rc.1",
        "12.4.0+b",
        "01.2.3",
        "1.02.3",
        "1..3",
        " 1.2.3",
        "1.2.3\n",
        "1.2.x",
        "1234567890.0.0",
        "../1.2",
    ] {
        assert!(!valid_version(bad), "{bad:?}");
    }
}

#[test]
fn mac_updates_only_from_the_applications_folder() {
    for loc in [
        None,
        Some(Location::DiskImage),
        Some(Location::Translocated),
        Some(Location::Elsewhere),
        Some(Location::NotABundle),
    ] {
        assert_eq!(
            update_channel(Some("desktop"), Os::Mac, false, loc, true),
            UpdateChannel::Unsupported(NOT_IN_APPLICATIONS),
            "{loc:?}"
        );
    }
    // The location matters only on macOS.
    assert_eq!(
        update_channel(None, Os::Windows, false, None, true),
        UpdateChannel::Managed
    );
}

#[test]
fn only_newer_stable_releases_are_offered() {
    assert!(offerable("12.4.0", "12.5.0"));
    assert!(offerable("12.9.0", "12.10.0"));
    assert!(!offerable("12.4.0", "12.4.0"));
    assert!(!offerable("12.5.0", "12.4.0"));
    assert!(!offerable("12.4.0", "12.5.0-rc.1"));
    assert!(!offerable("12.4.0", "12.5.0+build"));
    assert!(!offerable("12.4.0-rc.1", "12.5.0"));
}

#[test]
fn the_record_names_the_version_being_left() {
    let r = record_for("12.4.0", "12.5.0", 1_800_000_000).expect("test value");
    assert_eq!(r.previous_version, "12.4.0");
    assert_eq!(r.target_version, "12.5.0");
    assert_eq!(r.started_at, 1_800_000_000);
}

#[test]
fn the_record_refuses_bad_versions_and_non_upgrades() {
    assert!(record_for("12.4.0-rc.1", "12.5.0", 0).is_err());
    assert!(record_for("12.4.0", "v12.5.0", 0).is_err());
    assert!(record_for("12.4.0", "12.4.0", 0).is_err());
    assert!(record_for("12.10.0", "12.9.0", 0).is_err());
    // Numeric, not lexical, order.
    assert!(record_for("12.9.0", "12.10.0", 0).is_ok());
}

#[test]
fn an_install_starts_from_only_the_new_record() {
    let s = state_before_install(record_for("1.2.3", "1.3.0", 5).expect("test value"));
    let text = serde_json::to_string(&s).expect("test value");
    assert_eq!(
        text,
        r#"{"rollback":{"previousVersion":"1.2.3","targetVersion":"1.3.0","startedAt":5}}"#
    );
    assert_eq!(parse_state(&text), Some(s));
}

/// Review finding 3: a failed 1.3.0 -> 1.4.0 attempt keeps the 1.2.3 rollback record (and 4c's
/// fields), and adds the error.
#[test]
fn a_failed_attempt_restores_the_state_it_found() {
    let prior = parse_state(
        r#"{"rollback":{"previousVersion":"1.2.3","targetVersion":"1.3.0","startedAt":5},"migration":{"ran":true}}"#,
    )
    .expect("test value");
    let after = state_after_failure(Some(prior.clone()), "1.4.0", "disk full", 9);
    assert_eq!(after.rollback, prior.rollback);
    assert_eq!(after.other.get("migration"), prior.other.get("migration"));
    assert_eq!(
        after.last_error,
        Some(LastError {
            target_version: "1.4.0".into(),
            message: "disk full".into(),
            at: 9,
            kind: None,
        })
    );
    let text = serde_json::to_string(&after).expect("test value");
    assert!(text.contains(r#""migration":{"ran":true}"#), "{text}");
    assert!(
        text.contains(r#""lastError":{"targetVersion":"1.4.0""#),
        "{text}"
    );
}

#[test]
fn a_failed_first_attempt_records_only_the_error() {
    let after = state_after_failure(None, "1.4.0", "", 9);
    assert_eq!(after.rollback, None);
    assert_eq!(
        after.last_error.expect("test value").message,
        "unknown error"
    );
}

#[test]
fn errors_are_bounded() {
    let long = "x".repeat(2_000);
    let after = state_after_failure(None, "1.4.0", &long, 9);
    assert_eq!(after.last_error.expect("test value").message.len(), 500);
}

#[test]
fn unreadable_state_is_no_state() {
    assert_eq!(parse_state(""), None);
    assert_eq!(parse_state("not json"), None);
    assert_eq!(parse_state(r#"{"rollback":{"previousVersion":1}}"#), None);
    assert_eq!(parse_state("{}"), Some(UpdateState::default()));
}

#[test]
fn the_state_lives_beside_gateway_json() {
    assert_eq!(
        state_path(Path::new("data")),
        Path::new("data").join("update-state.json")
    );
}

#[test]
fn progress_needs_a_known_size() {
    assert_eq!(progress_percent(50, Some(200)), Some(25));
    assert_eq!(progress_percent(300, Some(200)), Some(100));
    assert_eq!(progress_percent(0, Some(0)), None);
    assert_eq!(progress_percent(10, None), None);
    assert_eq!(progress_percent(u64::MAX, Some(u64::MAX)), Some(100));
}

#[test]
fn install_guard_order() {
    let m = UpdateChannel::Managed;
    assert_eq!(install_guard(&m, true, false), Ok(()));
    assert_eq!(
        install_guard(&m, false, false),
        Err(InstallRefusal::NoPendingUpdate)
    );
    assert_eq!(install_guard(&m, true, true), Err(InstallRefusal::InFlight));
    let apt = UpdateChannel::PackageManager(PackageManager::Apt);
    assert!(matches!(
        install_guard(&apt, true, false),
        Err(InstallRefusal::NotManaged(_))
    ));
    let dev = UpdateChannel::Unsupported(DEV_BUILD);
    assert_eq!(
        install_guard(&dev, true, false),
        Err(InstallRefusal::NotManaged(DEV_BUILD))
    );
    assert!(InstallRefusal::NotManaged(DEV_BUILD)
        .message()
        .contains(DEV_BUILD));
}
