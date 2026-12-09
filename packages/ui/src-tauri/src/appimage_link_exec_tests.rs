//! The Linux step against a real temp HOME and the fake [`LinkSystem`]: no real process, no
//! real `~/.local/bin`.

use super::*;
#[cfg(unix)]
use crate::appimage_link::parse_wrapper;
use crate::appimage_link::LinuxPlan;
use crate::cli_link::test_util::TempDir;
#[cfg(unix)]
use crate::cli_link_exec::fake::ps_line;
use crate::cli_link_exec::fake::FakeSystem;

#[cfg(unix)]
const ELF: [u8; 6] = [0x7f, b'E', b'L', b'F', 2, 1];

#[cfg(unix)]
/// A canonical temp HOME with an AppImage file at `<home>/Apps/Nimbus.AppImage`.
fn home(t: &TempDir) -> LinuxPaths {
    let home = std::fs::canonicalize(&t.0).expect("io");
    let apps = home.join("Apps");
    std::fs::create_dir_all(&apps).expect("io");
    let appimage = apps.join("Nimbus.AppImage");
    std::fs::write(&appimage, b"appimage").expect("io");
    LinuxPaths::new(&home, Some(&appimage))
}

#[cfg(unix)]
/// install.sh's files in `~/.local/bin`, and its kept post-install script.
fn write_script_install(paths: &LinuxPaths) {
    let bin = &paths.link.local_bin;
    std::fs::create_dir_all(bin).expect("io");
    for name in ["nimbus", "nimbus-gateway", "nimbus-sandbox-helper"] {
        std::fs::write(bin.join(name), ELF).expect("io");
    }
    std::fs::write(bin.join("vec0.so"), ELF).expect("io");
    std::fs::write(bin.join("linux-postinstall.sh"), b"#!/bin/sh\n").expect("io");
}

#[test]
fn a_non_appimage_observes_and_changes_nothing() {
    let t = TempDir::new("linux-not-appimage");
    let paths = LinuxPaths::new(&t.0, None);
    let sys = FakeSystem::new(&[]);
    let ev = evaluate_linux(&sys, &paths, "13.0.0", Some("/bin/bash"));
    assert_eq!(ev.plan, LinuxPlan::NotAppImage);
    assert_eq!(ev.executed, None);
    assert_eq!(sys.ps_calls.get(), 0);
    assert!(
        sys.logs.borrow().is_empty(),
        "a package install logs nothing"
    );
    assert!(!paths.link.local_bin.exists());
}

#[cfg(unix)]
#[test]
fn an_install_sh_install_is_stopped_replaced_and_cleaned_then_up_to_date() {
    use std::os::unix::fs::PermissionsExt;
    let t = TempDir::new("linux-takeover");
    let paths = home(&t);
    write_script_install(&paths);
    std::fs::write(paths.link.home.join(".bashrc"), "alias x=y\n").expect("io");
    let gateway = paths.link.local_bin.join("nimbus-gateway");
    let mut sys = FakeSystem::new(&[
        ps_line(crate::cli_link_exec::fake::PID, &gateway),
        String::new(),
    ]);
    sys.cli = Some("12.3.0".to_string());

    let ev = evaluate_linux(&sys, &paths, "13.0.0", Some("/bin/bash"));
    assert!(matches!(ev.plan, LinuxPlan::Link(_)), "{:?}", ev.plan);
    assert_eq!(ev.executed, Some(Ok(())));
    assert_eq!(sys.stops.get(), 1, "the bundled nimbus stop ran");

    let bin = &paths.link.local_bin;
    let nimbus = bin.join("nimbus");
    let info = parse_wrapper(&std::fs::read_to_string(&nimbus).expect("io")).expect("ours");
    assert_eq!(Some(info.appimage.as_path()), paths.appimage.as_deref());
    assert_eq!(info.version, "13.0.0");
    let mode = std::fs::metadata(&nimbus).expect("io").permissions().mode();
    assert_eq!(mode & 0o777, 0o755);
    for gone in [
        "nimbus-gateway",
        "nimbus-sandbox-helper",
        "vec0.so",
        ".nimbus.nimbus-link",
    ] {
        assert!(!bin.join(gone).exists(), "{gone} removed");
    }
    assert!(
        bin.join("linux-postinstall.sh").exists(),
        "not ours to remove"
    );
    let rc = std::fs::read_to_string(paths.link.home.join(".bashrc")).expect("io");
    assert!(rc.contains(crate::cli_link::PATH_BEGIN));

    let again = evaluate_linux(&sys, &paths, "13.0.0", Some("/bin/bash"));
    assert_eq!(
        again.plan,
        LinuxPlan::UpToDate {
            path_targets: vec![]
        }
    );
}

