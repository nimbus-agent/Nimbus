//! Phase 9 slice 3d: the side effects of the macOS first-launch step, behind one seam.
//!
//! [`gather_facts`] observes `<HOME>/.local/bin` (no file is executed to identify it), and
//! [`execute`] carries out a [`LinkSteps`]: stop the headless gateway (R-STOP), write the PATH
//! blocks (R-PATH), swap the links atomically, remove only files known to be ours (R-CLEANUP),
//! forget the receipt (R-RECEIPT), and log each action (R-LOG). Every process,
//! signal, receipt and log write goes through [`LinkSystem`]; every path is built from the
//! injected [`LinkPaths`], never from the environment.

use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::cli_link::{
    bundle_of_exe, classify_entry, followed_is_file, has_marker, path_block, probe_link_target,
    rc_targets, sibling_name, BundleInfo, Cleanup, EntryKind, EntryProbe, LinkFacts, LinkSteps,
    LinkTarget, Location, LINK_NAMES, PKG_RECEIPT_ID, RC_CANDIDATES,
};

#[path = "cli_link_real.rs"]
mod real;
#[cfg(target_os = "linux")]
pub(crate) use real::proc_exe_listing;
pub use real::{append_log_line, RealSystem};

#[path = "cli_link_stop.rs"]
mod stop;
pub use stop::stop_headless;

/// How much of a regular file R-IDENTIFY reads.
const HEAD_BYTES: u64 = 512;
/// The `.pkg` payload under `<pkg_root>/bin` (R-CLEANUP).
const PKG_PAYLOAD_FILES: [&str; 4] = ["nimbus", "nimbus-gateway", "vec0.dylib", "libsqlite3.dylib"];
/// The `.pkg` uninstaller in `<HOME>/.local/bin`.
const PKG_UNINSTALLER: &str = "uninstall-nimbus";
/// What install.sh puts beside its binaries in `<HOME>/.local/bin`.
const SCRIPT_EXTRAS: [&str; 2] = ["vec0.dylib", "libsqlite3.dylib"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sig {
    Term,
    Kill,
}

/// Why the bundled `nimbus stop` did not stop the gateway.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StopError {
    /// The gateway goes on working: an approved infrastructure change runs.
    Refused,
    Failed(String),
}

/// Every side effect outside the file system under [`LinkPaths`].
pub trait LinkSystem {
    /// The bundled `nimbus stop`, bounded. It stops the gateway `gateway.json` names, so it runs
    /// only when that pid is one of the headless gateways being stopped.
    fn bundled_stop(&self) -> Result<(), StopError>;
    /// The pid the data folder's `gateway.json` records, if it is readable.
    fn recorded_gateway_pid(&self) -> Option<u32>;
    /// The raw stdout of `ps -axww -o pid=,comm=`.
    fn processes(&self) -> Result<String, String>;
    /// Sends `sig` to `pid`; a process that already exited is `Ok`.
    fn signal(&self, pid: u32, sig: Sig) -> Result<(), String>;
    fn sleep(&self, d: Duration);
    /// The version `cli --version` prints, bounded; `None` when it cannot be read.
    fn cli_version(&self, cli: &Path) -> Option<String>;
    /// The newer of the receipt's versions on the two volumes (R-RECEIPT).
    fn receipt_version(&self) -> Option<String>;
    /// Forgets the receipt on every volume that has it.
    fn forget_receipt(&self) -> Result<(), String>;
    /// Appends one line to `cli-link.log`.
    fn log(&self, line: &str);
}

/// The paths the step touches, all derived from the injected home and the running bundle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkPaths {
    pub home: PathBuf,
    /// `<home>/.local/bin`.
    pub local_bin: PathBuf,
    /// `<home>/.local/nimbus`, the `.pkg`'s own folder.
    pub pkg_root: PathBuf,
    /// The running (canonical) `X.app`.
    pub bundle: PathBuf,
}

impl LinkPaths {
    pub fn new(home: &Path, bundle: &Path) -> Self {
        let local = home.join(".local");
        Self {
            home: home.to_path_buf(),
            local_bin: local.join("bin"),
            pkg_root: local.join("nimbus"),
            bundle: bundle.to_path_buf(),
        }
    }

    /// R-STOP's headless gateway exes: `<local_bin>/nimbus-gateway` and
    /// `<pkg_root>/bin/nimbus-gateway`, each literal and with its directory canonicalized,
    /// without duplicates.
    pub fn headless_gateway_exes(&self) -> Vec<PathBuf> {
        let gw = LINK_NAMES[0];
        let mut out: Vec<PathBuf> = Vec::new();
        for dir in [self.local_bin.clone(), self.pkg_root.join("bin")] {
            let canonical = std::fs::canonicalize(&dir).ok().map(|d| d.join(gw));
            for exe in std::iter::once(dir.join(gw)).chain(canonical) {
                if !out.contains(&exe) {
                    out.push(exe);
                }
            }
        }
        out
    }

    fn entry(&self, name: &str) -> PathBuf {
        self.local_bin.join(name)
    }

