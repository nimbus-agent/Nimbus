//! Locates the bundled `nimbus` CLI and `nimbus-gateway` and builds the fixed
//! commands the desktop supervisor runs. Nothing is resolved from PATH: every
//! program is an absolute path and every argument list is a constant.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use tokio::process::Command;

use crate::gateway_endpoint::Os;

/// `CREATE_NO_WINDOW`: keeps a console from flashing when the CLI starts.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundledPaths {
    pub cli: PathBuf,
    pub gateway: PathBuf,
    pub sidecar_dir: PathBuf,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CliVerb {
    Start,
    Stop,
}

fn program_name(base: &str, os: Os) -> String {
    if os == Os::Windows {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

pub fn bundled_paths(exe_dir: &Path, resource_dir: &Path, os: Os) -> BundledPaths {
    BundledPaths {
        cli: exe_dir.join(program_name("nimbus", os)),
        gateway: exe_dir.join(program_name("nimbus-gateway", os)),
        sidecar_dir: resource_dir.to_path_buf(),
    }
}

/// The bundled files `verb` needs. `nimbus stop` needs only the CLI: it stops the process
/// `gateway.json` names (or finds none), and never runs the gateway binary. Requiring the gateway
/// there made a missing `nimbus-gateway` (a failed update, an antivirus quarantine) block the
/// rollback offered to repair it, which stops the gateway first (found in the v12.7.4 smoke pass).
pub fn check_present(p: &BundledPaths, verb: CliVerb) -> Result<(), String> {
    if !p.cli.is_file() {
        return Err(format!("bundled CLI not found at {}", p.cli.display()));
    }
    if verb == CliVerb::Start && !p.gateway.is_file() {
        return Err(format!(
            "bundled gateway not found at {}",
            p.gateway.display()
        ));
    }
    Ok(())
}

pub fn cli_args(verb: CliVerb) -> &'static [&'static str] {
    match verb {
        CliVerb::Start => &["start", "--no-wizard"],
        CliVerb::Stop => &["stop"],
    }
}

pub fn cli_env(p: &BundledPaths) -> [(&'static str, OsString); 2] {
    [
        (
            "NIMBUS_GATEWAY_EXECUTABLE",
            p.gateway.clone().into_os_string(),
        ),
        ("NIMBUS_SIDECAR_DIR", p.sidecar_dir.clone().into_os_string()),
    ]
}

/// Variables the spawned CLI must not inherit. `NIMBUS_DISTRIBUTION_CHANNEL` would override the
/// bundle's `nimbus-channel` marker (found through `NIMBUS_SIDECAR_DIR`): an installer started
/// from a shell that still carries the retired MSI's `msi` value must not make the app's gateway
/// report the MSI channel.
pub const CLI_ENV_REMOVED: [&str; 1] = ["NIMBUS_DISTRIBUTION_CHANNEL"];

/// The environment both CLI builders give the child: the fixed `cli_env` values, minus
/// `CLI_ENV_REMOVED`.
fn apply_cli_env(cmd: &mut std::process::Command, p: &BundledPaths) {
    for (k, v) in cli_env(p) {
        cmd.env(k, v);
    }
    for k in CLI_ENV_REMOVED {
        cmd.env_remove(k);
    }
}

/// A timed-out CLI is killed on drop; the gateway it spawned is detached and
/// survives.
pub fn cli_command(p: &BundledPaths, verb: CliVerb) -> Command {
    let mut cmd = Command::new(&p.cli);
    cmd.args(cli_args(verb));
    apply_cli_env(cmd.as_std_mut(), p);
    cmd.kill_on_drop(true)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// The same fixed command as `cli_command`, for the one blocking caller: the bounded
/// `nimbus stop` that runs when the app is terminated (`lib.rs`, `RunEvent::Exit`), where no
/// async runtime can be awaited. Output is discarded; the caller bounds the wait and kills it.
pub fn cli_std_command(p: &BundledPaths, verb: CliVerb) -> std::process::Command {
    #[cfg(windows)]
    use std::os::windows::process::CommandExt;
    let mut cmd = std::process::Command::new(&p.cli);
    cmd.args(cli_args(verb));
    apply_cli_env(&mut cmd, p);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

#[cfg(test)]
#[path = "sidecar_tests.rs"]
mod tests;
