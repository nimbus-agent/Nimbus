//! The first-launch step evaluated against a real temp home: links, the up-to-date cleanup and
//! the PATH retry. Unix only (the links are symlinks). A child of `first_launch_tests`.

use super::*;

/// A fake installed bundle with `Contents/MacOS/{nimbus,nimbus-gateway}` and our plist,
/// returned canonical (as the app canonicalizes its own path).
fn fake_bundle(home: &Path) -> PathBuf {
    let bundle = home.join("Applications").join("Nimbus.app");
    let macos = bundle.join("Contents").join("MacOS");
    std::fs::create_dir_all(&macos).expect("io");
    for name in ["nimbus", "nimbus-gateway"] {
        std::fs::write(macos.join(name), b"bin").expect("io");
    }
    let plist = format!(
        "<plist><dict><key>CFBundleIdentifier</key><string>{}</string><key>CFBundleShortVersionString</key><string>12.3.0</string></dict></plist>",
        crate::cli_link::APP_BUNDLE_ID
    );
    std::fs::write(bundle.join("Contents").join("Info.plist"), plist).expect("io");
    std::fs::canonicalize(&bundle).expect("io")
}

#[test]
fn evaluate_links_a_clean_home() {
    let t = TempDir::new("fl-link");
    let sys = LogOnly::default();
    let home = std::fs::canonicalize(&t.0).expect("io");
    let paths = LinkPaths::new(&home, &fake_bundle(&home));
    let ev = evaluate(
        &sys,
        &paths,
        Location::Installed,
        "12.3.0",
        Some("/bin/zsh"),
    );
    assert_eq!(ev.executed, Some(Ok(())));
    let target = std::fs::read_link(paths.local_bin.join("nimbus")).expect("io");
    assert_eq!(target, paths.bundle.join("Contents/MacOS/nimbus"));
    assert!(
        sys.logs()
            .iter()
            .any(|l| l.starts_with("cli-link: linked ")),
        "{:?}",
        sys.logs()
    );
}

#[test]
fn evaluate_up_to_date_still_runs_the_cleanup() {
    let t = TempDir::new("fl-uptodate");
    let sys = LogOnly::default();
    let home = std::fs::canonicalize(&t.0).expect("io");
    let paths = LinkPaths::new(&home, &fake_bundle(&home));
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    for name in ["nimbus", "nimbus-gateway"] {
        let target = paths.bundle.join("Contents").join("MacOS").join(name);
        std::os::unix::fs::symlink(target, paths.local_bin.join(name)).expect("io");
    }
    let leftover = paths.pkg_root.join("bin").join("nimbus");
    std::fs::create_dir_all(leftover.parent().expect("parent")).expect("io");
    std::fs::write(&leftover, b"old").expect("io");
    let ev = evaluate(&sys, &paths, Location::Installed, "12.3.0", None);
    assert!(
        matches!(ev.plan, LinkPlan::UpToDate { .. }),
        "{:?}",
        ev.plan
    );
    assert_eq!(ev.executed, None);
    assert!(!leftover.exists());
    let logs = sys.logs();
    assert_eq!(logs[0], "cli-link: up to date");
    assert!(
        logs.contains(&format!("cli-link: removed {}", leftover.display())),
        "{logs:?}"
    );
}

#[test]
fn evaluate_up_to_date_retries_a_missing_path_block_once() {
    // The link launch's PATH append failed (no .zshrc was written); a later launch writes it,
    // and the launch after that adds nothing.
    let t = TempDir::new("fl-pathretry");
    let sys = LogOnly::default();
    let home = std::fs::canonicalize(&t.0).expect("io");
    let paths = LinkPaths::new(&home, &fake_bundle(&home));
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    for name in ["nimbus", "nimbus-gateway"] {
        let target = paths.bundle.join("Contents").join("MacOS").join(name);
        std::os::unix::fs::symlink(target, paths.local_bin.join(name)).expect("io");
    }
    let zshrc = home.join(".zshrc");
    for _ in 0..2 {
        let ev = evaluate(
            &sys,
            &paths,
            Location::Installed,
            "12.3.0",
            Some("/bin/zsh"),
        );
        assert!(
            matches!(ev.plan, LinkPlan::UpToDate { .. }),
            "{:?}",
            ev.plan
        );
    }
    let text = std::fs::read_to_string(&zshrc).expect("io");
    assert_eq!(text.matches("# >>> nimbus PATH >>>").count(), 1, "{text}");
    let added = format!("cli-link: PATH block added to {}", zshrc.display());
    assert_eq!(
        sys.logs().iter().filter(|l| **l == added).count(),
        1,
        "{:?}",
        sys.logs()
    );
}
