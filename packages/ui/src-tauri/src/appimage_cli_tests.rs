//! The `--cli` intercept's pure parts: the flag, the cache location, the copy id, the layout and
//! the environment scrub.

use super::*;

fn os(args: &[&str]) -> Vec<OsString> {
    args.iter().map(OsString::from).collect()
}

#[test]
fn only_a_first_argument_of_cli_selects_the_cli() {
    assert!(wants_cli(&os(&["Nimbus", "--cli", "status"])));
    assert!(wants_cli(&os(&["Nimbus", "--cli"])));
    assert!(!wants_cli(&os(&["Nimbus"])));
    assert!(!wants_cli(&os(&["Nimbus", "--hidden", "--cli"])));
    assert!(!wants_cli(&os(&["Nimbus", "--cli=status"])));
}

/// Unix: `/x` is not absolute on Windows.
#[cfg(unix)]
#[test]
fn the_cache_root_follows_xdg_only_when_absolute() {
    let home = OsStr::new("/home/u");
    assert_eq!(
        cache_root(Some(OsStr::new("/var/cache/u")), Some(home)),
        PathBuf::from("/var/cache/u")
    );
    assert_eq!(
        cache_root(Some(OsStr::new("rel/cache")), Some(home)),
        PathBuf::from("/home/u/.cache")
    );
    assert_eq!(
        cache_root(None, Some(home)),
        PathBuf::from("/home/u/.cache")
    );
    assert_eq!(cache_root(None, None), PathBuf::from("/nonexistent/.cache"));
}

#[test]
fn the_copy_id_is_stable_and_changes_with_each_input() {
    let base = copy_id(1000, 1_700_000_000, 5, 42);
    assert_eq!(base, copy_id(1000, 1_700_000_000, 5, 42));
    assert!(is_copy_id(&base));
    for other in [
        copy_id(1001, 1_700_000_000, 5, 42),
        copy_id(1000, 1_700_000_001, 5, 42),
        copy_id(1000, 1_700_000_000, 6, 42),
        copy_id(1000, 1_700_000_000, 5, 43),
    ] {
        assert_ne!(base, other);
    }
}

#[test]
fn only_sixteen_lowercase_hex_digits_are_a_copy_id() {
    assert!(is_copy_id("0123456789abcdef"));
    assert!(!is_copy_id("0123456789ABCDEF"));
    assert!(!is_copy_id("0123456789abcde"));
    assert!(!is_copy_id(".stage.12.34"));
}

#[test]
fn the_layout_is_usr_bin_and_usr_lib_nimbus() {
    let src = CliSource::beside(Path::new("/tmp/.mount_x/usr/bin/nimbus-desktop")).expect("layout");
    assert_eq!(src.bin, PathBuf::from("/tmp/.mount_x/usr/bin"));
    assert_eq!(src.resources, PathBuf::from("/tmp/.mount_x/usr/lib/Nimbus"));
    let names: Vec<&str> = src.files().iter().map(|(_, n)| *n).collect();
    assert_eq!(
        names,
        [
            "nimbus",
            "nimbus-gateway",
            "nimbus-sandbox-helper",
            "vec0.so",
            "nimbus-channel"
        ]
    );
    assert_eq!(
        src.files()[3].0,
        PathBuf::from("/tmp/.mount_x/usr/lib/Nimbus/vec0.so")
    );
}

#[test]
fn entries_into_the_mount_are_scrubbed_and_the_rest_kept() {
    let dir = "/tmp/.mount_abc";
    assert_eq!(
        scrub_appdir("/tmp/.mount_abc/usr/lib:/usr/lib", dir),
        Some("/usr/lib".to_string())
    );
    assert_eq!(scrub_appdir("/tmp/.mount_abc", dir), None);
    assert_eq!(scrub_appdir("/tmp/.mount_abc/usr/share", dir), None);
    // Unchanged when nothing points into the mount, even a sibling with the same prefix.
    assert_eq!(
        scrub_appdir("/tmp/.mount_abcd/x:/usr", dir),
        Some("/tmp/.mount_abcd/x:/usr".to_string())
    );
    assert_eq!(
        scrub_appdir("plain value", dir),
        Some("plain value".to_string())
    );
    assert_eq!(scrub_appdir("anything", ""), Some("anything".to_string()));
}