    fn temp_link(&self, name: &str) -> PathBuf {
        self.local_bin.join(format!(".{name}.nimbus-link"))
    }

    fn bundle_exe(&self, name: &str) -> PathBuf {
        self.bundle.join("Contents").join("MacOS").join(name)
    }
}

/// Observes one `~/.local/bin` entry without executing it. `None` when it does not exist
/// (`symlink_metadata` fails). Only a regular file that is not a symlink has its first 512 bytes
/// read; `sibling` is FOLLOWED (I2).
pub fn probe_entry(path: &Path, sibling: &Path) -> Option<EntryProbe> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    let is_symlink = meta.file_type().is_symlink();
    let head = if !is_symlink && meta.is_file() {
        read_head(path)
    } else {
        Vec::new()
    };
    Some(EntryProbe {
        is_symlink,
        link: probe_link_target(path),
        is_file: followed_is_file(path),
        head,
        sibling_is_file: followed_is_file(sibling),
    })
}

fn read_head(path: &Path) -> Vec<u8> {
    read_head_n(path, HEAD_BYTES)
}

/// At most the first `n` bytes of `path`; empty when it cannot be read.
pub(crate) fn read_head_n(path: &Path, n: u64) -> Vec<u8> {
    let mut buf = Vec::new();
    if let Ok(f) = std::fs::File::open(path) {
        let _ = f.take(n).read_to_end(&mut buf);
    }
    buf
}

/// What a live link's bundle says about itself (review I8: each entry reads its OWN bundle).
fn bundle_info(link: &LinkTarget) -> Option<BundleInfo> {
    if link.dangling {
        return None;
    }
    let bundle = bundle_of_exe(&link.path)?;
    let xml = std::fs::read_to_string(bundle.join("Contents").join("Info.plist")).ok()?;
    Some(BundleInfo::from_plist(&xml))
}

fn classify_at(paths: &LinkPaths, name: &str) -> EntryKind {
    let sibling = paths.entry(sibling_name(name).unwrap_or(name));
    let probe = probe_entry(&paths.entry(name), &sibling);
    let info = probe
        .as_ref()
        .and_then(|p| p.link.as_ref())
        .and_then(bundle_info);
    classify_entry(name, probe.as_ref(), info.as_ref())
}

/// The facts [`crate::cli_link::plan_cli_link`] decides from. `shell` is the user's `$SHELL`
/// (read by the caller) for the PATH rule. The CLI is run (bounded, by the seam) only when the
/// `nimbus` entry is itself a `PkgWrapper` or `ScriptBinary`; the CLI and the receipt are
/// probed only for an installed app, since nothing else is decided for any other location.
pub fn gather_facts(
    sys: &dyn LinkSystem,
    paths: &LinkPaths,
    location: Location,
    app_version: &str,
    shell: Option<&str>,
) -> LinkFacts {
    let gateway = classify_at(paths, LINK_NAMES[0]);
    let nimbus = classify_at(paths, LINK_NAMES[1]);
    let installed = location == Location::Installed;
    let headless = matches!(nimbus, EntryKind::PkgWrapper | EntryKind::ScriptBinary);
    let headless_cli_version = if installed && headless {
        sys.cli_version(&paths.entry(LINK_NAMES[1]))
    } else {
        None
    };
    let receipt_version = if installed {
        sys.receipt_version()
    } else {
        None
    };
    let pkg_payload_present =
        std::fs::symlink_metadata(paths.pkg_root.join("bin").join(LINK_NAMES[1])).is_ok();
    LinkFacts {
        location,
        nimbus,
        gateway,
        current_bundle: paths.bundle.clone(),
        app_version: app_version.to_string(),
        receipt_version,
        headless_cli_version,
        pkg_payload_present,
        rc_markers: rc_markers(&paths.home, shell),
    }
}

pub(crate) fn rc_markers(home: &Path, shell: Option<&str>) -> Vec<(&'static str, bool)> {
    let existing: Vec<&str> = RC_CANDIDATES
        .into_iter()
        .filter(|c| home.join(c).exists())
        .collect();
    rc_targets(&existing, shell)
        .into_iter()
        .map(|t| {
            let text = std::fs::read_to_string(home.join(t)).unwrap_or_default();
            (t, has_marker(&text))
        })
        .collect()
}

/// Runs a `Link` plan: stop, PATH, links, removals, receipt (a cut before the links is retried
/// next launch; the marker keeps one block). The caller logs an `Err`. Unix only (macOS links).
pub fn execute(sys: &dyn LinkSystem, paths: &LinkPaths, steps: &LinkSteps) -> Result<(), String> {
    if cfg!(not(unix)) {
        return Err("unsupported".to_string());
    }
    if steps.stop_headless {
        stop_headless(sys, &paths.headless_gateway_exes())?;
    }
    write_path_blocks(sys, paths, &steps.path_targets);
    link_both(paths)?;
    sys.log(&format!(
        "cli-link: linked {} and {} to {}",
        paths.entry(LINK_NAMES[1]).display(),
        paths.entry(LINK_NAMES[0]).display(),
        paths.bundle.display()
    ));
    run_cleanup(sys, paths, &steps.cleanup);
    Ok(())
}

