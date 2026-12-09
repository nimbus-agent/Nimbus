//! The pure Linux rules: the wrapper text, reading it back, the entry kinds and the plan.

use super::*;
use crate::cli_link::test_util::p;

const ELF: [u8; 6] = [0x7f, b'E', b'L', b'F', 2, 1];

fn file_probe(head: &[u8], sibling_is_file: bool) -> EntryProbe {
    EntryProbe {
        is_symlink: false,
        link: None,
        is_file: true,
        head: head.to_vec(),
        sibling_is_file,
    }
}

fn wrapper_entry(appimage: &str, version: &str) -> LinuxEntry {
    LinuxEntry::Wrapper(WrapperInfo {
        appimage: p(appimage),
        version: version.to_string(),
    })
}

fn facts(nimbus: LinuxEntry, gateway: LinuxEntry) -> LinuxFacts {
    LinuxFacts {
        appimage: Some(p("/home/u/Apps/Nimbus.AppImage")),
        nimbus,
        gateway,
        app_version: "13.0.0".to_string(),
        headless_cli_version: None,
        wrapper_target_exists: true,
        rc_markers: vec![(".bashrc", true)],
    }
}

#[test]
fn the_wrapper_reads_back_what_it_was_written_with() {
    let path = p("/home/u/My Apps/it's Nimbus.AppImage");
    let text = wrapper_text(&path, "13.0.0").expect("writable");
    assert_eq!(text.lines().nth(1), Some(WRAPPER_MARKER));
    assert!(text.contains(r"APPIMAGE_PATH='/home/u/My Apps/it'\''s Nimbus.AppImage'"));
    assert!(text.ends_with("exec \"$APPIMAGE_PATH\" --cli \"$@\"\n"));
    assert_eq!(
        parse_wrapper(&text),
        Some(WrapperInfo {
            appimage: path,
            version: "13.0.0".to_string()
        })
    );
}

#[test]
fn a_path_with_a_newline_is_never_written() {
    assert_eq!(wrapper_text(&p("/home/u/a\nb.AppImage"), "13.0.0"), None);
    assert_eq!(wrapper_text(&p("/home/u/a.AppImage"), "13.0.0\n"), None);
}

#[test]
fn only_our_exact_layout_parses() {
    let good = wrapper_text(&p("/a/N.AppImage"), "1.0.0").expect("writable");
    assert!(parse_wrapper(&good).is_some());
    // The marker must be line 2, after the shebang.
    assert_eq!(parse_wrapper(&good.replacen("#!/bin/sh\n", "", 1)), None);
    assert_eq!(parse_wrapper(&format!("# hi\n{good}")), None);
    // A path we would not have quoted is not ours.
    let bad_quote = good.replace("'/a/N.AppImage'", "'/a/'N.AppImage'");
    assert_eq!(parse_wrapper(&bad_quote), None);
    assert_eq!(
        parse_wrapper("#!/bin/sh\n# nimbus-desktop-appimage-cli 2\n"),
        None
    );
}

#[test]
fn entries_are_classified_by_what_they_are() {
    let w = wrapper_text(&p("/a/N.AppImage"), "1.0.0").expect("writable");
    assert_eq!(classify_linux_entry("nimbus", None), LinuxEntry::Absent);
    assert_eq!(
        classify_linux_entry("nimbus", Some(&file_probe(w.as_bytes(), false))),
        wrapper_entry("/a/N.AppImage", "1.0.0")
    );
    // The wrapper is only ever `nimbus`: at `nimbus-gateway` it is someone else's script.
    assert_eq!(
        classify_linux_entry("nimbus-gateway", Some(&file_probe(w.as_bytes(), true))),
        LinuxEntry::Foreign
    );
    assert_eq!(
        classify_linux_entry("nimbus", Some(&file_probe(&ELF, true))),
        LinuxEntry::ScriptBinary
    );
    // An ELF alone is not install.sh's pair.
    assert_eq!(
        classify_linux_entry("nimbus", Some(&file_probe(&ELF, false))),
        LinuxEntry::Foreign
    );
    assert_eq!(
        classify_linux_entry("nimbus", Some(&file_probe(b"#!/bin/sh\necho hi\n", true))),
        LinuxEntry::Foreign
    );
    let mut link = file_probe(&ELF, true);
    link.is_symlink = true;
    assert_eq!(
        classify_linux_entry("nimbus", Some(&link)),
        LinuxEntry::Foreign
    );
}

