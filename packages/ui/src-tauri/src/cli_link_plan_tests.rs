use super::test_util::p;
use super::*;

const APP: &str = "/Applications/Nimbus.app";
const NEWER: &str = "/Users/u/Downloads/Nimbus.app";

fn link_to(bundle: &str, dangling: bool, version: Option<&str>) -> EntryKind {
    EntryKind::Link {
        bundle: p(bundle),
        dangling,
        version: version.map(str::to_string),
    }
}

fn s(v: &str) -> Option<String> {
    Some(v.to_string())
}

/// A clean install on zsh: no entries, no receipt, no `.zshrc` marker.
fn facts() -> LinkFacts {
    LinkFacts {
        location: Location::Installed,
        nimbus: EntryKind::Absent,
        gateway: EntryKind::Absent,
        current_bundle: p(APP),
        app_version: "12.4.0".to_string(),
        receipt_version: None,
        headless_cli_version: None,
        pkg_payload_present: false,
        rc_markers: vec![(".zshrc", false)],
    }
}

fn cleanup(pkg: bool, script: bool, forget: bool) -> Cleanup {
    Cleanup {
        remove_pkg_payload: pkg,
        remove_script_extras: script,
        forget_receipt: forget,
    }
}

fn steps(stop: bool, pkg: bool, script: bool, forget: bool, path: &[&'static str]) -> LinkPlan {
    LinkPlan::Link(LinkSteps {
        stop_headless: stop,
        cleanup: cleanup(pkg, script, forget),
        path_targets: path.to_vec(),
    })
}

fn current_links() -> LinkFacts {
    LinkFacts {
        nimbus: link_to(APP, false, Some("12.4.0")),
        gateway: link_to(APP, false, Some("12.4.0")),
        ..facts()
    }
}

fn newer(version: &str) -> LinkPlan {
    LinkPlan::LeaveNewerApp {
        bundle: p(NEWER),
        version: version.to_string(),
    }
}

#[test]
fn not_installed_and_foreign() {
    let f = LinkFacts {
        location: Location::DiskImage,
        nimbus: EntryKind::Foreign,
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        LinkPlan::NotInstalled(Location::DiskImage)
    );
    let f = LinkFacts {
        nimbus: EntryKind::Foreign,
        receipt_version: s("99.0.0"),
        pkg_payload_present: true,
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), LinkPlan::LeaveForeign("nimbus"));
    let f = LinkFacts {
        gateway: EntryKind::Foreign,
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), LinkPlan::LeaveForeign("nimbus-gateway"));
}

/// `current_links()`'s facts leave `.zshrc` without the marker, so its plan retries it.
fn up_to_date(cleanup: Cleanup) -> LinkPlan {
    LinkPlan::UpToDate {
        cleanup,
        path_targets: vec![".zshrc"],
    }
}

#[test]
fn up_to_date_retries_an_rc_target_still_missing_the_path_block() {
    // A PATH append that failed on the link launch is written on a later up-to-date launch.
    let f = LinkFacts {
        rc_markers: vec![(".zshrc", true), (".bashrc", false)],
        ..current_links()
    };
    assert_eq!(
        plan_cli_link(&f),
        LinkPlan::UpToDate {
            cleanup: Cleanup::default(),
            path_targets: vec![".bashrc"],
        }
    );
    // Every target already marked: nothing is written.
    let f = LinkFacts {
        rc_markers: vec![(".zshrc", true)],
        ..current_links()
    };
    assert_eq!(
        plan_cli_link(&f),
        LinkPlan::UpToDate {
            cleanup: Cleanup::default(),
            path_targets: vec![],
        }
    );
}

