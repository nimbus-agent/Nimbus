use super::*;
use std::path::{Path, PathBuf};

fn p(s: &str) -> PathBuf {
    PathBuf::from(s)
}

// ---- where the app runs from (R-LOCATION) ----

#[test]
fn location_allowlists_the_two_applications_dirs() {
    let home = Path::new("/Users/u");
    let at = |s: &str| install_location(Some(Path::new(s)), home);
    assert_eq!(at("/Applications/Nimbus.app"), Location::Installed);
    assert_eq!(at("/Applications/Tools/Nimbus.app"), Location::Installed);
    assert_eq!(at("/Users/u/Applications/Nimbus.app"), Location::Installed);
    assert_eq!(at("/Volumes/Nimbus/Nimbus.app"), Location::DiskImage);
    assert_eq!(
        at("/private/var/folders/wk/x/T/AppTranslocation/C863FADC/d/Nimbus.app"),
        Location::Translocated
    );
    assert_eq!(at("/Users/u/Downloads/Nimbus.app"), Location::Elsewhere);
    assert_eq!(at("/ApplicationsX/Nimbus.app"), Location::Elsewhere);
    assert_eq!(at("/Users/uu/Applications/Nimbus.app"), Location::Elsewhere);
    assert_eq!(install_location(None, home), Location::NotABundle);
}

#[test]
fn location_log_names() {
    let names: Vec<&str> = [
        Location::Installed,
        Location::DiskImage,
        Location::Translocated,
        Location::Elsewhere,
        Location::NotABundle,
    ]
    .into_iter()
    .map(Location::log_name)
    .collect();
    assert_eq!(
        names,
        [
            "installed",
            "disk-image",
            "translocated",
            "elsewhere",
            "not-a-bundle"
        ]
    );
}

#[test]
fn bundle_of_exe_needs_contents_macos() {
    assert_eq!(
        bundle_of_exe(Path::new("/A/Nimbus.app/Contents/MacOS/nimbus-desktop")),
        Some(p("/A/Nimbus.app"))
    );
    assert_eq!(
        bundle_of_exe(Path::new("/A/target/release/nimbus-desktop")),
        None
    );
    assert_eq!(
        bundle_of_exe(Path::new("/A/Nimbus/Contents/MacOS/nimbus-desktop")),
        None
    );
}

#[test]
fn constants_are_the_spec_values() {
    assert_eq!(PKG_RECEIPT_ID, "dev.nimbus.headless");
    assert_eq!(LINK_NAMES, ["nimbus-gateway", "nimbus"]);
    assert_eq!(PATH_BEGIN, "# >>> nimbus PATH >>>");
    assert_eq!(PATH_END, "# <<< nimbus PATH <<<");
    assert_eq!(RC_CANDIDATES, [".zshrc", ".bash_profile", ".bashrc"]);
    assert_eq!(
        RC_MARKER_FILES,
        [
            ".zshrc",
            ".zprofile",
            ".bash_profile",
            ".bashrc",
            ".profile"
        ]
    );
    assert_eq!(RC_FALLBACK, ".profile");
}

// ---- what each ~/.local/bin entry is (R-IDENTIFY) ----

const PKG_WRAPPER_NIMBUS: &str = "#!/bin/sh\nexport NIMBUS_DISTRIBUTION_CHANNEL=pkg\nexport NIMBUS_UPDATER_DISABLE=1\nexec \"${HOME}/.local/nimbus/bin/nimbus\" \"$@\"\n";
const PKG_WRAPPER_GATEWAY: &str = "#!/bin/sh\nexport NIMBUS_DISTRIBUTION_CHANNEL=pkg\nexport NIMBUS_UPDATER_DISABLE=1\nexec \"${HOME}/.local/nimbus/bin/nimbus-gateway\" \"$@\"\n";

fn symlink_probe(target: &str, dangling: bool) -> EntryProbe {
    EntryProbe {
        is_symlink: true,
        link: Some(LinkTarget {
            path: p(target),
            dangling,
        }),
        is_file: !dangling,
        head: Vec::new(),
        sibling_is_file: false,
    }
}

fn file_probe(head: &[u8], sibling_is_file: bool) -> EntryProbe {
    EntryProbe {
        is_symlink: false,
        link: None,
        is_file: true,
        head: head.to_vec(),
        sibling_is_file,
    }
}

