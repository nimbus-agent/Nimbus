use super::*;
use std::collections::HashMap;

fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let map: HashMap<String, String> = pairs
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect();
    move |k: &str| map.get(k).cloned()
}

fn temp_data_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nimbus-endpoint-{tag}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&dir).expect("create temp data dir");
    dir
}

// ── key-file name: the gateway's vectors (S1, `ipc-proof-crypto.test.ts`) ─────────────────────

#[test]
fn key_file_name_matches_the_gateway_on_linux() {
    assert_eq!(
        proof_key_file_name("/run/user/1000/nimbus-gateway.sock", Os::Linux),
        "ipc-proof-0eb3b2fc3e3374dc.key"
    );
}

#[test]
fn key_file_name_matches_the_gateway_on_windows_and_ignores_case() {
    assert_eq!(
        proof_key_file_name(r"\\.\pipe\nimbus-gateway", Os::Windows),
        "ipc-proof-cc8c33c3b314ce21.key"
    );
    assert_eq!(
        proof_key_file_name(r"\\.\PIPE\Nimbus-Gateway", Os::Windows),
        "ipc-proof-cc8c33c3b314ce21.key"
    );
}

// ── overrides ────────────────────────────────────────────────────────────────────────────────

#[test]
fn gateway_socket_variable_wins_over_the_old_alias() {
    let env = env_of(&[
        ("NIMBUS_GATEWAY_SOCKET", "/a.sock"),
        ("NIMBUS_SOCKET", "/b.sock"),
    ]);
    assert_eq!(
        socket_override_for(Os::Linux, &env).as_deref(),
        Some("/a.sock")
    );
}

#[test]
fn an_empty_gateway_socket_variable_falls_through_to_the_alias() {
    let env = env_of(&[("NIMBUS_GATEWAY_SOCKET", ""), ("NIMBUS_SOCKET", "/b.sock")]);
    assert_eq!(
        socket_override_for(Os::Linux, &env).as_deref(),
        Some("/b.sock")
    );
}

#[test]
fn no_override_when_both_are_unset_or_empty() {
    let env = env_of(&[("NIMBUS_GATEWAY_SOCKET", ""), ("NIMBUS_SOCKET", "")]);
    assert_eq!(socket_override_for(Os::Linux, &env), None);
}

#[test]
fn a_bare_windows_pipe_name_becomes_the_full_path_the_gateway_hashes() {
    let env = env_of(&[("NIMBUS_SOCKET", "nimbus-gateway")]);
    let ep = resolve_endpoint(
        Os::Windows,
        &env_of(&[
            ("NIMBUS_SOCKET", "nimbus-gateway"),
            ("LOCALAPPDATA", r"C:\Users\u\AppData\Local"),
        ]),
        None,
        0,
    );
    assert_eq!(
        socket_override_for(Os::Windows, &env).as_deref(),
        Some(r"\\.\pipe\nimbus-gateway")
    );
    assert_eq!(ep.socket_path, r"\\.\pipe\nimbus-gateway");
    let key = ep.key_path.expect("key path");
    assert!(key
        .to_string_lossy()
        .ends_with("ipc-proof-cc8c33c3b314ce21.key"));
}

#[test]
fn a_full_windows_pipe_path_is_kept_as_is() {
    let env = env_of(&[("NIMBUS_GATEWAY_SOCKET", r"\\.\pipe\other")]);
    assert_eq!(
        socket_override_for(Os::Windows, &env).as_deref(),
        Some(r"\\.\pipe\other")
    );
}

// ── data dir ────────────────────────────────────────────────────────────────────────────────

#[test]
fn data_dir_on_windows_is_under_localappdata() {
    let env = env_of(&[("LOCALAPPDATA", r"C:\Users\u\AppData\Local")]);
    assert_eq!(
        data_dir(Os::Windows, &env, None),
        Some(PathBuf::from(r"C:\Users\u\AppData\Local\Nimbus\data"))
    );
}

