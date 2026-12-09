//! `probe_entry`, `gather_facts` and `execute` on a temp home. Real symlinks, so these run on
//! the macOS and Linux legs (and in the Linux Docker check). Every path is under a temp dir.
#![cfg(unix)]

use std::os::unix::fs::symlink;

use super::fake::{fake_home, plist, write_pkg_payload, write_pkg_wrappers, FakeSystem, MACHO};
use super::test_util::TempDir;
use super::*;
use crate::cli_link::{path_block, plan_cli_link, EntryKind, LinkPlan, APP_BUNDLE_ID};

fn steps(pkg: bool, script: bool, forget: bool, path: bool) -> LinkSteps {
    LinkSteps {
        stop_headless: false,
        cleanup: Cleanup {
            remove_pkg_payload: pkg,
            remove_script_extras: script,
            forget_receipt: forget,
        },
        path_targets: if path { vec![".zshrc"] } else { Vec::new() },
    }
}

fn assert_linked(paths: &LinkPaths) {
    for name in LINK_NAMES {
        let target = std::fs::read_link(paths.local_bin.join(name)).expect("link");
        assert_eq!(
            target,
            paths.bundle.join("Contents").join("MacOS").join(name)
        );
        let tmp = paths.local_bin.join(format!(".{name}.nimbus-link"));
        assert!(std::fs::symlink_metadata(tmp).is_err(), "temp link left");
    }
}

#[test]
fn probe_resolves_a_relative_link() {
    let t = TempDir::new("probe-rel");
    let paths = fake_home(&t.0, "12.4.0");
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    let entry = paths.local_bin.join("nimbus");
    symlink(
        "../../Applications/Nimbus.app/Contents/MacOS/nimbus",
        &entry,
    )
    .expect("io");
    let probe = probe_entry(&entry, &paths.local_bin.join("nimbus-gateway")).expect("probe");
    assert!(probe.is_symlink);
    assert!(probe.is_file);
    assert!(probe.head.is_empty(), "a link's target is never read");
    assert!(!probe.sibling_is_file);
    let link = probe.link.expect("link");
    assert!(!link.dangling);
    assert!(link.path.is_absolute());
    assert_eq!(
        link.path,
        paths.bundle.join("Contents").join("MacOS").join("nimbus")
    );
    assert!(probe_entry(&paths.local_bin.join("missing"), &entry).is_none());
}

