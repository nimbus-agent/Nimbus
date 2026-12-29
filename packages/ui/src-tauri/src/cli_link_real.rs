//! The real [`LinkSystem`]: `/bin/ps` (on Linux, `/proc`), `/usr/sbin/pkgutil`, `kill(2)`
//! through rustix, the bundled `nimbus stop`, and the append-only `cli-link.log`. Every program is an absolute path
//! and every run is bounded. Only the first-launch step constructs this; no test reaches a real
//! process through it except the one impossible-pid signal.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use super::{LinkSystem, Sig, StopError};
use crate::cli_link::{
    newest_version, parse_cli_version, parse_pkg_info_version, state_file_pid, utc_timestamp,
    PKG_RECEIPT_ID,
};
use crate::sidecar::{cli_std_command, BundledPaths, CliVerb};
use crate::supervisor_cli::{run_bounded_blocking, run_bounded_output_blocking, STOP_REFUSED_CODE};

#[cfg(not(target_os = "linux"))]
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
    /// The CLI's `gateway.json` in its data folder (`packages/cli/src/paths.ts`).
    pub state_file: PathBuf,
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

    /// The receipt on `volume`. A `pkgutil` that could not run or finish is `Unknown` and
    /// logged: never read as an absent receipt.
    fn receipt_on(&self, volume: Option<&Path>) -> ReceiptProbe {
        let cmd = Self::pkgutil(volume, &["--pkg-info", PKG_RECEIPT_ID]);
        let probe = receipt_probe(run_bounded_output_blocking(cmd, PROBE_LIMIT));
        if let ReceiptProbe::Unknown(e) = &probe {
            self.log(&format!(
                "cli-link: receipt on {} unknown: {e}",
                volume_name(volume)
            ));
        }
        probe
    }
}

fn volume_name(volume: Option<&Path>) -> String {
    volume.map_or_else(|| "/".to_string(), |v| v.display().to_string())
}

/// What one `pkgutil --pkg-info` run says about the receipt on a volume.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ReceiptProbe {
    /// `pkgutil` ran and found no receipt (it exits non-zero).
    Absent,
    /// A receipt, with its `version:` when that parses.
    Present(Option<String>),
    /// `pkgutil` could not run or finish: whether a receipt is there is not known.
    Unknown(String),
}

pub(crate) fn receipt_probe(run: Result<(bool, String), String>) -> ReceiptProbe {
    match run {
        Ok((true, out)) => ReceiptProbe::Present(parse_pkg_info_version(&out)),
        Ok((false, _)) => ReceiptProbe::Absent,
        Err(e) => ReceiptProbe::Unknown(e),
    }
}

/// What the exit code of the bundled `nimbus stop` says; `None` when a signal ended it.
pub(crate) fn stop_result(code: Option<i32>) -> Result<(), StopError> {
    match code {
        Some(0) => Ok(()),
        Some(STOP_REFUSED_CODE) => Err(StopError::Refused),
        _ => Err(StopError::Failed(
            "nimbus stop exited unsuccessfully".to_string(),
        )),
    }
}

impl LinkSystem for RealSystem {
    fn bundled_stop(&self) -> Result<(), StopError> {
        let stop = cli_std_command(&self.bundled, CliVerb::Stop);
        let status = run_bounded_blocking(stop, STOP_LIMIT).map_err(StopError::Failed)?;
        stop_result(status.code())
    }

    fn recorded_gateway_pid(&self) -> Option<u32> {
        state_file_pid(&std::fs::read_to_string(&self.state_file).ok()?)
    }

    /// Linux `ps` prints only a 15-byte `comm`, so each process's executable is read from
    /// `/proc/<pid>/exe` instead, in `ps`'s `<pid> <path>` form.
    #[cfg(target_os = "linux")]
    fn processes(&self) -> Result<String, String> {
        proc_exe_listing(Path::new("/proc"))
    }

    #[cfg(not(target_os = "linux"))]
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
        let [a, b] = self.volumes().map(|v| match self.receipt_on(v) {
            ReceiptProbe::Present(version) => version,
            ReceiptProbe::Absent | ReceiptProbe::Unknown(_) => None,
        });
        newest_version(a.as_deref(), b.as_deref())
    }

    fn forget_receipt(&self) -> Result<(), String> {
        let mut failed = Vec::new();
        for volume in self.volumes() {
            match self.receipt_on(volume) {
                ReceiptProbe::Absent => continue,
                // Not known to be gone, so not reported as forgotten (a probe that timed out).
                ReceiptProbe::Unknown(_) => {
                    failed.push(format!("{} (receipt unknown)", volume_name(volume)));
                    continue;
                }
                ReceiptProbe::Present(_) => {}
            }
            let cmd = Self::pkgutil(volume, &["--forget", PKG_RECEIPT_ID]);
            if run_bounded_output_blocking(cmd, PROBE_LIMIT).map(|(ok, _)| ok) != Ok(true) {
                failed.push(volume_name(volume));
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

/// Appends `<UTC timestamp> <line>` to `file` (R-LOG), creating its folder. Best effort. The
/// link's own record, kept apart from the app log (`app_log.rs`) so it is never rotated away.
/// Also the first-launch step's own fallback record (I1).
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

/// One `<pid> <exe>` line per numeric entry of `proc_root` whose `exe` link can be read (a
/// process of another user, or one that just exited, is skipped). `Err` only when `proc_root`
/// itself cannot be listed.
#[cfg(all(unix, any(target_os = "linux", test)))]
pub(crate) fn proc_exe_listing(proc_root: &Path) -> Result<String, String> {
    let dir = std::fs::read_dir(proc_root)
        .map_err(|e| format!("cannot list {}: {e}", proc_root.display()))?;
    let mut out = String::new();
    for entry in dir.flatten() {
        let name = entry.file_name();
        let Some(pid) = name.to_str().and_then(|n| n.parse::<u32>().ok()) else {
            continue;
        };
        if let Ok(exe) = std::fs::read_link(entry.path().join("exe")) {
            out.push_str(&format!("{pid} {}\n", exe.display()));
        }
    }
    Ok(out)
}

/// `kill(2)`'s result as R-STOP reads it: ESRCH (the process already exited) is success.
#[cfg(unix)]
pub(crate) fn signal_outcome(r: rustix::io::Result<()>) -> Result<(), String> {
    match r {
        Ok(()) | Err(rustix::io::Errno::SRCH) => Ok(()),
        Err(e) => Err(format!("kill failed: {e}")),
    }
}