#[test]
fn data_dir_on_windows_without_localappdata_is_none() {
    assert_eq!(data_dir(Os::Windows, &env_of(&[]), Some("/home/u")), None);
    assert_eq!(
        data_dir(Os::Windows, &env_of(&[("LOCALAPPDATA", "")]), None),
        None
    );
}

#[test]
fn data_dir_on_macos_is_application_support() {
    assert_eq!(
        data_dir(Os::Mac, &env_of(&[]), Some("/Users/u")),
        Some(PathBuf::from("/Users/u/Library/Application Support/Nimbus"))
    );
}

#[test]
fn data_dir_on_linux_honours_xdg_data_home_then_home() {
    assert_eq!(
        data_dir(
            Os::Linux,
            &env_of(&[("XDG_DATA_HOME", "/x/data/")]),
            Some("/home/u")
        ),
        Some(PathBuf::from("/x/data/nimbus"))
    );
    assert_eq!(
        data_dir(
            Os::Linux,
            &env_of(&[("XDG_DATA_HOME", "")]),
            Some("/home/u")
        ),
        Some(PathBuf::from("/home/u/.local/share/nimbus"))
    );
}

#[test]
fn data_dir_on_posix_without_a_home_is_none() {
    assert_eq!(data_dir(Os::Linux, &env_of(&[]), None), None);
    assert_eq!(data_dir(Os::Linux, &env_of(&[]), Some("")), None);
    assert_eq!(data_dir(Os::Mac, &env_of(&[]), Some("")), None);
}

// ── default socket path ──────────────────────────────────────────────────────────────────────

#[test]
fn default_socket_on_windows_is_the_fixed_pipe() {
    assert_eq!(
        default_socket_path(Os::Windows, &env_of(&[]), 0),
        r"\\.\pipe\nimbus-gateway"
    );
}

#[test]
fn macos_tmpdir_with_a_trailing_slash_gives_no_double_slash() {
    let env = env_of(&[("TMPDIR", "/var/folders/x/T/")]);
    assert_eq!(
        default_socket_path(Os::Mac, &env, 501),
        "/var/folders/x/T/nimbus-gateway.sock"
    );
    let env = env_of(&[("TMPDIR", "/var/folders/x/T//")]);
    assert_eq!(
        default_socket_path(Os::Mac, &env, 501),
        "/var/folders/x/T/nimbus-gateway.sock"
    );
    // IPC secrets S5: TMPDIR unset → the private per-uid folder.
    assert_eq!(
        default_socket_path(Os::Mac, &env_of(&[]), 501),
        "/tmp/nimbus-501/nimbus-gateway.sock"
    );
}

#[test]
fn linux_prefers_xdg_runtime_dir_and_an_empty_one_falls_through() {
    let env = env_of(&[("XDG_RUNTIME_DIR", "/run/user/1000"), ("TMPDIR", "/t")]);
    assert_eq!(
        default_socket_path(Os::Linux, &env, 1000),
        "/run/user/1000/nimbus-gateway.sock"
    );
    let env = env_of(&[("XDG_RUNTIME_DIR", ""), ("TMPDIR", "/t")]);
    assert_eq!(
        default_socket_path(Os::Linux, &env, 1000),
        "/t/nimbus-1000/nimbus-gateway.sock"
    );
    let env = env_of(&[("XDG_RUNTIME_DIR", ""), ("TMPDIR", "")]);
    assert_eq!(
        default_socket_path(Os::Linux, &env, 1000),
        "/tmp/nimbus-1000/nimbus-gateway.sock"
    );
}

#[test]
fn directories_normalize_like_node_path_join() {
    let at = |d: &str| default_socket_path(Os::Linux, &env_of(&[("XDG_RUNTIME_DIR", d)]), 1000);
    assert_eq!(at("/"), "/nimbus-gateway.sock");
    assert_eq!(at("//"), "/nimbus-gateway.sock");
    assert_eq!(at("/a/./b/"), "/a/b/nimbus-gateway.sock");
    assert_eq!(at("/a/b/../c"), "/a/c/nimbus-gateway.sock");
    assert_eq!(at("/.."), "/nimbus-gateway.sock");
}

// ── gateway.json ────────────────────────────────────────────────────────────────────────────

