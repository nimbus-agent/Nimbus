//! The fake [`LinkSystem`] and fixtures shared by the `cli_link_exec` test modules. Nothing here
//! reaches a real process, a real receipt or the real home folder.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::{LinkPaths, LinkSystem, Sig, StopError};

/// The impossible pid every stop test uses (above any real `pid_max`).
pub const PID: u32 = 2_147_483_640;

/// A `.pkg` wrapper, as `scripts/package-macos-installer.sh` writes it.
pub fn pkg_wrapper(name: &str) -> String {
    format!(
        "#!/bin/sh\nexport NIMBUS_DISTRIBUTION_CHANNEL=pkg\nexport NIMBUS_UPDATER_DISABLE=1\nexec \"${{HOME}}/.local/nimbus/bin/{name}\" \"$@\"\n"
    )
}

/// The head of a 64-bit Mach-O binary.
pub const MACHO: [u8; 8] = [0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01];

/// An XML `Info.plist` with the given identifier and version.
pub fn plist(identifier: &str, version: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\">\n<dict>\n\t<key>CFBundleIdentifier</key>\n\t<string>{identifier}</string>\n\t<key>CFBundleShortVersionString</key>\n\t<string>{version}</string>\n</dict>\n</plist>\n"
    )
}

/// One `ps -axww -o pid=,comm=` line, right-aligned as `ps` prints it.
pub fn ps_line(pid: u32, comm: &Path) -> String {
    format!("{pid:>6} {}\n", comm.display())
}

pub struct FakeSystem {
    /// `ps` results in order; the last one repeats.
    pub ps: RefCell<VecDeque<Result<String, String>>>,
    pub ps_calls: Cell<u32>,
    pub stop_result: Result<(), StopError>,
    pub stops: Cell<u32>,
    /// `gateway.json`'s pid; [`PID`] by default, the pid the stop tests run.
    pub recorded_pid: Option<u32>,
    /// `signal` returns `Err` for this signal.
    pub failing_signal: Option<Sig>,
    pub signals: RefCell<Vec<(u32, Sig)>>,
    pub sleeps: Cell<u32>,
    pub cli: Option<String>,
    pub cli_asked: RefCell<Vec<PathBuf>>,
    pub receipt: Option<String>,
    pub forget_result: Result<(), String>,
    pub forgets: Cell<u32>,
    pub logs: RefCell<Vec<String>>,
}

impl FakeSystem {
    /// `ps` always succeeds with these outputs.
    pub fn new(ps: &[String]) -> Self {
        Self::with_ps(ps.iter().cloned().map(Ok).collect())
    }

    /// `ps` gives these results, failures included.
    pub fn with_ps(ps: Vec<Result<String, String>>) -> Self {
        Self {
            ps: RefCell::new(ps.into_iter().collect()),
            ps_calls: Cell::new(0),
            stop_result: Ok(()),
            stops: Cell::new(0),
            recorded_pid: Some(PID),
            failing_signal: None,
            signals: RefCell::new(Vec::new()),
            sleeps: Cell::new(0),
            cli: None,
            cli_asked: RefCell::new(Vec::new()),
            receipt: None,
            forget_result: Ok(()),
            forgets: Cell::new(0),
            logs: RefCell::new(Vec::new()),
        }
    }

    pub fn signals(&self) -> Vec<(u32, Sig)> {
        self.signals.borrow().clone()
    }

    pub fn logged(&self, needle: &str) -> bool {
        self.logs.borrow().iter().any(|l| l.contains(needle))
    }
}

impl LinkSystem for FakeSystem {
    fn bundled_stop(&self) -> Result<(), StopError> {
        self.stops.set(self.stops.get() + 1);
        self.stop_result.clone()
    }

    fn recorded_gateway_pid(&self) -> Option<u32> {
        self.recorded_pid
    }

    fn processes(&self) -> Result<String, String> {
        self.ps_calls.set(self.ps_calls.get() + 1);
        let mut q = self.ps.borrow_mut();
        let next = if q.len() > 1 {
            q.pop_front()
        } else {
            q.front().cloned()
        };
        next.unwrap_or_else(|| Ok(String::new()))
    }

    fn signal(&self, pid: u32, sig: Sig) -> Result<(), String> {
        self.signals.borrow_mut().push((pid, sig));
        if self.failing_signal == Some(sig) {
            Err(format!("fake {sig:?} failure"))
        } else {
            Ok(())
        }
    }

    fn sleep(&self, _d: Duration) {
        self.sleeps.set(self.sleeps.get() + 1);
    }

    fn cli_version(&self, cli: &Path) -> Option<String> {
        self.cli_asked.borrow_mut().push(cli.to_path_buf());
        self.cli.clone()
    }

    fn receipt_version(&self) -> Option<String> {
        self.receipt.clone()
    }

    fn forget_receipt(&self) -> Result<(), String> {
        self.forgets.set(self.forgets.get() + 1);
        self.forget_result.clone()
    }

    fn log(&self, line: &str) {
        self.logs.borrow_mut().push(line.to_string());
    }
}

/// A fake home with `Applications/Nimbus.app` (our identifier, `version`) holding both
/// executables. The home is canonical, so a probed link target compares equal to the bundle.
pub fn fake_home(t: &Path, version: &str) -> LinkPaths {
    let home = std::fs::canonicalize(t).expect("io");
    let bundle = home.join("Applications").join("Nimbus.app");
    let macos = bundle.join("Contents").join("MacOS");
    std::fs::create_dir_all(&macos).expect("io");
    for name in super::LINK_NAMES {
        std::fs::write(macos.join(name), MACHO).expect("io");
    }
    std::fs::write(
        bundle.join("Contents").join("Info.plist"),
        plist(crate::cli_link::APP_BUNDLE_ID, version),
    )
    .expect("io");
    LinkPaths::new(&home, &bundle)
}

/// Writes the two `.pkg` wrappers into `~/.local/bin`.
pub fn write_pkg_wrappers(paths: &LinkPaths) {
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    for name in super::LINK_NAMES {
        std::fs::write(paths.local_bin.join(name), pkg_wrapper(name)).expect("io");
    }
}

/// The `.pkg` payload: `<pkg_root>/bin/{nimbus,nimbus-gateway,vec0.dylib,libsqlite3.dylib}` and
/// `<local_bin>/uninstall-nimbus`.
pub fn write_pkg_payload(paths: &LinkPaths) {
    let bin = paths.pkg_root.join("bin");
    std::fs::create_dir_all(&bin).expect("io");
    for f in ["nimbus", "nimbus-gateway", "vec0.dylib", "libsqlite3.dylib"] {
        std::fs::write(bin.join(f), b"payload").expect("io");
    }
    std::fs::create_dir_all(&paths.local_bin).expect("io");
    std::fs::write(paths.local_bin.join("uninstall-nimbus"), b"#!/bin/sh\n").expect("io");
}
