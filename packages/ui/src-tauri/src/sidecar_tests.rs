use super::*;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

#[test]
fn windows_paths_have_exe_suffix() {
    let p = bundled_paths(Path::new("C:\\A"), Path::new("C:\\A"), Os::Windows);
    assert!(p.cli.to_string_lossy().ends_with("nimbus.exe"));
    assert!(p.gateway.to_string_lossy().ends_with("nimbus-gateway.exe"));
}

#[test]
fn posix_paths_have_no_suffix() {
    for os in [Os::Linux, Os::Mac] {
        let dir = Path::new("/opt/nimbus");
        let p = bundled_paths(dir, dir, os);
        assert_eq!(p.cli, dir.join("nimbus"));
        assert_eq!(p.gateway, dir.join("nimbus-gateway"));
    }
}

#[test]
fn sidecar_dir_is_the_resource_dir() {
    let p = bundled_paths(Path::new("/a"), Path::new("/r"), Os::Linux);
    assert_eq!(p.sidecar_dir, PathBuf::from("/r"));
}

#[test]
fn start_args_are_fixed() {
    assert_eq!(cli_args(CliVerb::Start), ["start", "--no-wizard"]);
}

#[test]
fn stop_args_are_fixed() {
    assert_eq!(cli_args(CliVerb::Stop), ["stop"]);
}

#[test]
fn env_names_gateway_and_sidecar_dir() {
    let p = bundled_paths(Path::new("/a"), Path::new("/r"), Os::Linux);
    let env = cli_env(&p);
    assert_eq!(env[0].0, "NIMBUS_GATEWAY_EXECUTABLE");
    assert_eq!(env[0].1, p.gateway.as_os_str());
    assert_eq!(env[1].0, "NIMBUS_SIDECAR_DIR");
    assert_eq!(env[1].1, p.sidecar_dir.as_os_str());
}

static COUNTER: AtomicU64 = AtomicU64::new(0);

/// A unique temp dir that is removed on drop, even when an assertion fails.
struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let d =
            std::env::temp_dir().join(format!("nimbus-sidecar-{tag}-{}-{n}", std::process::id()));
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
fn missing_cli_is_an_error_naming_the_path() {
    let t = TempDir::new("missing-cli");
    let p = bundled_paths(&t.0, &t.0, Os::Linux);
    let err = check_present(&p, CliVerb::Start).expect_err("must fail");
    assert!(err.contains("bundled CLI not found at"), "{err}");
    let err = check_present(&p, CliVerb::Stop).expect_err("stop needs the CLI too");
    assert!(err.contains("bundled CLI not found at"), "{err}");
    assert!(err.contains(&p.cli.display().to_string()), "{err}");
}

#[test]
fn missing_gateway_is_an_error_naming_the_path() {
    let t = TempDir::new("missing-gw");
    let p = bundled_paths(&t.0, &t.0, Os::Linux);
    std::fs::write(&p.cli, b"x").expect("io");
    let err = check_present(&p, CliVerb::Start).expect_err("must fail");
    assert!(err.contains("bundled gateway not found at"), "{err}");
    std::fs::write(&p.gateway, b"x").expect("io");
    assert!(check_present(&p, CliVerb::Start).is_ok());
}

#[test]
fn stop_needs_only_the_cli_so_a_missing_gateway_cannot_block_a_rollback() {
    let t = TempDir::new("stop-no-gw");
    let p = bundled_paths(&t.0, &t.0, Os::Linux);
    std::fs::write(&p.cli, b"x").expect("io");
    assert!(check_present(&p, CliVerb::Stop).is_ok());
}

#[test]
fn cli_path_is_absolute_when_exe_dir_is() {
    let d = std::env::temp_dir();
    let p = bundled_paths(&d, &d, Os::Linux);
    assert!(p.cli.is_absolute());
    assert!(p.gateway.is_absolute());
}

#[tokio::test]
async fn cli_command_is_fully_fixed() {
    let d = std::env::temp_dir();
    let p = bundled_paths(&d, &d, Os::Linux);
    for verb in [CliVerb::Start, CliVerb::Stop] {
        let cmd = cli_command(&p, verb);
        let std_cmd = cmd.as_std();
        assert_eq!(std_cmd.get_program(), p.cli.as_os_str());
        let args: Vec<_> = std_cmd.get_args().collect();
        assert_eq!(args, cli_args(verb));
        let envs: Vec<_> = std_cmd.get_envs().collect();
        assert_eq!(envs.len(), 3);
        for (k, v) in cli_env(&p) {
            assert!(
                envs.iter()
                    .any(|(ek, ev)| *ek == std::ffi::OsStr::new(k) && *ev == Some(v.as_os_str())),
                "missing env {k}"
            );
        }
    }
}

#[test]
fn cli_std_command_is_fully_fixed() {
    let d = std::env::temp_dir();
    let p = bundled_paths(&d, &d, Os::Linux);
    for verb in [CliVerb::Start, CliVerb::Stop] {
        let cmd = cli_std_command(&p, verb);
        assert_eq!(cmd.get_program(), p.cli.as_os_str());
        let args: Vec<_> = cmd.get_args().collect();
        assert_eq!(args, cli_args(verb));
        let envs: Vec<_> = cmd.get_envs().collect();
        assert_eq!(envs.len(), 3);
        for (k, v) in cli_env(&p) {
            assert!(
                envs.iter()
                    .any(|(ek, ev)| *ek == std::ffi::OsStr::new(k) && *ev == Some(v.as_os_str())),
                "missing env {k}"
            );
        }
    }
}

/// `get_envs()` yields a removed variable as `(key, None)`.
fn assert_channel_dropped(cmd: &std::process::Command, p: &BundledPaths) {
    let envs: Vec<_> = cmd.get_envs().collect();
    assert!(
        envs.iter()
            .any(|(k, v)| *k == std::ffi::OsStr::new("NIMBUS_DISTRIBUTION_CHANNEL") && v.is_none()),
        "NIMBUS_DISTRIBUTION_CHANNEL is not removed"
    );
    for (k, v) in cli_env(p) {
        assert!(
            envs.iter()
                .any(|(ek, ev)| *ek == std::ffi::OsStr::new(k) && *ev == Some(v.as_os_str())),
            "missing env {k}"
        );
    }
}

#[tokio::test]
async fn cli_command_drops_inherited_channel() {
    let d = std::env::temp_dir();
    let p = bundled_paths(&d, &d, Os::Windows);
    for verb in [CliVerb::Start, CliVerb::Stop] {
        assert_channel_dropped(cli_command(&p, verb).as_std(), &p);
    }
}

#[test]
fn cli_std_command_drops_inherited_channel() {
    let d = std::env::temp_dir();
    let p = bundled_paths(&d, &d, Os::Windows);
    for verb in [CliVerb::Start, CliVerb::Stop] {
        assert_channel_dropped(&cli_std_command(&p, verb), &p);
    }
}
