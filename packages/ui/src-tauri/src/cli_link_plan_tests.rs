use super::*;
use std::path::{Path, PathBuf};

fn p(s: &str) -> PathBuf {
    PathBuf::from(s)
}

// ---- the plan ----

const APP: &str = "/Applications/Nimbus.app";

fn link_to(bundle: &str, dangling: bool, version: Option<&str>) -> EntryKind {
    EntryKind::Link {
        bundle: p(bundle),
        dangling,
        version: version.map(str::to_string),
    }
}

fn facts() -> LinkFacts {
    LinkFacts {
        location: Location::Installed,
        nimbus: EntryKind::Absent,
        gateway: EntryKind::Absent,
        current_bundle: p(APP),
        app_version: "12.4.0".to_string(),
        receipt_version: None,
        headless_cli_version: None,
        rc_has_marker: false,
    }
}

fn steps(stop: bool, pkg: bool, script: bool, forget: bool, path: bool) -> LinkPlan {
    LinkPlan::Link(LinkSteps {
        stop_headless: stop,
        remove_pkg_payload: pkg,
        remove_script_extras: script,
        forget_receipt: forget,
        write_path_block: path,
    })
}

#[test]
fn plan_rules() {
    // 1. Not installed.
    let f = LinkFacts {
        location: Location::DiskImage,
        nimbus: EntryKind::Foreign,
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        LinkPlan::NotInstalled(Location::DiskImage)
    );

    // 2. Foreign.
    let f = LinkFacts {
        nimbus: EntryKind::Foreign,
        receipt_version: Some("99.0.0".to_string()),
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), LinkPlan::LeaveForeign("nimbus"));
    let f = LinkFacts {
        gateway: EntryKind::Foreign,
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), LinkPlan::LeaveForeign("nimbus-gateway"));

    // 3. Up to date.
    let f = LinkFacts {
        nimbus: link_to(APP, false, Some("12.4.0")),
        gateway: link_to(APP, false, Some("12.4.0")),
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), LinkPlan::UpToDate);

    // 4. A newer other bundle.
    let newer = "/Users/u/Downloads/Nimbus.app";
    let f = LinkFacts {
        nimbus: link_to(newer, false, Some("13.0.0")),
        gateway: link_to(newer, false, Some("13.0.0")),
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        LinkPlan::LeaveNewerApp {
            bundle: p(newer),
            version: "13.0.0".to_string()
        }
    );
    // Only the gateway links to it (review I8).
    let f = LinkFacts {
        gateway: link_to(newer, false, Some("13.0.0")),
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        LinkPlan::LeaveNewerApp {
            bundle: p(newer),
            version: "13.0.0".to_string()
        }
    );
    // The newest of two newer bundles is named.
    let newest = "/Applications/Old/Nimbus.app";
    let f = LinkFacts {
        nimbus: link_to(newest, false, Some("14.1.0")),
        gateway: link_to(newer, false, Some("13.0.0")),
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        LinkPlan::LeaveNewerApp {
            bundle: p(newest),
            version: "14.1.0".to_string()
        }
    );
    // An older, dangling or unreadable other bundle is re-pointed.
    for other in [
        link_to(newer, false, Some("12.0.0")),
        link_to(newer, true, Some("13.0.0")),
        link_to(newer, false, None),
    ] {
        let f = LinkFacts {
            nimbus: other.clone(),
            gateway: other,
            ..facts()
        };
        assert_eq!(plan_cli_link(&f), steps(false, false, false, false, true));
    }

    // A dangling gateway beside a current nimbus is not up to date.
    let f = LinkFacts {
        nimbus: link_to(APP, false, Some("12.4.0")),
        gateway: link_to(APP, true, None),
        rc_has_marker: true,
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), steps(false, false, false, false, false));

    // A receipt alone.
    let f = LinkFacts {
        receipt_version: Some("12.3.0".to_string()),
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), steps(true, true, false, true, true));

    // 5. Refuse.
    let f = LinkFacts {
        nimbus: EntryKind::PkgWrapper,
        gateway: EntryKind::PkgWrapper,
        receipt_version: Some("99.0.0".to_string()),
        headless_cli_version: Some("12.3.0".to_string()),
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        LinkPlan::Refuse {
            installed: "99.0.0".to_string()
        }
    );
    let f = LinkFacts {
        nimbus: EntryKind::ScriptBinary,
        gateway: EntryKind::ScriptBinary,
        headless_cli_version: Some("13.0.0".to_string()),
        ..facts()
    };
    assert_eq!(
        plan_cli_link(&f),
        LinkPlan::Refuse {
            installed: "13.0.0".to_string()
        }
    );

    // 6. Link: the .pkg under the app.
    let f = LinkFacts {
        nimbus: EntryKind::PkgWrapper,
        gateway: EntryKind::PkgWrapper,
        receipt_version: Some("12.3.0".to_string()),
        headless_cli_version: Some("12.3.0".to_string()),
        rc_has_marker: true,
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), steps(true, true, false, true, false));
    // A wrapper without a receipt still removes the payload.
    let f = LinkFacts {
        nimbus: EntryKind::PkgWrapper,
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), steps(true, true, false, false, true));
    // The script layout.
    let f = LinkFacts {
        nimbus: EntryKind::ScriptBinary,
        gateway: EntryKind::ScriptBinary,
        headless_cli_version: Some("12.4.0".to_string()),
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), steps(true, false, true, false, true));
    // A clean install.
    assert_eq!(
        plan_cli_link(&facts()),
        steps(false, false, false, false, true)
    );
    // Unknown versions proceed.
    let f = LinkFacts {
        nimbus: EntryKind::ScriptBinary,
        gateway: EntryKind::ScriptBinary,
        receipt_version: Some("garbage".to_string()),
        ..facts()
    };
    assert_eq!(plan_cli_link(&f), steps(true, true, true, true, true));
}