#[test]
fn classify() {
    let live = symlink_probe("/Applications/Nimbus.app/Contents/MacOS/nimbus", false);
    assert_eq!(
        classify_entry("nimbus", Some(&live), Some("12.4.0")),
        EntryKind::Link {
            bundle: p("/Applications/Nimbus.app"),
            dangling: false,
            version: Some("12.4.0".to_string()),
        }
    );
    let gone = symlink_probe("/Applications/Nimbus.app/Contents/MacOS/nimbus", true);
    assert_eq!(
        classify_entry("nimbus", Some(&gone), None),
        EntryKind::Link {
            bundle: p("/Applications/Nimbus.app"),
            dangling: true,
            version: None,
        }
    );
    // A link into a bundle, but to the other name, is not ours.
    let crossed = symlink_probe(
        "/Applications/Nimbus.app/Contents/MacOS/nimbus-gateway",
        false,
    );
    assert_eq!(
        classify_entry("nimbus", Some(&crossed), None),
        EntryKind::Foreign
    );
    let repo = symlink_probe("/Users/u/src/Nimbus/dist/nimbus", false);
    assert_eq!(
        classify_entry("nimbus", Some(&repo), None),
        EntryKind::Foreign
    );
    let unreadable = EntryProbe {
        link: None,
        ..symlink_probe("/x", false)
    };
    assert_eq!(
        classify_entry("nimbus", Some(&unreadable), None),
        EntryKind::Foreign
    );

    let wrapper = file_probe(PKG_WRAPPER_NIMBUS.as_bytes(), false);
    assert_eq!(
        classify_entry("nimbus", Some(&wrapper), None),
        EntryKind::PkgWrapper
    );
    let gw_wrapper = file_probe(PKG_WRAPPER_GATEWAY.as_bytes(), false);
    assert_eq!(
        classify_entry("nimbus-gateway", Some(&gw_wrapper), None),
        EntryKind::PkgWrapper
    );
    assert_eq!(
        classify_entry("nimbus", Some(&gw_wrapper), None),
        EntryKind::Foreign
    );

    for magic in [
        [0xcf, 0xfa, 0xed, 0xfe],
        [0xce, 0xfa, 0xed, 0xfe],
        [0xca, 0xfe, 0xba, 0xbe],
    ] {
        let mut head = magic.to_vec();
        head.extend_from_slice(&[0x07, 0x00, 0x00, 0x01]);
        assert_eq!(
            classify_entry("nimbus", Some(&file_probe(&head, true)), None),
            EntryKind::ScriptBinary
        );
        assert_eq!(
            classify_entry("nimbus", Some(&file_probe(&head, false)), None),
            EntryKind::Foreign
        );
    }
    assert_eq!(
        classify_entry("nimbus", Some(&file_probe(&[0xcf, 0xfa], true)), None),
        EntryKind::Foreign
    );

    let text = file_probe(b"#!/bin/sh\necho hello\n", true);
    assert_eq!(
        classify_entry("nimbus", Some(&text), None),
        EntryKind::Foreign
    );
    let dir = EntryProbe {
        is_file: false,
        ..file_probe(PKG_WRAPPER_NIMBUS.as_bytes(), true)
    };
    assert_eq!(
        classify_entry("nimbus", Some(&dir), None),
        EntryKind::Foreign
    );
    assert_eq!(classify_entry("nimbus", None, None), EntryKind::Absent);
}

/// A unique temp dir, removed on drop. Never the real HOME.
struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let d =
            std::env::temp_dir().join(format!("nimbus-cli-link-{tag}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&d).expect("io");
        Self(d)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn probe_link_target_is_none_for_a_regular_file_or_a_missing_entry() {
    let t = TempDir::new("plain");
    let file = t.0.join("nimbus");
    std::fs::write(&file, b"x").expect("io");
    assert_eq!(probe_link_target(&file), None);
    assert_eq!(probe_link_target(&t.0.join("missing")), None);
}

#[cfg(unix)]
#[test]
fn probe_link_target_resolves_relative_targets_and_decides_dangling() {
    use std::os::unix::fs::symlink;
    let t = TempDir::new("links");
    let macos = t.0.join("Nimbus.app").join("Contents").join("MacOS");
    std::fs::create_dir_all(&macos).expect("io");
    std::fs::write(macos.join("nimbus"), b"bin").expect("io");
    let bin = t.0.join("bin");
    std::fs::create_dir_all(&bin).expect("io");

    // A relative target resolves against the link's own directory and is canonicalized.
    let rel = bin.join("nimbus");
    symlink("../Nimbus.app/Contents/MacOS/nimbus", &rel).expect("io");
    let got = probe_link_target(&rel).expect("a link");
    let want = std::fs::canonicalize(macos.join("nimbus")).expect("io");
    assert_eq!(
        got,
        LinkTarget {
            path: want.clone(),
            dangling: false
        }
    );

    // An absolute dangling target is kept as written.
    let gone = t.0.join("Gone.app/Contents/MacOS/nimbus-gateway");
    let dang = bin.join("nimbus-gateway");
    symlink(&gone, &dang).expect("io");
    assert_eq!(
        probe_link_target(&dang),
        Some(LinkTarget {
            path: gone,
            dangling: true
        })
    );

    // A relative dangling target is still made absolute.
    let rel_dang = bin.join("other");
    symlink("missing/nimbus", &rel_dang).expect("io");
    assert_eq!(
        probe_link_target(&rel_dang),
        Some(LinkTarget {
            path: bin.join("missing/nimbus"),
            dangling: true
        })
    );

    // The probe's output classifies as a link into that bundle.
    let probe = EntryProbe {
        is_symlink: true,
        link: probe_link_target(&rel),
        is_file: true,
        head: Vec::new(),
        sibling_is_file: false,
    };
    let bundle = want
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .expect("bundle")
        .to_path_buf();
    assert_eq!(
        classify_entry("nimbus", Some(&probe), Some("1.0.0")),
        EntryKind::Link {
            bundle,
            dangling: false,
            version: Some("1.0.0".to_string())
        }
    );
}
