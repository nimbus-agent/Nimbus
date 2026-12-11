//! IPC secrets S5: the private socket folder in the desktop bridge (`gateway_endpoint.rs`). The
//! expected paths are the parity table in `scripts/ci/socket-dir-parity.test.ts`, carried verbatim.

use super::tests::env_of;
#[cfg(unix)]
use super::tests::temp_data_dir;
use super::*;

// ── the private socket folder (IPC secrets S5; parity table in scripts/ci/socket-dir-parity.test.ts) ──

#[test]
fn default_socket_folders_match_the_parity_table() {
    let dir = |os: Os, pairs: &[(&str, &str)], euid: u32, tmp: &str| {
        let mut all: Vec<(&str, &str)> = pairs.to_vec();
        all.push(("TMPDIR", tmp));
        default_socket_dir(os, &env_of(&all), euid)
    };
    assert_eq!(dir(Os::Linux, &[], 1000, "/tmp"), "/tmp/nimbus-1000");
    assert_eq!(
        dir(Os::Linux, &[("XDG_RUNTIME_DIR", "")], 1000, "/var/tmp"),
        "/var/tmp/nimbus-1000"
    );
    assert_eq!(
        dir(
            Os::Linux,
            &[("XDG_RUNTIME_DIR", "/run/user/1000")],
            1000,
            "/tmp"
        ),
        "/run/user/1000"
    );
    // macOS: TMPDIR is the chosen folder itself, so the table's "unset" rows pass none.
    let mac = |pairs: &[(&str, &str)]| default_socket_dir(Os::Mac, &env_of(pairs), 501);
    assert_eq!(mac(&[]), "/tmp/nimbus-501");
    assert_eq!(mac(&[("TMPDIR", "")]), "/tmp/nimbus-501");
    assert_eq!(
        mac(&[("TMPDIR", "/var/folders/ab/T/")]),
        "/var/folders/ab/T/"
    );
}

#[test]
fn which_socket_paths_are_checked_any_folder_named_nimbus_euid() {
    let linux = |p: &str| private_socket_dir_for(p, Os::Linux, 1000);
    let some = |s: &str| Some(s.to_string());
    assert_eq!(
        linux("/tmp/nimbus-1000/nimbus-gateway.sock"),
        some("/tmp/nimbus-1000")
    );
    // Whatever TMPDIR the gateway used: this process need not agree on the temp folder.
    assert_eq!(
        linux("/var/tmp/nimbus-1000/nimbus-gateway.sock"),
        some("/var/tmp/nimbus-1000")
    );
    assert_eq!(
        linux("/home/u/nimbus-1000/x.sock"),
        some("/home/u/nimbus-1000")
    );
    assert_eq!(linux("/run/user/1000/nimbus-gateway.sock"), None);
    assert_eq!(linux("/tmp/nimbus-1000/./x.sock"), some("/tmp/nimbus-1000"));
    assert_eq!(
        linux("/tmp/nimbus-1000/../nimbus-1000/x.sock"),
        some("/tmp/nimbus-1000")
    );
    assert_eq!(
        linux("/tmp/nimbus-1000/nimbus-gateway-demo-abc123.sock"),
        some("/tmp/nimbus-1000")
    );
    assert_eq!(linux("/tmp/nimbus-1001/x.sock"), None);
    assert_eq!(linux("/tmp/nimbus-10000/x.sock"), None);
    // Linux is case-sensitive: a case variant is a different folder.
    assert_eq!(linux("/tmp/NIMBUS-1000/x.sock"), None);
    let mac = |p: &str| private_socket_dir_for(p, Os::Mac, 501);
    assert_eq!(
        mac("/tmp/nimbus-501/nimbus-gateway.sock"),
        some("/tmp/nimbus-501")
    );
    assert_eq!(
        mac("/private/tmp/nimbus-501/x.sock"),
        some("/private/tmp/nimbus-501")
    );
    assert_eq!(mac("/var/folders/ab/T/nimbus-gateway.sock"), None);
    // macOS volumes are case-insensitive by default: a case variant names the same folder.
    assert_eq!(mac("/tmp/NIMBUS-501/x.sock"), some("/tmp/NIMBUS-501"));
    assert_eq!(
        private_socket_dir_for(r"\\.\pipe\nimbus-gateway", Os::Windows, 0),
        None
    );
}