// ---- versions and text ----

#[test]
fn refusal_text_is_exact() {
    assert_eq!(
        refusal_message("99.0.0", "12.4.0"),
        "A newer Nimbus (99.0.0) is installed. This app is 12.4.0; install Nimbus 99.0.0 or newer instead."
    );
}

#[test]
fn versions_parse() {
    assert_eq!(
        parse_pkg_info_version("package-id: dev.nimbus.headless\nversion: 12.3.0\nvolume: /\n"),
        Some("12.3.0".to_string())
    );
    assert_eq!(parse_pkg_info_version("package-id: x\n"), None);

    assert_eq!(
        parse_cli_version("Nimbus\n12.3.0\n"),
        Some("12.3.0".to_string())
    );
    assert_eq!(
        parse_cli_version("12.4.0-rc.1\r\n\n"),
        Some("12.4.0-rc.1".to_string())
    );
    for bad in [
        "banana",
        "",
        "12.3",
        "12.3.0.1",
        "v12.3.0",
        "12.3.0-",
        "12.a.0",
        "12.3.0-r c",
    ] {
        assert_eq!(parse_cli_version(bad), None, "{bad:?}");
    }

    let plist = "<?xml version=\"1.0\"?>\n<plist version=\"1.0\"><dict>\n  <key>CFBundleName</key>\n  <string>Nimbus</string>\n  <key>CFBundleShortVersionString</key>\n  <string>12.4.0</string>\n</dict></plist>\n";
    assert_eq!(plist_short_version(plist), Some("12.4.0".to_string()));
    let spaced = "<key>CFBundleShortVersionString</key>\n\t<string> 13.0.0 </string>";
    assert_eq!(plist_short_version(spaced), Some("13.0.0".to_string()));
    assert_eq!(
        plist_short_version("bplist00<key>CFBundleShortVersionString</key><string>1.0.0</string>"),
        None
    );
    assert_eq!(
        plist_short_version("<key>CFBundleShortVersionString</key><integer>1</integer>"),
        None
    );
    assert_eq!(plist_short_version("<key>CFBundleVersion</key>"), None);

    assert_eq!(utc_timestamp(0), "1970-01-01T00:00:00Z");
    assert_eq!(utc_timestamp(1_765_152_000), "2025-12-08T00:00:00Z");
    assert_eq!(utc_timestamp(951_827_696), "2000-02-29T12:34:56Z");

    assert_eq!(
        newest_version(Some("12.3.0"), Some("99.0.0")),
        Some("99.0.0".to_string())
    );
    assert_eq!(
        newest_version(Some("99.0.0"), Some("12.3.0")),
        Some("99.0.0".to_string())
    );
    assert_eq!(newest_version(Some("x"), None), None);
    assert_eq!(
        newest_version(Some("x"), Some("1.2.3")),
        Some("1.2.3".to_string())
    );
    assert_eq!(newest_version(None, None), None);
}

#[test]
fn ps_parsing_matches_exact_paths() {
    let ps = "   12 /Users/u/.local/nimbus/bin/nimbus-gateway\n   13 /Users/u/Library/Application Support/x/nimbus-gateway\n   14 /Applications/Nimbus.app/Contents/MacOS/nimbus-gateway\n  bad line\n\n";
    let pkg = p("/Users/u/.local/nimbus/bin/nimbus-gateway");
    let support = p("/Users/u/Library/Application Support/x/nimbus-gateway");
    assert_eq!(
        gateway_pids(ps, std::slice::from_ref(&pkg)),
        vec![(12, pkg.clone())]
    );
    assert_eq!(
        gateway_pids(ps, &[pkg.clone(), support.clone()]),
        vec![(12, pkg), (13, support)]
    );
    assert_eq!(
        gateway_pids(ps, &[p("/Users/u/.local/nimbus/bin/nimbus")]),
        vec![]
    );
}

#[test]
fn path_block_round_trip() {
    let block = path_block(Path::new("/Users/u/.local/bin"));
    assert_eq!(
        block,
        "# >>> nimbus PATH >>>\nexport PATH=\"/Users/u/.local/bin:$PATH\"\n# <<< nimbus PATH <<<"
    );
    assert!(has_marker(&block));
    assert!(has_marker(&format!("alias x=y\r\n{block}\r\n")));
    assert!(!has_marker("echo '# >>> nimbus PATH >>>'"));
    assert!(!has_marker("# >>> nimbus PATH >>> old"));
    assert!(!has_marker(""));
}

#[test]
fn rc_targets_always_reach_zsh() {
    let zsh = Some("/bin/zsh");
    let bash = Some("/bin/bash");
    assert_eq!(rc_targets(&[".bashrc"], zsh), [".zshrc", ".bashrc"]);
    assert_eq!(
        rc_targets(&[".bash_profile", ".bashrc"], None),
        [".zshrc", ".bash_profile", ".bashrc"]
    );
    assert_eq!(
        rc_targets(&[".zshrc", ".bashrc"], zsh),
        [".zshrc", ".bashrc"]
    );
    assert_eq!(rc_targets(&[".bashrc"], bash), [".bashrc"]);
    assert_eq!(rc_targets(&[], zsh), [".zshrc"]);
    assert_eq!(rc_targets(&[], bash), [".profile"]);
    // An empty $SHELL counts as unset; order follows RC_CANDIDATES, not the input.
    assert_eq!(
        rc_targets(&[".bashrc", ".bash_profile"], Some("")),
        [".zshrc", ".bash_profile", ".bashrc"]
    );
    // Names outside the candidates are ignored.
    assert_eq!(rc_targets(&[".profile"], bash), [".profile"]);
}
