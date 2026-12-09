//! `probe_entry`, `gather_facts`, `run_cleanup` and `write_path_blocks` on plain files in a temp
//! home. No symlink is made, so these run on every OS.

use super::fake::{fake_home, write_pkg_payload, write_pkg_wrappers, FakeSystem, MACHO};
use super::test_util::TempDir;
use super::*;
use crate::cli_link::path_block;

#[test]
fn probe_reads_at_most_512_bytes_of_a_regular_file() {
    let t = TempDir::new("probe-head");
    let paths = fake_home(&t.0, "12.4.0");
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    let entry = paths.local_bin.join("nimbus");
    std::fs::write(&entry, vec![b'x'; 2000]).expect("io");
    let probe = probe_entry(&entry, &paths.local_bin.join("nimbus-gateway")).expect("probe");
    assert_eq!(probe.head.len(), 512);
    assert!(!probe.is_symlink);
    assert!(probe.is_file);
    assert!(!probe.sibling_is_file);
    assert_eq!(probe.link, None);
    assert!(probe_entry(&paths.local_bin.join("missing"), &entry).is_none());
}

#[test]
fn probe_never_reads_a_folder() {
    let t = TempDir::new("probe-dir");
    let paths = fake_home(&t.0, "12.4.0");
    let entry = paths.local_bin.join("nimbus");
    std::fs::create_dir_all(&entry).expect("io");
    let probe = probe_entry(&entry, &paths.local_bin.join("nimbus-gateway")).expect("probe");
    assert!(!probe.is_file);
    assert!(probe.head.is_empty());
}

#[test]
fn facts_classify_a_pkg_layout() {
    let t = TempDir::new("facts-pkg");
    let paths = fake_home(&t.0, "12.4.0");
    write_pkg_wrappers(&paths);
    std::fs::write(paths.home.join(".bashrc"), "# >>> nimbus PATH >>>\n").expect("io");
    let mut sys = FakeSystem::new(&[]);
    sys.receipt = Some("12.3.0".to_string());
    sys.cli = Some("12.3.0".to_string());
    let f = gather_facts(
        &sys,
        &paths,
        Location::Installed,
        "12.4.0",
        Some("/bin/zsh"),
    );
    assert_eq!(f.nimbus, EntryKind::PkgWrapper);
    assert_eq!(f.gateway, EntryKind::PkgWrapper);
    assert_eq!(
        *sys.cli_asked.borrow(),
        vec![paths.local_bin.join("nimbus")]
    );
    assert_eq!(f.receipt_version.as_deref(), Some("12.3.0"));
    assert_eq!(f.headless_cli_version.as_deref(), Some("12.3.0"));
    assert!(!f.pkg_payload_present);
    assert_eq!(f.rc_markers, vec![(".zshrc", false), (".bashrc", true)]);
    assert_eq!(f.current_bundle, paths.bundle);
    assert_eq!(f.app_version, "12.4.0");
    assert_eq!(f.location, Location::Installed);
}

#[test]
fn facts_never_run_a_cli_that_is_not_an_install_file() {
    let t = TempDir::new("facts-norun");
    let paths = fake_home(&t.0, "12.4.0");
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    std::fs::write(paths.local_bin.join("nimbus"), "#!/bin/sh\necho mine\n").expect("io");
    std::fs::create_dir_all(paths.pkg_root.join("bin")).expect("io");
    std::fs::write(paths.pkg_root.join("bin").join("nimbus"), b"x").expect("io");
    let sys = FakeSystem::new(&[]);
    let f = gather_facts(
        &sys,
        &paths,
        Location::Installed,
        "12.4.0",
        Some("/bin/bash"),
    );
    assert_eq!(f.nimbus, EntryKind::Foreign);
    assert_eq!(f.gateway, EntryKind::Absent);
    assert!(sys.cli_asked.borrow().is_empty());
    assert!(f.pkg_payload_present);
    assert_eq!(f.rc_markers, vec![(".profile", false)]);
}

#[test]
fn facts_for_a_disk_image_run_nothing() {
    let t = TempDir::new("facts-dmg");
    let paths = fake_home(&t.0, "12.4.0");
    write_pkg_wrappers(&paths);
    let mut sys = FakeSystem::new(&[]);
    sys.receipt = Some("12.3.0".to_string());
    let f = gather_facts(&sys, &paths, Location::DiskImage, "12.4.0", None);
    assert_eq!(f.location, Location::DiskImage);
    assert!(sys.cli_asked.borrow().is_empty());
    assert_eq!(f.receipt_version, None);
}

/// The install.sh pair (both Mach-O): `ScriptBinary` only beside its sibling, and the CLI is
/// asked for its version.
#[test]
fn facts_classify_a_script_layout() {
    let t = TempDir::new("facts-script");
    let paths = fake_home(&t.0, "12.4.0");
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    for name in LINK_NAMES {
        std::fs::write(paths.local_bin.join(name), MACHO).expect("io");
    }
    let sys = FakeSystem::new(&[]);
    let f = gather_facts(&sys, &paths, Location::Installed, "12.4.0", None);
    assert_eq!(f.nimbus, EntryKind::ScriptBinary);
    assert_eq!(f.gateway, EntryKind::ScriptBinary);
    assert_eq!(sys.cli_asked.borrow().len(), 1);
}