#[test]
fn a_relative_tmpdir_still_yields_a_folder_the_check_recognises() {
    let dir = default_socket_dir(Os::Linux, &env_of(&[("TMPDIR", "tmp")]), 1000);
    let sock = format!("{dir}/nimbus-gateway.sock");
    assert!(private_socket_dir_for(&sock, Os::Linux, 1000).is_some());
}

#[cfg(unix)]
#[test]
fn the_private_folder_check_gives_each_reason_in_the_fixed_order() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let root = temp_data_dir("s5");
    let euid = current_euid();
    let mk = |name: &str, mode: u32| {
        let d = root.join(name);
        std::fs::create_dir(&d).expect("mkdir");
        std::fs::set_permissions(&d, std::fs::Permissions::from_mode(mode)).expect("chmod");
        d
    };
    assert_eq!(check_private_socket_dir(&mk("ok", 0o700), euid), None);
    assert_eq!(
        check_private_socket_dir(&mk("wide", 0o755), euid).as_deref(),
        Some("mode 755")
    );
    assert_eq!(
        check_private_socket_dir(&mk("none", 0o000), euid).as_deref(),
        Some("mode 000")
    );
    symlink(root.join("ok"), root.join("link")).expect("symlink");
    assert_eq!(
        check_private_socket_dir(&root.join("link"), euid).as_deref(),
        Some("a symbolic link")
    );
    symlink(root.join("gone"), root.join("dangling")).expect("symlink");
    assert_eq!(
        check_private_socket_dir(&root.join("dangling"), euid).as_deref(),
        Some("a symbolic link")
    );
    std::fs::write(root.join("file"), "").expect("write");
    assert_eq!(
        check_private_socket_dir(&root.join("file"), euid).as_deref(),
        Some("not a directory")
    );
    assert_eq!(
        check_private_socket_dir(&root.join("ok"), euid + 1),
        Some(format!("owned by uid {euid}"))
    );
    assert_eq!(
        check_private_socket_dir(&root.join("absent"), euid).as_deref(),
        Some("missing")
    );
    let _ = std::fs::set_permissions(root.join("none"), std::fs::Permissions::from_mode(0o700));
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn a_socket_in_an_unsafe_private_socket_folder_is_refused_with_the_fix() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = temp_data_dir("s5-refuse");
    let euid = current_euid();
    let dir = tmp.join(format!("nimbus-{euid}"));
    std::fs::create_dir(&dir).expect("mkdir");
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    let sock = dir.join("nimbus-gateway.sock");
    let sock = sock.to_string_lossy();
    let msg = socket_folder_refusal(&sock, Os::Linux, euid).expect("refused");
    assert!(
        msg.starts_with(&format!("Refusing to connect to {sock}: ")),
        "{msg}"
    );
    assert!(msg.contains("(mode 755)"), "{msg}");
    assert!(msg.contains("XDG_RUNTIME_DIR"), "{msg}");
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).expect("chmod");
    assert_eq!(socket_folder_refusal(&sock, Os::Linux, euid), None);
    std::fs::remove_dir_all(&dir).expect("rm");
    // Missing: the gateway is simply not running; the dial reports that, not this check.
    assert_eq!(socket_folder_refusal(&sock, Os::Linux, euid), None);
    // A folder with any other name: never checked.
    assert_eq!(
        socket_folder_refusal("/run/user/1/x.sock", Os::Linux, euid),
        None
    );
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn a_refused_dial_is_logged_once_per_distinct_message() {
    use std::io::{Error, ErrorKind};
    let mut last = None;
    let refused = refusal_error("Refusing to connect to /tmp/nimbus-1/s".to_string());
    assert!(log_refusal_once(&refused, &mut last));
    assert!(!log_refusal_once(&refused, &mut last));
    let other = refusal_error("Refusing to connect to /tmp/nimbus-2/s".to_string());
    assert!(log_refusal_once(&other, &mut last));
    // A gateway that is simply not running is the normal reconnect loop, not a refusal.
    assert!(!log_refusal_once(
        &Error::from(ErrorKind::NotFound),
        &mut last
    ));
    // A genuine permission error from the dial is not the S5 refusal either.
    let denied = Error::new(
        ErrorKind::PermissionDenied,
        "Refusing to connect to /tmp/nimbus-1/s",
    );
    assert!(!log_refusal_once(&denied, &mut last));
    // After a successful connect the caller clears `last`: the same refusal is logged again.
    last = None;
    assert!(log_refusal_once(&other, &mut last));
}

