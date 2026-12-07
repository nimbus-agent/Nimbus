use super::*;
use std::path::{Path, PathBuf};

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

fn unique_dir(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("nimbus-sidecar-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&d).expect("io");
    d
}

#[test]
fn missing_cli_is_an_error_naming_the_path() {
    let d = unique_dir("missing-cli");
    let p = bundled_paths(&d, &d, Os::Linux);
    let err = check_present(&p).expect_err("must fail");
    assert!(err.contains("bundled CLI not found at"), "{err}");
    assert!(err.contains(&p.cli.display().to_string()), "{err}");
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn missing_gateway_is_an_error_naming_the_path() {
    let d = unique_dir("missing-gw");
    let p = bundled_paths(&d, &d, Os::Linux);
    std::fs::write(&p.cli, b"x").expect("io");
    let err = check_present(&p).expect_err("must fail");
    assert!(err.contains("bundled gateway not found at"), "{err}");
    std::fs::write(&p.gateway, b"x").expect("io");
    assert!(check_present(&p).is_ok());
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn cli_path_is_absolute_when_exe_dir_is() {
    let d = std::env::temp_dir();
    let p = bundled_paths(&d, &d, Os::Linux);
    assert!(p.cli.is_absolute());
    assert!(p.gateway.is_absolute());
}

#[tokio::test]
async fn cli_command_uses_the_absolute_program() {
    let d = std::env::temp_dir();
    let p = bundled_paths(&d, &d, Os::Linux);
    let cmd = cli_command(&p, CliVerb::Stop);
    assert_eq!(cmd.as_std().get_program(), p.cli.as_os_str());
}