/// I2: a crash between the two renames leaves `nimbus-gateway` linked into this app and
/// `nimbus` the install.sh binary. The next launch must still finish the job.
#[test]
fn facts_after_a_crash_between_renames_plan_a_link() {
    let t = TempDir::new("facts-crash");
    let paths = fake_home(&t.0, "12.4.0");
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    let macos = paths.bundle.join("Contents").join("MacOS");
    symlink(
        macos.join("nimbus-gateway"),
        paths.local_bin.join("nimbus-gateway"),
    )
    .expect("io");
    std::fs::write(paths.local_bin.join("nimbus"), MACHO).expect("io");
    let mut sys = FakeSystem::new(&[]);
    sys.cli = Some("12.0.0".to_string());
    let f = gather_facts(&sys, &paths, Location::Installed, "12.4.0", None);
    assert_eq!(f.nimbus, EntryKind::ScriptBinary);
    assert_eq!(
        f.gateway,
        EntryKind::Link {
            bundle: paths.bundle.clone(),
            dangling: false,
            version: Some("12.4.0".to_string())
        }
    );
    match plan_cli_link(&f) {
        LinkPlan::Link(s) => {
            assert!(s.stop_headless);
            assert!(s.cleanup.remove_script_extras);
            assert!(!s.cleanup.remove_pkg_payload);
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn facts_read_each_link_bundles_own_plist() {
    let t = TempDir::new("facts-other");
    let paths = fake_home(&t.0, "12.4.0");
    let other = paths.home.join("Downloads").join("Nimbus.app");
    let macos = other.join("Contents").join("MacOS");
    std::fs::create_dir_all(&macos).expect("io");
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    for name in LINK_NAMES {
        std::fs::write(macos.join(name), MACHO).expect("io");
        symlink(macos.join(name), paths.local_bin.join(name)).expect("io");
    }
    std::fs::write(
        other.join("Contents").join("Info.plist"),
        plist(APP_BUNDLE_ID, "13.0.0"),
    )
    .expect("io");
    let sys = FakeSystem::new(&[]);
    let f = gather_facts(&sys, &paths, Location::Installed, "12.4.0", None);
    assert_eq!(
        plan_cli_link(&f),
        LinkPlan::LeaveNewerApp {
            bundle: other.clone(),
            version: "13.0.0".to_string()
        }
    );
    // Another product's bundle is foreign.
    std::fs::write(
        other.join("Contents").join("Info.plist"),
        plist("com.example.other", "1.0.0"),
    )
    .expect("io");
    let f = gather_facts(&sys, &paths, Location::Installed, "12.4.0", None);
    assert_eq!(f.nimbus, EntryKind::Foreign);
}

#[test]
fn execute_links_a_pkg_layout() {
    let t = TempDir::new("exec-pkg");
    let paths = fake_home(&t.0, "12.4.0");
    write_pkg_wrappers(&paths);
    write_pkg_payload(&paths);
    std::fs::write(paths.home.join(".zshrc"), "alias ll='ls -l'").expect("io");
    let sys = FakeSystem::new(&[]);
    assert_eq!(
        execute(&sys, &paths, &steps(true, false, true, true)),
        Ok(())
    );
    assert_linked(&paths);
    assert!(!paths.pkg_root.exists());
    assert!(!paths.local_bin.join("uninstall-nimbus").exists());
    assert_eq!(sys.forgets.get(), 1);
    let zshrc = std::fs::read_to_string(paths.home.join(".zshrc")).expect("io");
    assert!(zshrc.starts_with("alias ll='ls -l'\n"), "{zshrc}");
    assert!(
        zshrc.ends_with(&format!("{}\n", path_block(&paths.local_bin))),
        "{zshrc}"
    );
    let linked = format!(
        "cli-link: linked {} and {} to {}",
        paths.local_bin.join("nimbus").display(),
        paths.local_bin.join("nimbus-gateway").display(),
        paths.bundle.display()
    );
    assert!(sys.logged(&linked), "{:?}", sys.logs.borrow());
    assert!(sys.logged("cli-link: receipt dev.nimbus.headless forgotten"));
    assert!(sys.logged(&format!(
        "cli-link: PATH block added to {}",
        paths.home.join(".zshrc").display()
    )));
    assert_eq!(sys.ps_calls.get(), 0, "no stop was asked for");
    // I2 (Task 4): PATH before the links, cleanup and receipt after them.
    let logs = sys.logs.borrow();
    let at = |prefix: &str| logs.iter().position(|l| l.starts_with(prefix));
    let path_at = at("cli-link: PATH block added to ").expect("path");
    let link_at = at("cli-link: linked ").expect("link");
    let removed_at = at("cli-link: removed ").expect("removed");
    let forgot_at = at("cli-link: receipt ").expect("receipt");
    assert!(
        path_at < link_at && link_at < removed_at && removed_at < forgot_at,
        "{logs:?}"
    );
}

/// I2 (Task 4): a cut after the PATH write but before the links leaves the block and no links,
/// so the next launch still plans a Link; that run's marker check writes no second block.
#[test]
fn a_link_that_fails_after_the_path_write_is_retried_without_a_second_block() {
    let t = TempDir::new("exec-cut");
    let paths = fake_home(&t.0, "12.4.0");
    write_pkg_wrappers(&paths);
    // A non-empty folder where the temp link goes: `remove_file` fails, so linking fails.
    let blocker = paths.local_bin.join(".nimbus-gateway.nimbus-link");
    std::fs::create_dir_all(blocker.join("x")).expect("io");
    let sys = FakeSystem::new(&[]);
    assert!(execute(&sys, &paths, &steps(false, false, false, true)).is_err());
    assert!(!sys.logged("cli-link: linked"));
    let zshrc = paths.home.join(".zshrc");
    let block = path_block(&paths.local_bin);
    assert_eq!(
        std::fs::read_to_string(&zshrc)
            .expect("io")
            .matches(&block)
            .count(),
        1
    );
    std::fs::remove_dir_all(&blocker).expect("io");
    let again = FakeSystem::new(&[]);
    assert_eq!(
        execute(&again, &paths, &steps(false, false, false, true)),
        Ok(())
    );
    assert_linked(&paths);
    assert_eq!(
        std::fs::read_to_string(&zshrc)
            .expect("io")
            .matches(&block)
            .count(),
        1
    );
}

#[test]
fn execute_keeps_a_users_file_in_the_pkg_dir() {
    let t = TempDir::new("exec-keep");
    let paths = fake_home(&t.0, "12.4.0");
    write_pkg_wrappers(&paths);
    write_pkg_payload(&paths);
    let notes = paths.pkg_root.join("bin").join("notes.txt");
    std::fs::write(&notes, b"mine").expect("io");
    let sys = FakeSystem::new(&[]);
    assert_eq!(
        execute(&sys, &paths, &steps(true, false, false, false)),
        Ok(())
    );
    assert_eq!(std::fs::read(&notes).expect("io"), b"mine");
    assert!(!paths.pkg_root.join("bin").join("nimbus").exists());
    assert_eq!(sys.forgets.get(), 0);
}

#[test]
fn execute_removes_script_extras_only() {
    let t = TempDir::new("exec-script");
    let paths = fake_home(&t.0, "12.4.0");
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    for f in ["nimbus", "nimbus-gateway"] {
        std::fs::write(paths.local_bin.join(f), MACHO).expect("io");
    }
    for f in ["vec0.dylib", "libsqlite3.dylib", "other.sh"] {
        std::fs::write(paths.local_bin.join(f), b"x").expect("io");
    }
    let sys = FakeSystem::new(&[]);
    assert_eq!(
        execute(&sys, &paths, &steps(false, true, false, false)),
        Ok(())
    );
    assert_linked(&paths);
    assert!(!paths.local_bin.join("vec0.dylib").exists());
    assert!(!paths.local_bin.join("libsqlite3.dylib").exists());
    assert!(paths.local_bin.join("other.sh").exists());
}

#[test]
fn execute_keeps_the_dylibs_without_a_script_binary() {
    let t = TempDir::new("exec-noscript");
    let paths = fake_home(&t.0, "12.4.0");
    write_pkg_wrappers(&paths);
    std::fs::write(paths.local_bin.join("vec0.dylib"), b"x").expect("io");
    let sys = FakeSystem::new(&[]);
    assert_eq!(
        execute(&sys, &paths, &steps(true, false, false, false)),
        Ok(())
    );
    assert!(paths.local_bin.join("vec0.dylib").exists());
}

#[test]
fn execute_is_a_no_op_twice() {
    let t = TempDir::new("exec-twice");
    let paths = fake_home(&t.0, "12.4.0");
    write_pkg_wrappers(&paths);
    let sys = FakeSystem::new(&[]);
    assert_eq!(
        execute(&sys, &paths, &steps(true, false, false, true)),
        Ok(())
    );
    let f = gather_facts(
        &sys,
        &paths,
        Location::Installed,
        "12.4.0",
        Some("/bin/zsh"),
    );
    assert!(
        matches!(plan_cli_link(&f), LinkPlan::UpToDate { .. }),
        "{f:?}"
    );
    assert_eq!(f.rc_markers, vec![(".zshrc", true)]);
}

#[test]
fn execute_writes_the_path_block_once() {
    let t = TempDir::new("exec-path");
    let paths = fake_home(&t.0, "12.4.0");
    let sys = FakeSystem::new(&[]);
    let mut s = steps(false, false, false, true);
    s.path_targets = vec![".zshrc", ".bashrc"];
    assert_eq!(execute(&sys, &paths, &s), Ok(()));
    // The second run re-checks the marker right before appending.
    assert_eq!(execute(&sys, &paths, &s), Ok(()));
    for rc in [".zshrc", ".bashrc"] {
        let text = std::fs::read_to_string(paths.home.join(rc)).expect("created");
        assert_eq!(text, format!("\n{}\n", path_block(&paths.local_bin)));
    }
}

#[test]
fn execute_recovers_from_a_stale_temp_link() {
    let t = TempDir::new("exec-stale");
    let paths = fake_home(&t.0, "12.4.0");
    write_pkg_wrappers(&paths);
    symlink(
        "/nonexistent/anywhere",
        paths.local_bin.join(".nimbus.nimbus-link"),
    )
    .expect("io");
    let sys = FakeSystem::new(&[]);
    assert_eq!(
        execute(&sys, &paths, &steps(false, false, false, false)),
        Ok(())
    );
    assert_linked(&paths);
}

#[test]
fn failed_stop_links_nothing() {
    let t = TempDir::new("exec-stopfail");
    let paths = fake_home(&t.0, "12.4.0");
    write_pkg_wrappers(&paths);
    let exe = paths.headless_gateway_exes()[0].clone();
    let sys = FakeSystem::new(&[super::fake::ps_line(super::fake::PID, &exe)]);
    let mut s = steps(true, false, true, true);
    s.stop_headless = true;
    assert!(execute(&sys, &paths, &s).is_err());
    for name in LINK_NAMES {
        let bytes = std::fs::read(paths.local_bin.join(name)).expect("io");
        assert_eq!(bytes, super::fake::pkg_wrapper(name).into_bytes());
        let tmp = paths.local_bin.join(format!(".{name}.nimbus-link"));
        assert!(std::fs::symlink_metadata(tmp).is_err());
    }
    assert_eq!(sys.forgets.get(), 0);
    assert!(!paths.home.join(".zshrc").exists());
    assert!(!sys.logged("cli-link: linked"));
}