#[cfg(unix)]
#[test]
fn a_link_followed_by_dotdot_is_judged_where_the_dial_lands() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let root = temp_data_dir("s5-link");
    let euid = current_euid();
    // <root>/entry -> <root>/attacker/child, so <root>/entry/.. is <root>/attacker.
    std::fs::create_dir_all(root.join("attacker").join("child")).expect("mkdir");
    let landed = root.join("attacker").join(format!("nimbus-{euid}"));
    std::fs::create_dir(&landed).expect("mkdir");
    std::fs::set_permissions(&landed, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    symlink(root.join("attacker").join("child"), root.join("entry")).expect("symlink");
    let root_s = std::fs::canonicalize(&root).expect("canon");
    let root_s = root_s.to_string_lossy();
    let via = format!("{root_s}/entry/../nimbus-{euid}/nimbus-gateway.sock");
    let msg = socket_folder_refusal(&via, Os::Linux, euid).expect("refused");
    let landed_s = format!("{root_s}/attacker/nimbus-{euid}");
    assert!(
        msg.contains(&format!("{landed_s} is not a private folder")),
        "{msg}"
    );
    // The text names another folder, the link lands in nimbus-<euid>: still checked.
    symlink(landed.join("x"), root.join("hop")).ok();
    std::fs::create_dir(landed.join("x")).expect("mkdir");
    let hop = format!("{root_s}/hop/../g.sock");
    assert!(socket_folder_refusal(&hop, Os::Linux, euid).is_some());
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn a_link_at_the_folder_pointing_at_a_private_socket_folder_is_refused() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let root = temp_data_dir("s5-alias");
    let euid = current_euid();
    let target = root.join("target").join(format!("nimbus-{euid}"));
    std::fs::create_dir_all(&target).expect("mkdir");
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o700)).expect("chmod");
    symlink(&target, root.join("alias")).expect("symlink");
    let sock = root.join("alias").join("g.sock");
    let msg = socket_folder_refusal(&sock.to_string_lossy(), Os::Linux, euid).expect("refused");
    assert!(msg.contains("(a symbolic link)"), "{msg}");
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn after_a_dial_a_missing_private_socket_folder_refuses_too() {
    let root = temp_data_dir("s5-after");
    let euid = current_euid();
    let gone = root
        .join("never")
        .join(format!("nimbus-{euid}"))
        .join("s.sock");
    let gone = gone.to_string_lossy();
    // Before the dial: nothing listens there, the dial says so. After a dial that succeeded: refused.
    assert_eq!(socket_folder_refusal(&gone, Os::Linux, euid), None);
    let msg = socket_folder_refusal_after_dial(&gone, Os::Linux, euid).expect("refused");
    assert!(msg.contains("(missing)"), "{msg}");
    let _ = std::fs::remove_dir_all(&root);
}
