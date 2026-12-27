use super::*;
use std::collections::HashMap;

pub(super) fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let map: HashMap<String, String> = pairs
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect();
    move |k: &str| map.get(k).cloned()
}

pub(super) fn temp_data_dir(tag: &str) -> PathBuf {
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
fn runtime_dir_on_windows_is_under_localappdata() {
    let env = env_of(&[("LOCALAPPDATA", r"C:\Users\u\AppData\Local")]);
    assert_eq!(
        runtime_dir(Os::Windows, &env, None),
        Some(PathBuf::from(r"C:\Users\u\AppData\Local\Nimbus\data"))
    );
}

#[test]
fn runtime_dir_on_windows_without_localappdata_is_none() {
    assert_eq!(
        runtime_dir(Os::Windows, &env_of(&[]), Some("/home/u")),
        None
    );
    assert_eq!(
        runtime_dir(Os::Windows, &env_of(&[("LOCALAPPDATA", "")]), None),
        None
    );
}

#[test]
fn runtime_dir_on_macos_is_application_support() {
    assert_eq!(
        runtime_dir(Os::Mac, &env_of(&[]), Some("/Users/u")),
        Some(PathBuf::from("/Users/u/Library/Application Support/Nimbus"))
    );
}

#[test]
fn runtime_dir_on_linux_honours_xdg_data_home_then_home() {
    assert_eq!(
        runtime_dir(
            Os::Linux,
            &env_of(&[("XDG_DATA_HOME", "/x/data/")]),
            Some("/home/u")
        ),
        Some(PathBuf::from("/x/data/nimbus"))
    );
    assert_eq!(
        runtime_dir(
            Os::Linux,
            &env_of(&[("XDG_DATA_HOME", "")]),
            Some("/home/u")
        ),
        Some(PathBuf::from("/home/u/.local/share/nimbus"))
    );
}

#[test]
fn runtime_dir_on_posix_without_a_home_is_none() {
    assert_eq!(runtime_dir(Os::Linux, &env_of(&[]), None), None);
    assert_eq!(runtime_dir(Os::Linux, &env_of(&[]), Some("")), None);
    assert_eq!(runtime_dir(Os::Mac, &env_of(&[]), Some("")), None);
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
    let data = runtime_dir(Os::Linux, &env, None).expect("data dir");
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
        assert_eq!(state_file(&dir).socket_path, None, "body {body}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[test]
fn the_profile_and_data_folder_are_read_when_the_gateway_recorded_them() {
    let dir = temp_data_dir("profile");
    let body = r#"{"socketPath":"/s.sock","profile":"work","dataDir":"/d/work","later":1}"#;
    std::fs::write(dir.join("gateway.json"), body).expect("write");
    assert_eq!(
        state_file(&dir),
        StateFile {
            socket_path: Some("/s.sock".to_string()),
            profile: Some("work".to_string()),
            data_dir: Some(PathBuf::from("/d/work")),
        }
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_state_file_without_them_or_with_other_types_still_gives_the_socket() {
    for body in [
        r#"{"socketPath":"/s.sock"}"#,
        r#"{"socketPath":"/s.sock","profile":"","dataDir":7}"#,
    ] {
        let dir = temp_data_dir("older");
        std::fs::write(dir.join("gateway.json"), body).expect("write");
        let state = state_file(&dir);
        assert_eq!(state.socket_path.as_deref(), Some("/s.sock"), "body {body}");
        assert_eq!((state.profile, state.data_dir), (None, None), "body {body}");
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