#[test]
fn up_to_date_carries_the_leftover_cleanup() {
    assert_eq!(
        plan_cli_link(&current_links()),
        up_to_date(Cleanup::default())
    );
    // M1: a stale 99.0.0 receipt beside up-to-date links does not refuse; M2: it is forgotten.
    let f = LinkFacts {
        receipt_version: s("99.0.0"),
        ..current_links()
    };
    assert_eq!(plan_cli_link(&f), up_to_date(cleanup(true, false, true)));
    let f = LinkFacts {
        pkg_payload_present: true,
        ..current_links()
    };
    assert_eq!(plan_cli_link(&f), up_to_date(cleanup(true, false, false)));
    // Leftover script extras beside up-to-date links cannot be attributed to Nimbus (no
    // ScriptBinary entry is left), so they are never removed, whatever else is cleaned.
    for f in [
        current_links(),
        LinkFacts {
            receipt_version: s("12.3.0"),
            pkg_payload_present: true,
            ..current_links()
        },
    ] {
        let LinkPlan::UpToDate { cleanup: c, .. } = plan_cli_link(&f) else {
            panic!("expected UpToDate");
        };
        assert!(!c.remove_script_extras);
    }
}

#[test]
fn script_extras_are_removed_only_beside_a_script_binary() {
    let link = |f: &LinkFacts| match plan_cli_link(f) {
        LinkPlan::Link(s) => s.cleanup.remove_script_extras,
        other => panic!("expected Link, got {other:?}"),
    };
    // No ScriptBinary entry: a clean install, a .pkg install, a re-pointed link.
    for f in [
        facts(),
        LinkFacts {
            nimbus: EntryKind::PkgWrapper,
            gateway: EntryKind::PkgWrapper,
            pkg_payload_present: true,
            ..facts()
        },
        LinkFacts {
            nimbus: link_to(NEWER, true, None),
            ..facts()
        },
    ] {
        assert!(!link(&f));
    }
    // Either entry a ScriptBinary.
    for f in [
        LinkFacts {
            nimbus: EntryKind::ScriptBinary,
            ..facts()
        },
        LinkFacts {
            gateway: EntryKind::ScriptBinary,
            ..facts()
        },
    ] {
        assert!(link(&f));
    }
}

#[test]
fn a_newer_other_bundle_is_left_alone() {
    let f = LinkFacts {
        nimbus: link_to(NEWER, false, Some("13.0.0")),
        gateway: link_to(NEWER, false, Some("13.0.0")),
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), newer("13.0.0"));
    // Only the gateway links to it (review I8).
    let f = LinkFacts {
        gateway: link_to(NEWER, false, Some("13.0.0")),
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), newer("13.0.0"));
    // M1: LeaveNewerApp comes before Refuse.
    let f = LinkFacts {
        gateway: link_to(NEWER, false, Some("13.0.0")),
        receipt_version: s("99.0.0"),
        pkg_payload_present: true,
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), newer("13.0.0"));
    // The newest of two newer bundles is named.
    let newest = "/Applications/Old/Nimbus.app";
    let f = LinkFacts {
        nimbus: link_to(newest, false, Some("14.1.0")),
        gateway: link_to(NEWER, false, Some("13.0.0")),
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        LinkPlan::LeaveNewerApp {
            bundle: p(newest),
            version: "14.1.0".to_string()
        }
    );
    // An older, dangling or version-less other bundle is re-pointed.
    for other in [
        link_to(NEWER, false, Some("12.0.0")),
        link_to(NEWER, true, Some("13.0.0")),
        link_to(NEWER, false, None),
    ] {
        let f = LinkFacts {
            nimbus: other.clone(),
            gateway: other,
            ..facts()
        };
        assert_eq!(
            plan_cli_link(&f),
            steps(false, false, false, false, &[".zshrc"])
        );
    }
    // A dangling gateway beside a current nimbus is not up to date.
    let f = LinkFacts {
        gateway: link_to(APP, true, None),
        rc_markers: vec![(".zshrc", true)],
        ..current_links()
    };
    assert_eq!(plan_cli_link(&f), steps(false, false, false, false, &[]));
}