fn cleanup(pkg: bool, script: bool, forget: bool) -> Cleanup {
    Cleanup {
        remove_pkg_payload: pkg,
        remove_script_extras: script,
        forget_receipt: forget,
    }
}

#[test]
fn cleanup_removes_the_pkg_payload_and_its_folders() {
    let t = TempDir::new("clean-pkg");
    let paths = fake_home(&t.0, "12.4.0");
    write_pkg_payload(&paths);
    let sys = FakeSystem::new(&[]);
    run_cleanup(&sys, &paths, &cleanup(true, false, true));
    assert!(!paths.pkg_root.exists());
    let bin = paths.pkg_root.join("bin");
    let removed = [
        bin.join("nimbus"),
        bin.join("libsqlite3.dylib"),
        paths.local_bin.join("uninstall-nimbus"),
        bin.clone(),
        paths.pkg_root.clone(),
    ];
    for r in removed {
        let line = format!("cli-link: removed {}", r.display());
        assert!(sys.logged(&line), "{line} in {:?}", sys.logs.borrow());
    }
    assert!(!paths.local_bin.join("uninstall-nimbus").exists());
    assert_eq!(sys.forgets.get(), 1);
    assert!(sys.logged("cli-link: receipt dev.nimbus.headless forgotten"));
}

#[test]
fn cleanup_keeps_a_users_file_and_a_folder_with_a_payload_name() {
    let t = TempDir::new("clean-keep");
    let paths = fake_home(&t.0, "12.4.0");
    write_pkg_payload(&paths);
    let bin = paths.pkg_root.join("bin");
    std::fs::write(bin.join("notes.txt"), b"mine").expect("io");
    std::fs::remove_file(bin.join("vec0.dylib")).expect("io");
    std::fs::create_dir_all(bin.join("vec0.dylib").join("inner")).expect("io");
    let sys = FakeSystem::new(&[]);
    run_cleanup(&sys, &paths, &cleanup(true, false, false));
    assert_eq!(std::fs::read(bin.join("notes.txt")).expect("io"), b"mine");
    assert!(bin.join("vec0.dylib").join("inner").is_dir());
    assert!(sys.logged(&format!(
        "cli-link: removed {}",
        bin.join("nimbus").display()
    )));
    let dir_line = format!("cli-link: removed {}", bin.display());
    assert!(!sys.logs.borrow().contains(&dir_line));
    assert!(sys.logged("alone: a folder"));
    assert!(!bin.join("nimbus").exists());
    assert_eq!(sys.forgets.get(), 0);
}

#[test]
fn cleanup_removes_script_extras_only_when_asked() {
    let t = TempDir::new("clean-script");
    let paths = fake_home(&t.0, "12.4.0");
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    let names = ["vec0.dylib", "libsqlite3.dylib", "other.sh"];
    for f in names {
        std::fs::write(paths.local_bin.join(f), b"x").expect("io");
    }
    let sys = FakeSystem::new(&[]);
    run_cleanup(&sys, &paths, &cleanup(true, false, false));
    assert!(names.iter().all(|f| paths.local_bin.join(f).exists()));
    run_cleanup(&sys, &paths, &cleanup(false, true, false));
    assert!(!paths.local_bin.join("vec0.dylib").exists());
    assert!(!paths.local_bin.join("libsqlite3.dylib").exists());
    assert!(paths.local_bin.join("other.sh").exists());
}

#[test]
fn cleanup_logs_a_receipt_it_cannot_forget() {
    let t = TempDir::new("clean-receipt");
    let paths = fake_home(&t.0, "12.4.0");
    let mut sys = FakeSystem::new(&[]);
    sys.forget_result = Err("pkgutil --forget failed on /".to_string());
    run_cleanup(&sys, &paths, &cleanup(false, false, true));
    assert!(sys.logged(
        "cli-link: receipt dev.nimbus.headless not forgotten: pkgutil --forget failed on /"
    ));
}

#[test]
fn path_blocks_go_to_exactly_the_targets_once() {
    let t = TempDir::new("path-once");
    let paths = fake_home(&t.0, "12.4.0");
    std::fs::write(paths.home.join(".bashrc"), "export A=1\n").expect("io");
    std::fs::write(paths.home.join(".profile"), "x\n").expect("io");
    let sys = FakeSystem::new(&[]);
    let targets = [".zshrc", ".bashrc"];
    write_path_blocks(&sys, &paths, &targets);
    write_path_blocks(&sys, &paths, &targets);
    let block = path_block(&paths.local_bin);
    let zshrc = std::fs::read_to_string(paths.home.join(".zshrc")).expect("created");
    assert_eq!(zshrc, format!("\n{block}\n"));
    let bashrc = std::fs::read_to_string(paths.home.join(".bashrc")).expect("io");
    assert_eq!(bashrc, format!("export A=1\n\n{block}\n"));
    let profile = std::fs::read_to_string(paths.home.join(".profile")).expect("io");
    assert_eq!(profile, "x\n", "not a target");
    let added: Vec<_> = sys
        .logs
        .borrow()
        .iter()
        .filter(|l| l.starts_with("cli-link: PATH block added to "))
        .cloned()
        .collect();
    assert_eq!(added.len(), 2, "{added:?}");
}