#[test]
fn the_recorded_socket_wins_over_the_default() {
    let dir = temp_data_dir("state");
    std::fs::write(
        dir.join("gateway.json"),
        r#"{"pid":1,"socketPath":"/run/user/1000/nimbus-gateway.sock"}"#,
    )
    .expect("write gateway.json");
    let home = dir.to_string_lossy().to_string();
    let env = env_of(&[("XDG_DATA_HOME", &home), ("TMPDIR", "/elsewhere")]);
    // XDG_DATA_HOME/nimbus is the data dir: put the file there.
    let data = data_dir(Os::Linux, &env, None).expect("data dir");
    std::fs::create_dir_all(&data).expect("mkdir");
    std::fs::rename(dir.join("gateway.json"), data.join("gateway.json")).expect("move");
    let ep = resolve_endpoint(Os::Linux, &env, None, 1000);
    assert_eq!(ep.socket_path, "/run/user/1000/nimbus-gateway.sock");
    assert_eq!(
        ep.key_path,
        Some(data.join("ipc-proof-0eb3b2fc3e3374dc.key"))
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_unusable_state_file_falls_back_to_the_default() {
    for body in [
        "not json",
        r#"{"pid":1}"#,
        r#"{"socketPath":""}"#,
        r#"{"socketPath":7}"#,
    ] {
        let dir = temp_data_dir("bad");
        std::fs::write(dir.join("gateway.json"), body).expect("write");
        assert_eq!(state_file_socket(&dir), None, "body {body}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[test]
fn the_override_wins_over_the_state_file() {
    let env = env_of(&[("NIMBUS_GATEWAY_SOCKET", "/over.sock")]);
    let ep = resolve_endpoint(Os::Linux, &env, Some("/nonexistent-home-for-test"), 1000);
    assert_eq!(ep.socket_path, "/over.sock");
}

#[test]
fn no_data_dir_means_no_key_path() {
    let ep = resolve_endpoint(Os::Linux, &env_of(&[]), None, 1000);
    assert_eq!(ep.key_path, None);
    assert_eq!(ep.socket_path, "/tmp/nimbus-1000/nimbus-gateway.sock");
}

// ── connect name ────────────────────────────────────────────────────────────────────────────

#[test]
fn a_name_with_nul_is_an_error_not_a_panic() {
    assert!(connect_name("/tmp/a\0b.sock").is_err());
}

#[test]
fn the_default_socket_on_this_os_is_a_usable_name() {
    let p = default_socket_path(current_os(), &env_of(&[]), 1000);
    assert!(connect_name(&p).is_ok());
}

#[test]
fn linux_fallback_folder_sits_in_tmp_and_temp_like_node_os_tmpdir() {
    let at = |pairs: &[(&str, &str)]| default_socket_path(Os::Linux, &env_of(pairs), 1000);
    assert_eq!(
        at(&[("TMP", "/t1/")]),
        "/t1/nimbus-1000/nimbus-gateway.sock"
    );
    assert_eq!(
        at(&[("TEMP", "/t2")]),
        "/t2/nimbus-1000/nimbus-gateway.sock"
    );
    assert_eq!(
        at(&[("TMPDIR", ""), ("TMP", ""), ("TEMP", "/t3")]),
        "/t3/nimbus-1000/nimbus-gateway.sock"
    );
    assert_eq!(
        at(&[("TMPDIR", "/t0"), ("TMP", "/t1")]),
        "/t0/nimbus-1000/nimbus-gateway.sock"
    );
}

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
fn which_socket_paths_sit_in_the_fallback_folder() {
    let linux = |p: &str| private_socket_dir_for(p, Os::Linux, 1000, "/tmp");
    assert_eq!(
        linux("/tmp/nimbus-1000/nimbus-gateway.sock").as_deref(),
        Some("/tmp/nimbus-1000")
    );
    assert_eq!(linux("/run/user/1000/nimbus-gateway.sock"), None);
    assert_eq!(
        linux("/tmp/nimbus-1000/./x.sock").as_deref(),
        Some("/tmp/nimbus-1000")
    );
    assert_eq!(
        linux("/tmp/nimbus-1000/../nimbus-1000/x.sock").as_deref(),
        Some("/tmp/nimbus-1000")
    );
    assert_eq!(
        linux("/tmp/nimbus-1000/nimbus-gateway-demo-abc123.sock").as_deref(),
        Some("/tmp/nimbus-1000")
    );
    assert_eq!(linux("/tmp/nimbus-1001/x.sock"), None);
    assert_eq!(
        private_socket_dir_for(
            "/var/tmp/nimbus-1000/nimbus-gateway.sock",
            Os::Linux,
            1000,
            "/var/tmp"
        )
        .as_deref(),
        Some("/var/tmp/nimbus-1000")
    );
    let mac = |p: &str| private_socket_dir_for(p, Os::Mac, 501, "/var/x");
    assert_eq!(
        mac("/tmp/nimbus-501/nimbus-gateway.sock").as_deref(),
        Some("/tmp/nimbus-501")
    );
    assert_eq!(
        mac("/private/tmp/nimbus-501/x.sock").as_deref(),
        Some("/private/tmp/nimbus-501")
    );
    assert_eq!(mac("/var/folders/ab/T/nimbus-gateway.sock"), None);
    // macOS volumes are case-insensitive by default: a case variant names the same folder.
    assert_eq!(
        mac("/tmp/NIMBUS-501/x.sock").as_deref(),
        Some("/tmp/NIMBUS-501")
    );
    assert_eq!(
        mac("/Private/TMP/nimbus-501/x.sock").as_deref(),
        Some("/Private/TMP/nimbus-501")
    );
    // Linux is case-sensitive: a case variant is a different folder.
    assert_eq!(linux("/tmp/NIMBUS-1000/x.sock"), None);
    assert_eq!(
        private_socket_dir_for(r"\\.\pipe\nimbus-gateway", Os::Windows, 0, r"C:\t"),
        None
    );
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
fn a_socket_in_an_unsafe_fallback_folder_is_refused_with_the_fix() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = temp_data_dir("s5-refuse");
    let euid = current_euid();
    let dir = tmp.join(format!("nimbus-{euid}"));
    std::fs::create_dir(&dir).expect("mkdir");
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    let sock = dir.join("nimbus-gateway.sock");
    let sock = sock.to_string_lossy();
    let tmp_s = tmp.to_string_lossy();
    let msg = socket_folder_refusal(&sock, Os::Linux, euid, &tmp_s).expect("refused");
    assert!(
        msg.starts_with(&format!("Refusing to connect to {sock}: ")),
        "{msg}"
    );
    assert!(msg.contains("(mode 755)"), "{msg}");
    assert!(msg.contains("XDG_RUNTIME_DIR"), "{msg}");
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).expect("chmod");
    assert_eq!(socket_folder_refusal(&sock, Os::Linux, euid, &tmp_s), None);
    std::fs::remove_dir_all(&dir).expect("rm");
    // Missing: the gateway is simply not running; the dial reports that, not this check.
    assert_eq!(socket_folder_refusal(&sock, Os::Linux, euid, &tmp_s), None);
    // Outside the fallback folder: never checked.
    assert_eq!(
        socket_folder_refusal("/run/user/1/x.sock", Os::Linux, euid, &tmp_s),
        None
    );
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn a_refused_dial_is_logged_once_per_distinct_message() {
    use std::io::{Error, ErrorKind};
    let mut last = None;
    let refused = Error::new(
        ErrorKind::PermissionDenied,
        "Refusing to connect to /tmp/nimbus-1/s",
    );
    assert!(log_refusal_once(&refused, &mut last));
    assert!(!log_refusal_once(&refused, &mut last));
    let other = Error::new(
        ErrorKind::PermissionDenied,
        "Refusing to connect to /tmp/nimbus-2/s",
    );
    assert!(log_refusal_once(&other, &mut last));
    // A gateway that is simply not running is the normal reconnect loop, not a refusal.
    assert!(!log_refusal_once(
        &Error::from(ErrorKind::NotFound),
        &mut last
    ));
}
