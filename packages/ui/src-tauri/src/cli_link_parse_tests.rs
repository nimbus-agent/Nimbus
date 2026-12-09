use super::test_util::p;
use super::*;
use std::path::Path;

#[test]
fn refusal_text_is_exact() {
    assert_eq!(
        refusal_message("99.0.0", "12.4.0"),
        "A newer Nimbus (99.0.0) is installed. This app is 12.4.0; install Nimbus 99.0.0 or newer instead."
    );
}

#[test]
fn state_file_pid_reads_only_a_real_pid() {
    assert_eq!(
        state_file_pid(r#"{"pid":4242,"socketPath":"/tmp/n.sock"}"#),
        Some(4242)
    );
    for text in [
        r#"{"pid":0}"#,
        r#"{"pid":-1}"#,
        r#"{"pid":1.5}"#,
        r#"{"pid":"4242"}"#,
        r#"{"pid":99999999999}"#,
        r#"{"socketPath":"/tmp/n.sock"}"#,
        "not json",
    ] {
        assert_eq!(state_file_pid(text), None, "{text}");
    }
}

#[test]
fn pkg_and_cli_versions_parse() {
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
    // M6: a build suffix is accepted and dropped.
    assert_eq!(parse_cli_version("12.3.0+b7"), Some("12.3.0".to_string()));
    assert_eq!(
        parse_cli_version("12.4.0-rc.1+sha.5114f85"),
        Some("12.4.0-rc.1".to_string())
    );
    for bad in [
        "banana",
        "",
        "12.3",
        "12.3.0.1",
        "v12.3.0",
        "12.3.0-",
        "12.3.0+",
        "12.3.0+b 7",
        "12.3.0+b+7",
        "12.a.0",
        "12.3.0-r c",
    ] {
        assert_eq!(parse_cli_version(bad), None, "{bad:?}");
    }
}

#[test]
fn plists_parse() {
    let plist = "<?xml version=\"1.0\"?>\n<plist version=\"1.0\"><dict>\n  <key>CFBundleIdentifier</key>\n  <string>dev.nimbus.desktop</string>\n  <key>CFBundleShortVersionString</key>\n  <string>12.4.0</string>\n</dict></plist>\n";
    assert_eq!(plist_short_version(plist), Some("12.4.0".to_string()));
    assert_eq!(
        plist_bundle_identifier(plist),
        Some("dev.nimbus.desktop".to_string())
    );
    assert_eq!(
        BundleInfo::from_plist(plist),
        BundleInfo {
            identifier: Some("dev.nimbus.desktop".to_string()),
            version: Some("12.4.0".to_string()),
        }
    );
    let spaced = "<key>CFBundleShortVersionString</key>\n\t<string> 13.0.0 </string>\r\n<key>CFBundleIdentifier</key> \n\t <string>com.example.x</string>";
    assert_eq!(plist_short_version(spaced), Some("13.0.0".to_string()));
    assert_eq!(
        plist_bundle_identifier(spaced),
        Some("com.example.x".to_string())
    );
    let binary = "bplist00<key>CFBundleShortVersionString</key><string>1.0.0</string><key>CFBundleIdentifier</key><string>dev.nimbus.desktop</string>";
    assert_eq!(BundleInfo::from_plist(binary), BundleInfo::default());
    assert_eq!(
        plist_short_version("<key>CFBundleShortVersionString</key><integer>1</integer>"),
        None
    );
    assert_eq!(plist_short_version("<key>CFBundleVersion</key>"), None);
    assert_eq!(
        plist_bundle_identifier("<key>CFBundleIdentifier</key><string></string>"),
        None
    );
}

#[test]
fn timestamps() {
    assert_eq!(utc_timestamp(0), "1970-01-01T00:00:00Z");
    assert_eq!(utc_timestamp(1_765_152_000), "2025-12-08T00:00:00Z");
    assert_eq!(utc_timestamp(951_827_696), "2000-02-29T12:34:56Z");
}

#[test]
fn newest_version_rules() {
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
    // M7: a tie keeps the first argument.
    assert_eq!(
        newest_version(Some("12.3.0-rc.1"), Some("12.3.0")),
        Some("12.3.0-rc.1".to_string())
    );
    assert_eq!(
        newest_version(Some("12.3.0"), Some("12.3.0-rc.1")),
        Some("12.3.0".to_string())
    );
    assert!(version_parses("12.4.0"));
    assert!(version_parses("12.4.0-rc.1"));
    assert!(!version_parses("0.1"));
    assert!(!version_parses(""));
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
        vec![(12, pkg.clone()), (13, support.clone())]
    );
    assert_eq!(
        gateway_pids(ps, &[p("/Users/u/.local/nimbus/bin/nimbus")]),
        vec![]
    );
    // M7: CRLF output.
    let crlf = ps.replace('\n', "\r\n");
    assert_eq!(
        gateway_pids(&crlf, &[pkg.clone(), support.clone()]),
        vec![(12, pkg), (13, support)]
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
    assert!(!has_marker("  # >>> nimbus PATH >>>"));
    assert!(!has_marker("# >>> nimbus PATH >>> \n"));
    assert!(!has_marker("# >>> nimbus PATH >>>\r\r\n"));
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
