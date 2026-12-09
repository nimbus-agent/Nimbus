//! The cache copy and its pruning, in a temp folder (Linux only, as the module is).

use std::os::unix::fs::PermissionsExt;

use super::*;
use crate::cli_link::test_util::TempDir;

/// A fake mounted AppImage: `<root>/usr/bin` and `<root>/usr/lib/Nimbus` with every copied file.
fn mount(t: &TempDir) -> CliSource {
    let src = CliSource::beside(&t.0.join("mnt/usr/bin/nimbus-desktop")).expect("layout");
    std::fs::create_dir_all(&src.bin).expect("io");
    std::fs::create_dir_all(&src.resources).expect("io");
    for (path, name) in src.files() {
        std::fs::write(&path, name).expect("io");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("io");
    }
    src
}

#[test]
fn a_copy_holds_every_file_with_its_mode_and_leaves_no_stage() {
    let t = TempDir::new("cli-copy");
    let src = mount(&t);
    let parent = t.0.join("cache");
    let dir = parent.join("0123456789abcdef");
    make_copy(&parent, &dir, &src).expect("copied");
    assert!(usable(&dir));
    for (_, name) in src.files() {
        let f = dir.join(name);
        assert_eq!(std::fs::read_to_string(&f).expect("io"), name);
        let mode = std::fs::metadata(&f).expect("io").permissions().mode();
        assert_eq!(mode & 0o777, 0o755, "{name}");
    }
    let names: Vec<String> = std::fs::read_dir(&parent)
        .expect("io")
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, ["0123456789abcdef"]);
}

#[test]
fn a_copy_that_already_exists_is_reused_and_a_missing_source_fails_cleanly() {
    let t = TempDir::new("cli-copy-race");
    let src = mount(&t);
    let parent = t.0.join("cache");
    let dir = parent.join("0123456789abcdef");
    make_copy(&parent, &dir, &src).expect("first");
    // A second command finds the folder there: its rename fails and the copy is used.
    make_copy(&parent, &dir, &src).expect("second");
    assert_eq!(std::fs::read_dir(&parent).expect("io").count(), 1);

    std::fs::remove_file(src.resources.join("vec0.so")).expect("io");
    let other = parent.join("fedcba9876543210");
    assert!(make_copy(&parent, &other, &src).is_err());
    assert!(!other.exists());
    assert_eq!(std::fs::read_dir(&parent).expect("io").count(), 1, "no stage left");
}

#[test]
fn prune_removes_other_copies_and_dead_stages_and_keeps_the_rest() {
    let t = TempDir::new("cli-prune");
    let parent = t.0.join("cache");
    let keep = "0123456789abcdef";
    let live_stage = format!(".stage.{}.1", std::process::id());
    for name in [keep, "fedcba9876543210", ".stage.2147483640.5", &live_stage, "notes"] {
        std::fs::create_dir_all(parent.join(name)).expect("io");
    }
    prune(&parent, keep);
    let mut left: Vec<String> = std::fs::read_dir(&parent)
        .expect("io")
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    left.sort();
    let mut expected = vec![keep.to_string(), live_stage, "notes".to_string()];
    expected.sort();
    assert_eq!(left, expected);
}

#[test]
fn the_stage_pid_is_read_from_its_name() {
    assert_eq!(stage_pid(".stage.123.456"), Some(123));
    assert_eq!(stage_pid(".stage.x.456"), None);
    assert_eq!(stage_pid("0123456789abcdef"), None);
}