#[cfg(unix)]
#[test]
fn a_newer_install_sh_cli_is_refused_and_nothing_changes() {
    let t = TempDir::new("linux-refuse");
    let paths = home(&t);
    write_script_install(&paths);
    let mut sys = FakeSystem::new(&[]);
    sys.cli = Some("99.0.0".to_string());
    let ev = evaluate_linux(&sys, &paths, "13.0.0", Some("/bin/bash"));
    assert_eq!(
        ev.plan,
        LinuxPlan::Refuse {
            installed: "99.0.0".to_string()
        }
    );
    assert_eq!(sys.ps_calls.get(), 0);
    assert_eq!(
        std::fs::read(paths.link.local_bin.join("nimbus")).expect("io"),
        ELF
    );
    assert!(paths.link.local_bin.join("nimbus-gateway").exists());
    assert!(!paths.link.home.join(".bashrc").exists());
}

#[cfg(unix)]
#[test]
fn a_symlinked_nimbus_is_someone_elses_and_left_alone() {
    let t = TempDir::new("linux-foreign");
    let paths = home(&t);
    std::fs::create_dir_all(&paths.link.local_bin).expect("io");
    let target = paths.link.home.join("elsewhere");
    std::fs::write(&target, ELF).expect("io");
    std::os::unix::fs::symlink(&target, paths.link.local_bin.join("nimbus")).expect("io");
    let sys = FakeSystem::new(&[]);
    let ev = evaluate_linux(&sys, &paths, "13.0.0", Some("/bin/bash"));
    assert_eq!(ev.plan, LinuxPlan::LeaveForeign("nimbus"));
    assert!(
        std::fs::symlink_metadata(paths.link.local_bin.join("nimbus"))
            .expect("io")
            .file_type()
            .is_symlink()
    );
}

#[cfg(unix)]
#[test]
fn a_still_running_gateway_fails_the_step_before_the_wrapper_is_written() {
    let t = TempDir::new("linux-stop-fails");
    let paths = home(&t);
    write_script_install(&paths);
    let gateway = paths.link.local_bin.join("nimbus-gateway");
    let sys = FakeSystem::new(&[ps_line(crate::cli_link_exec::fake::PID, &gateway)]);
    let ev = evaluate_linux(&sys, &paths, "13.0.0", Some("/bin/bash"));
    assert!(matches!(ev.executed, Some(Err(_))), "{:?}", ev.executed);
    assert!(sys.logged("cli-link: failed:"));
    assert_eq!(
        std::fs::read(paths.link.local_bin.join("nimbus")).expect("io"),
        ELF
    );
    assert!(gateway.exists());
}

/// The wrapper itself, run by `sh`: it passes `--cli` and every argument through, and says so
/// when the AppImage has moved.
#[cfg(unix)]
#[test]
fn the_written_wrapper_runs_the_appimage_with_cli_and_reports_a_move() {
    use std::os::unix::fs::PermissionsExt;
    let t = TempDir::new("linux-wrapper-sh");
    let paths = home(&t);
    let appimage = paths.appimage.clone().expect("appimage");
    std::fs::write(&appimage, "#!/bin/sh\nprintf '%s|' \"$@\"\n").expect("io");
    std::fs::set_permissions(&appimage, std::fs::Permissions::from_mode(0o755)).expect("io");
    let sys = FakeSystem::new(&[]);
    let ev = evaluate_linux(&sys, &paths, "13.0.0", None);
    assert_eq!(ev.executed, Some(Ok(())));
    let nimbus = paths.link.local_bin.join("nimbus");

    let out = std::process::Command::new("/bin/sh")
        .arg(&nimbus)
        .args(["status", "two words"])
        .output()
        .expect("sh");
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        "--cli|status|two words|"
    );

    std::fs::remove_file(&appimage).expect("io");
    let moved = std::process::Command::new("/bin/sh")
        .arg(&nimbus)
        .output()
        .expect("sh");
    assert_eq!(moved.status.code(), Some(127));
    assert!(String::from_utf8_lossy(&moved.stderr).contains("is no longer at"));
}

/// A stale temp entry from an earlier run, even an empty folder, does not block the wrapper.
#[cfg(unix)]
#[test]
fn a_stale_temp_folder_is_replaced() {
    let t = TempDir::new("linux-stale-temp");
    let paths = home(&t);
    std::fs::create_dir_all(paths.link.local_bin.join(".nimbus.nimbus-link")).expect("io");
    let sys = FakeSystem::new(&[]);
    let ev = evaluate_linux(&sys, &paths, "13.0.0", Some("/bin/bash"));
    assert_eq!(ev.executed, Some(Ok(())));
    assert!(!paths.link.local_bin.join(".nimbus.nimbus-link").exists());
}
