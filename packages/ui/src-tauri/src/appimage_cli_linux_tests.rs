//! The cache copy and its pruning, in a temp folder (Linux only, as the module is).

use std::os::unix::fs::PermissionsExt;

use super::*;
use crate::cli_link::test_util::TempDir;

const ID: &str = "0123456789abcdef";
const OTHER: &str = "fedcba9876543210";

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

/// A canonical, existing cache parent in `t`.
fn parent(t: &TempDir) -> PathBuf {
    let p = t.0.join("cache");
    std::fs::create_dir_all(&p).expect("io");
    std::fs::canonicalize(p).expect("io")
}

fn names(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir)
        .expect("io")
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    v.sort();
    v
}

/// Far enough ahead that every folder made by the test counts as old.
fn future() -> SystemTime {
    SystemTime::now() + Duration::from_secs(60)
}

#[test]
fn a_copy_holds_every_file_with_its_mode_and_leaves_no_stage() {
    let t = TempDir::new("cli-copy");
    let src = mount(&t);
    let parent = parent(&t);
    let dir = parent.join(ID);
    make_copy(&parent, &dir, &src).expect("copied");
    assert!(usable(&dir));
    for (_, name) in src.files() {
        let f = dir.join(name);
        assert_eq!(std::fs::read_to_string(&f).expect("io"), name);
        let mode = std::fs::metadata(&f).expect("io").permissions().mode();
        assert_eq!(mode & 0o777, 0o755, "{name}");
    }
    assert_eq!(names(&parent), [ID]);
}

#[test]
fn a_copy_that_already_exists_is_reused_and_a_missing_source_fails_cleanly() {
    let t = TempDir::new("cli-copy-race");
    let src = mount(&t);
    let parent = parent(&t);
    let dir = parent.join(ID);
    make_copy(&parent, &dir, &src).expect("first");
    // A second command finds the folder there: its rename fails and the copy is used.
    make_copy(&parent, &dir, &src).expect("second");
    assert_eq!(names(&parent), [ID]);

    std::fs::remove_file(src.resources.join("vec0.so")).expect("io");
    let other = parent.join(OTHER);
    assert!(make_copy(&parent, &other, &src).is_err());
    assert!(!other.exists());
    assert_eq!(names(&parent), [ID], "no stage left");
}

#[test]
fn an_incomplete_copy_is_replaced() {
    let t = TempDir::new("cli-copy-repair");
    let src = mount(&t);
    let parent = parent(&t);
    let dir = parent.join(ID);
    make_copy(&parent, &dir, &src).expect("first");
    std::fs::remove_file(dir.join("nimbus-channel")).expect("io");
    assert!(!usable(&dir));
    make_copy(&parent, &dir, &src).expect("repaired");
    assert!(usable(&dir));
    assert_eq!(names(&parent), [ID]);
}

#[test]
fn prune_removes_old_other_copies_and_dead_stages_and_keeps_the_rest() {
    let t = TempDir::new("cli-prune");
    let parent = parent(&t);
    let live_stage = format!(".stage.{}.1", std::process::id());
    for name in [ID, OTHER, ".stage.2147483640.5", &live_stage, "notes"] {
        std::fs::create_dir_all(parent.join(name)).expect("io");
    }
    prune(&parent, ID, &[], future());
    assert_eq!(names(&parent), {
        let mut v = vec![ID.to_string(), live_stage, "notes".to_string()];
        v.sort();
        v
    });
}

#[test]
fn prune_keeps_a_copy_in_use_or_within_its_grace_period() {
    let t = TempDir::new("cli-prune-keep");
    let parent = parent(&t);
    std::fs::create_dir_all(parent.join(OTHER)).expect("io");
    let listing = format!(
        "42 {}\n",
        parent.join(OTHER).join("nimbus-gateway").display()
    );
    prune(&parent, ID, &running_exes(&listing), future());
    assert_eq!(names(&parent), [OTHER], "a running gateway's copy stays");
    // Made just now: younger than the cutoff an hour back.
    prune(&parent, ID, &[], SystemTime::now() - PRUNE_GRACE);
    assert_eq!(names(&parent), [OTHER], "a new copy stays");
}

#[test]
fn the_running_exes_and_the_stage_pid_are_parsed() {
    assert_eq!(
        running_exes("1 /a/b\n22 /c d/e\nbad\n"),
        [PathBuf::from("/a/b"), PathBuf::from("/c d/e")]
    );
    assert_eq!(stage_pid(".stage.123.456"), Some(123));
    assert_eq!(stage_pid(".stage.x.456"), None);
    assert_eq!(stage_pid(ID), None);
}