#[test]
fn a_newer_headless_install_refuses() {
    let f = LinkFacts {
        nimbus: EntryKind::PkgWrapper,
        gateway: EntryKind::PkgWrapper,
        receipt_version: s("99.0.0"),
        headless_cli_version: s("12.3.0"),
        ..facts()
    };
    let refuse = |v: &str| LinkPlan::Refuse {
        installed: v.to_string(),
    };
    assert_eq!(plan_cli_link(&f), refuse("99.0.0"));
    let f = LinkFacts {
        nimbus: EntryKind::ScriptBinary,
        gateway: EntryKind::ScriptBinary,
        headless_cli_version: s("13.0.0"),
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), refuse("13.0.0"));
    // M5: a receipt backed by the pkg payload refuses even with the wrappers deleted.
    let f = LinkFacts {
        receipt_version: s("99.0.0"),
        pkg_payload_present: true,
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), refuse("99.0.0"));
    // M5: a bare stale receipt is forgotten, not obeyed.
    let f = LinkFacts {
        receipt_version: s("99.0.0"),
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        steps(true, true, false, true, &[".zshrc"])
    );
    // M5: a stale receipt beside the script layout is not obeyed either.
    let f = LinkFacts {
        nimbus: EntryKind::ScriptBinary,
        gateway: EntryKind::ScriptBinary,
        receipt_version: s("99.0.0"),
        headless_cli_version: s("12.3.0"),
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        steps(true, true, true, true, &[".zshrc"])
    );
}

#[test]
fn link_steps() {
    // A receipt alone.
    let f = LinkFacts {
        receipt_version: s("12.3.0"),
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        steps(true, true, false, true, &[".zshrc"])
    );
    // The .pkg under the app, with the marker already in .zshrc.
    let f = LinkFacts {
        nimbus: EntryKind::PkgWrapper,
        gateway: EntryKind::PkgWrapper,
        receipt_version: s("12.3.0"),
        headless_cli_version: s("12.3.0"),
        pkg_payload_present: true,
        rc_markers: vec![(".zshrc", true)],
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), steps(true, true, false, true, &[]));
    // A wrapper without a receipt still removes the payload.
    let f = LinkFacts {
        nimbus: EntryKind::PkgWrapper,
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        steps(true, true, false, false, &[".zshrc"])
    );
    // The pkg payload alone (wrappers and receipt gone) still stops and removes it.
    let f = LinkFacts {
        pkg_payload_present: true,
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        steps(true, true, false, false, &[".zshrc"])
    );
    // The script layout.
    let f = LinkFacts {
        nimbus: EntryKind::ScriptBinary,
        gateway: EntryKind::ScriptBinary,
        headless_cli_version: s("12.4.0"),
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        steps(true, false, true, false, &[".zshrc"])
    );
    // I2: a crash between the renames; the gateway link is current, nimbus is the binary.
    let f = LinkFacts {
        gateway: link_to(APP, false, Some("12.4.0")),
        nimbus: EntryKind::ScriptBinary,
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        steps(true, false, true, false, &[".zshrc"])
    );
    // A clean install.
    assert_eq!(
        plan_cli_link(&facts()),
        steps(false, false, false, false, &[".zshrc"])
    );
    // Unknown versions proceed.
    let f = LinkFacts {
        nimbus: EntryKind::ScriptBinary,
        gateway: EntryKind::ScriptBinary,
        receipt_version: s("garbage"),
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        steps(true, true, true, true, &[".zshrc"])
    );
}

#[test]
fn path_targets_are_per_file() {
    // I1: an install.sh upgrader on zsh whose marker is only in .profile gets .zshrc written.
    let targets = rc_targets(&[], Some("/bin/zsh"));
    let f = LinkFacts {
        nimbus: EntryKind::ScriptBinary,
        gateway: EntryKind::ScriptBinary,
        rc_markers: targets.iter().map(|t| (*t, false)).collect(),
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        steps(true, false, true, false, &[".zshrc"])
    );
    // The marker in .bashrc only: .zshrc still gets it, .bashrc is skipped.
    let f = LinkFacts {
        rc_markers: vec![(".zshrc", false), (".bashrc", true)],
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        steps(false, false, false, false, &[".zshrc"])
    );
    // Every target already has it.
    let f = LinkFacts {
        rc_markers: vec![(".zshrc", true), (".bash_profile", true)],
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), steps(false, false, false, false, &[]));
    let f = LinkFacts {
        rc_markers: vec![(".zshrc", false), (".bash_profile", false)],
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        steps(false, false, false, false, &[".zshrc", ".bash_profile"])
    );
}