/// Each link is made as `.<name>.nimbus-link` and renamed over `<name>`, gateway first, so the
/// swap is atomic and `nimbus` is never absent. A stale temp link is removed first (I11).
fn link_both(paths: &LinkPaths) -> Result<(), String> {
    let fail = |what: &str, p: &Path, e: std::io::Error| format!("{what} {}: {e}", p.display());
    std::fs::create_dir_all(&paths.local_bin)
        .map_err(|e| fail("cannot create", &paths.local_bin, e))?;
    for name in LINK_NAMES {
        let tmp = paths.temp_link(name);
        match std::fs::remove_file(&tmp) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                return Err(fail("cannot remove", &tmp, e));
            }
            _ => {}
        }
        symlink(paths.bundle_exe(name), &tmp).map_err(|e| fail("cannot create", &tmp, e))?;
        let entry = paths.entry(name);
        std::fs::rename(&tmp, &entry).map_err(|e| fail("cannot replace", &entry, e))?;
    }
    Ok(())
}

/// Never reached: `execute` refuses off unix before linking.
#[cfg(not(unix))]
fn symlink<P, Q>(_original: P, _link: Q) -> std::io::Result<()> {
    Err(std::io::ErrorKind::Unsupported.into())
}

/// R-CLEANUP after the links, then R-RECEIPT. Deletes only the named files and, when empty,
/// the `.pkg`'s two folders; nothing is removed recursively. A failure is logged and the rest
/// still runs. Also the `UpToDate` plan's cleanup (M2).
pub fn run_cleanup(sys: &dyn LinkSystem, paths: &LinkPaths, cleanup: &Cleanup) {
    if cleanup.remove_pkg_payload {
        let bin = paths.pkg_root.join("bin");
        for f in PKG_PAYLOAD_FILES {
            remove_known_file(sys, &bin.join(f));
        }
        remove_known_file(sys, &paths.entry(PKG_UNINSTALLER));
        // `remove_dir` removes only an empty folder: a user's own file keeps both.
        remove_empty_dir(sys, &bin);
        remove_empty_dir(sys, &paths.pkg_root);
    }
    if cleanup.remove_script_extras {
        for f in SCRIPT_EXTRAS {
            remove_known_file(sys, &paths.entry(f));
        }
    }
    if cleanup.forget_receipt {
        match sys.forget_receipt() {
            Ok(()) => sys.log(&format!("cli-link: receipt {PKG_RECEIPT_ID} forgotten")),
            Err(e) => sys.log(&format!(
                "cli-link: receipt {PKG_RECEIPT_ID} not forgotten: {e}"
            )),
        }
    }
}

/// Removes one named file (or link); a missing one is fine and a folder is never touched.
pub(crate) fn remove_known_file(sys: &dyn LinkSystem, path: &Path) {
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => sys.log(&format!(
            "cli-link: left {} alone: a folder",
            path.display()
        )),
        Ok(_) => match std::fs::remove_file(path) {
            Ok(()) => sys.log(&format!("cli-link: removed {}", path.display())),
            Err(e) => sys.log(&format!("cli-link: cannot remove {}: {e}", path.display())),
        },
        Err(_) => {}
    }
}

/// Removes `dir` only when it is empty (`remove_dir` refuses otherwise); logs a removal.
fn remove_empty_dir(sys: &dyn LinkSystem, dir: &Path) {
    if std::fs::remove_dir(dir).is_ok() {
        sys.log(&format!("cli-link: removed {}", dir.display()));
    }
}

/// R-PATH: appends the block to exactly `targets` (names under the home), creating a missing
/// file. The marker is re-checked right before each append, so a repeat never doubles it.
pub fn write_path_blocks(sys: &dyn LinkSystem, paths: &LinkPaths, targets: &[&str]) {
    let block = path_block(&paths.local_bin);
    for t in targets {
        let file = paths.home.join(t);
        match append_block(&file, &block) {
            Ok(true) => sys.log(&format!("cli-link: PATH block added to {}", file.display())),
            Ok(false) => {}
            Err(e) => sys.log(&format!(
                "cli-link: PATH block not added to {}: {e}",
                file.display()
            )),
        }
    }
}

fn append_block(file: &Path, block: &str) -> std::io::Result<bool> {
    let text = match std::fs::read_to_string(file) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e),
    };
    if has_marker(&text) {
        return Ok(false);
    }
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)?;
    // install.sh's `printf "\n%s\n"`.
    f.write_all(format!("\n{block}\n").as_bytes())?;
    Ok(true)
}

#[cfg(test)]
#[path = "cli_link_exec_fake.rs"]
pub(crate) mod fake;

#[cfg(test)]
use crate::cli_link::test_util;

#[cfg(test)]
#[path = "cli_link_exec_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "cli_link_exec_files_tests.rs"]
mod files_tests;

#[cfg(test)]
#[path = "cli_link_exec_fs_tests.rs"]
mod fs_tests;