#[test]
fn a_non_appimage_is_never_linked() {
    let mut f = facts(LinuxEntry::ScriptBinary, LinuxEntry::ScriptBinary);
    f.appimage = None;
    assert_eq!(plan_linux_link(&f), LinuxPlan::NotAppImage);
}

#[test]
fn a_foreign_entry_is_left_alone_gateway_first() {
    let f = facts(LinuxEntry::Foreign, LinuxEntry::Foreign);
    assert_eq!(
        plan_linux_link(&f),
        LinuxPlan::LeaveForeign("nimbus-gateway")
    );
    let f = facts(LinuxEntry::Foreign, LinuxEntry::Absent);
    assert_eq!(plan_linux_link(&f), LinuxPlan::LeaveForeign("nimbus"));
}

#[test]
fn our_current_wrapper_is_up_to_date_and_still_gets_a_missing_path_block() {
    let mut f = facts(
        wrapper_entry("/home/u/Apps/Nimbus.AppImage", "13.0.0"),
        LinuxEntry::Absent,
    );
    f.rc_markers = vec![(".bashrc", false), (".profile", true)];
    assert_eq!(
        plan_linux_link(&f),
        LinuxPlan::UpToDate {
            path_targets: vec![".bashrc"]
        }
    );
}

#[test]
fn an_appimage_updated_in_place_rewrites_its_version() {
    let f = facts(
        wrapper_entry("/home/u/Apps/Nimbus.AppImage", "12.9.0"),
        LinuxEntry::Absent,
    );
    assert!(matches!(plan_linux_link(&f), LinuxPlan::Link(s) if !s.stop_headless));
}

#[test]
fn a_leftover_install_sh_gateway_beside_our_wrapper_is_stopped_and_removed() {
    let f = facts(
        wrapper_entry("/home/u/Apps/Nimbus.AppImage", "13.0.0"),
        LinuxEntry::ScriptBinary,
    );
    assert_eq!(
        plan_linux_link(&f),
        LinuxPlan::Link(LinuxSteps {
            stop_headless: true,
            remove_script_files: true,
            path_targets: vec![],
        })
    );
}

#[test]
fn a_newer_appimage_elsewhere_keeps_the_wrapper() {
    let f = facts(
        wrapper_entry("/opt/New.AppImage", "14.0.0"),
        LinuxEntry::Absent,
    );
    assert_eq!(
        plan_linux_link(&f),
        LinuxPlan::LeaveNewerApp {
            appimage: p("/opt/New.AppImage"),
            version: "14.0.0".to_string()
        }
    );
}

#[test]
fn a_moved_or_older_appimage_elsewhere_is_replaced() {
    let mut gone = facts(
        wrapper_entry("/opt/New.AppImage", "14.0.0"),
        LinuxEntry::Absent,
    );
    gone.wrapper_target_exists = false;
    assert!(matches!(plan_linux_link(&gone), LinuxPlan::Link(_)));
    let older = facts(
        wrapper_entry("/opt/Old.AppImage", "12.0.0"),
        LinuxEntry::Absent,
    );
    assert!(matches!(plan_linux_link(&older), LinuxPlan::Link(_)));
}

#[test]
fn a_newer_install_sh_cli_is_refused_and_an_older_one_is_taken_over() {
    let mut f = facts(LinuxEntry::ScriptBinary, LinuxEntry::ScriptBinary);
    f.headless_cli_version = Some("13.1.0".to_string());
    assert_eq!(
        plan_linux_link(&f),
        LinuxPlan::Refuse {
            installed: "13.1.0".to_string()
        }
    );
    f.headless_cli_version = Some("12.3.0".to_string());
    f.rc_markers = vec![(".bashrc", false)];
    assert_eq!(
        plan_linux_link(&f),
        LinuxPlan::Link(LinuxSteps {
            stop_headless: true,
            remove_script_files: true,
            path_targets: vec![".bashrc"],
        })
    );
    // A version that cannot be read refuses nothing.
    f.headless_cli_version = Some("garbage".to_string());
    assert!(matches!(plan_linux_link(&f), LinuxPlan::Link(_)));
}

#[test]
fn a_clean_home_gets_the_wrapper_and_nothing_stopped() {
    let f = facts(LinuxEntry::Absent, LinuxEntry::Absent);
    assert_eq!(
        plan_linux_link(&f),
        LinuxPlan::Link(LinuxSteps {
            stop_headless: false,
            remove_script_files: false,
            path_targets: vec![],
        })
    );
}
