//! The real [`LinkSystem`]: `/bin/ps`, `/usr/sbin/pkgutil`, `kill(2)` through rustix, the
//! bundled `nimbus stop`, and the append-only `cli-link.log`. Every program is an absolute path
//! and every run is bounded. Only the first-launch step constructs this; no test reaches a real
//! process through it except the one impossible-pid signal.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use super::{LinkSystem, Sig};
use crate::cli_link::{
    newest_version, parse_cli_version, parse_pkg_info_version, utc_timestamp, PKG_RECEIPT_ID,
};
use crate::sidecar::{cli_std_command, BundledPaths, CliVerb};
use crate::supervisor_cli::{run_bounded_blocking, run_bounded_output_blocking};

const PS: &str = "/bin/ps";
const PKGUTIL: &str = "/usr/sbin/pkgutil";
/// R-STOP: the bundled `nimbus stop`.
const STOP_LIMIT: Duration = Duration::from_secs(15);
/// R-VERSION: `nimbus --version`; also `ps` and each `pkgutil` run.
const PROBE_LIMIT: Duration = Duration::from_secs(10);

pub struct RealSystem {
    pub bundled: BundledPaths,
    /// The injected home: `pkgutil --volume <home>` (R-RECEIPT).
    pub home: PathBuf,
    /// `<app_log_dir>/cli-link.log`; `None` writes nothing.
    pub log_file: Option<PathBuf>,
}

impl RealSystem {
    /// The two volumes a receipt can be on: the home folder's, then `/`.
    fn volumes(&self) -> [Option<&Path>; 2] {
        [Some(self.home.as_path()), None]
    }

    fn pkgutil(volume: Option<&Path>, args: &[&str]) -> Command {
        let mut cmd = Command::new(PKGUTIL);
        if let Some(v) = volume {
            cmd.arg("--volume").arg(v);
        }
        cmd.args(args);
        cmd
    }

    /// The receipt's version on `volume`; a missing receipt is `None`, and so is a `pkgutil` that
    /// could not run or finish, which is logged (the step goes on: an unknown version).
    fn receipt_on(&self, volume: Option<&Path>) -> Option<String> {
        let cmd = Self::pkgutil(volume, &["--pkg-info", PKG_RECEIPT_ID]);
        match run_bounded_output_blocking(cmd, PROBE_LIMIT) {
            Ok((true, out)) => parse_pkg_info_version(&out),
            Ok((false, _)) => None,
            Err(e) => {
                let on = volume.map_or_else(|| "/".to_string(), |v| v.display().to_string());
                self.log(&format!("cli-link: receipt on {on} unknown: {e}"));
                None
            }
        }
    }
}

impl LinkSystem for RealSystem {
    fn bundled_stop(&self) -> Result<(), String> {
        match run_bounded_blocking(cli_std_command(&self.bundled, CliVerb::Stop), STOP_LIMIT)? {
            true => Ok(()),
            false => Err("nimbus stop exited unsuccessfully".to_string()),
        }
    }

    fn processes(&self) -> Result<String, String> {
        let mut cmd = Command::new(PS);
        cmd.args(["-axww", "-o", "pid=,comm="]);
        match run_bounded_output_blocking(cmd, PROBE_LIMIT)? {
            (true, out) => Ok(out),
            (false, _) => Err("ps exited unsuccessfully".to_string()),
        }
    }

    #[cfg(unix)]
    fn signal(&self, pid: u32, sig: Sig) -> Result<(), String> {
        use rustix::process::{kill_process, Pid, Signal};
        let raw = i32::try_from(pid).map_err(|_| format!("pid {pid} is out of range"))?;
        let target = Pid::from_raw(raw).ok_or_else(|| format!("pid {pid} is not a process"))?;
        let signal = match sig {
            Sig::Term => Signal::TERM,
            Sig::Kill => Signal::KILL,
        };
        signal_outcome(kill_process(target, signal))
    }

    #[cfg(not(unix))]
    fn signal(&self, _pid: u32, _sig: Sig) -> Result<(), String> {
        Err("unsupported".to_string())
    }

    fn sleep(&self, d: Duration) {
        std::thread::sleep(d);
    }

    fn cli_version(&self, cli: &Path) -> Option<String> {
        let mut cmd = Command::new(cli);
        cmd.arg("--version").env("NIMBUS_QUIET", "1");
        match run_bounded_output_blocking(cmd, PROBE_LIMIT) {
            Ok((true, out)) => parse_cli_version(&out),
            Ok((false, _)) => None,
            Err(e) => {
                self.log(&format!(
                    "cli-link: version of {} unknown: {e}",
                    cli.display()
                ));
                None
            }
        }
    }

    fn receipt_version(&self) -> Option<String> {
        let [a, b] = self.volumes().map(|v| self.receipt_on(v));
        newest_version(a.as_deref(), b.as_deref())
    }

    fn forget_receipt(&self) -> Result<(), String> {
        let mut failed = Vec::new();
        for volume in self.volumes() {
            if self.receipt_on(volume).is_none() {
                continue;
            }
            let cmd = Self::pkgutil(volume, &["--forget", PKG_RECEIPT_ID]);
            if run_bounded_output_blocking(cmd, PROBE_LIMIT).map(|(ok, _)| ok) != Ok(true) {
                failed.push(volume.map_or_else(|| "/".to_string(), |v| v.display().to_string()));
            }
        }
        if failed.is_empty() {
            Ok(())
        } else {
            Err(format!("pkgutil --forget failed on {}", failed.join(", ")))
        }
    }

    fn log(&self, line: &str) {
        if let Some(file) = &self.log_file {
            append_log_line(file, line);
        }
    }
}

/// Appends `<UTC timestamp> <line>` to `file` (R-LOG), creating its folder. Best effort: a
/// release build has no other log. Also the first-launch step's own fallback record (I1).
pub fn append_log_line(file: &Path, line: &str) {
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
    {
        let _ = writeln!(f, "{} {line}", utc_timestamp(secs));
    }
}

/// `kill(2)`'s result as R-STOP reads it: ESRCH (the process already exited) is success.
#[cfg(unix)]
pub(crate) fn signal_outcome(r: rustix::io::Result<()>) -> Result<(), String> {
    match r {
        Ok(()) | Err(rustix::io::Errno::SRCH) => Ok(()),
        Err(e) => Err(format!("kill failed: {e}")),
    }
}
