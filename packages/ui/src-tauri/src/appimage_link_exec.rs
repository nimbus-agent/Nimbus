//! Phase 9 slice 3e: the side effects of the Linux AppImage's launch step, behind the macOS
//! step's [`LinkSystem`] seam (`cli_link_exec.rs`), whose stop (R-STOP), PATH block (R-PATH),
//! removal and log helpers it reuses.
//!
//! [`gather_linux_facts`] observes `<HOME>/.local/bin` (only an install.sh `nimbus` is run, for
//! its version); [`execute_linux`] stops an install.sh gateway, writes the PATH blocks, swaps in
//! the wrapper atomically and removes install.sh's other files; [`evaluate_linux`] plans, logs
//! and executes.

use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use crate::appimage_link::{
    classify_linux_entry, plan_linux_link, wrapper_text, LinuxEntry, LinuxFacts, LinuxPlan,
    LinuxSteps, SCRIPT_FILES,
};
use crate::cli_link::{
    followed_is_file, probe_link_target, refusal_message, sibling_name, version_parses, EntryProbe,
    LINK_NAMES,
};
use crate::cli_link_exec::{
    rc_markers, read_head_n, remove_known_file, stop_headless, write_path_blocks, LinkPaths,
    LinkSystem,
};

/// Enough of a file to read a wrapper whose AppImage path is as long as Linux allows.
const WRAPPER_HEAD_BYTES: u64 = 8192;

/// The paths the step touches: the home's `.local/bin` and the running AppImage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinuxPaths {
    /// The macOS step's paths; only `home` and `local_bin` are used here (the PATH writer and
    /// the headless gateway exes, whose `.local/nimbus` member never exists on Linux).
    pub link: LinkPaths,
    /// The canonical `$APPIMAGE`; `None` when this is not an AppImage.
    pub appimage: Option<PathBuf>,
}

impl LinuxPaths {
    pub fn new(home: &Path, appimage: Option<&Path>) -> Self {
        Self {
            link: LinkPaths::new(home, appimage.unwrap_or(home)),
            appimage: appimage.map(Path::to_path_buf),
        }
    }

    fn entry(&self, name: &str) -> PathBuf {
        self.link.local_bin.join(name)
    }

    fn temp_wrapper(&self) -> PathBuf {
        self.link.local_bin.join(".nimbus.nimbus-link")
    }
}

/// Observes one entry without executing it; a regular file has its first 8 KiB read.
fn probe(path: &Path, sibling: &Path) -> Option<EntryProbe> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    let is_symlink = meta.file_type().is_symlink();
    let head = if !is_symlink && meta.is_file() {
        read_head_n(path, WRAPPER_HEAD_BYTES)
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

fn classify_at(paths: &LinuxPaths, name: &str) -> LinuxEntry {
    let sibling = paths.entry(sibling_name(name).unwrap_or(name));
    classify_linux_entry(name, probe(&paths.entry(name), &sibling).as_ref())
}

/// The facts [`plan_linux_link`] decides from. Nothing is observed for a non-AppImage, which
/// is never linked.
pub fn gather_linux_facts(
    sys: &dyn LinkSystem,
    paths: &LinuxPaths,
    app_version: &str,
    shell: Option<&str>,
) -> LinuxFacts {
    let empty = || LinuxFacts {
        appimage: None,
        nimbus: LinuxEntry::Absent,
        gateway: LinuxEntry::Absent,
        app_version: app_version.to_string(),
        headless_cli_version: None,
        wrapper_target_exists: false,
        rc_markers: Vec::new(),
    };
    if paths.appimage.is_none() {
        return empty();
    }
    let gateway = classify_at(paths, LINK_NAMES[0]);
    let nimbus = classify_at(paths, LINK_NAMES[1]);
    let headless_cli_version = if nimbus == LinuxEntry::ScriptBinary {
        sys.cli_version(&paths.entry(LINK_NAMES[1]))
    } else {
        None
    };
    let wrapper_target_exists = match &nimbus {
        LinuxEntry::Wrapper(w) => followed_is_file(&w.appimage),
        _ => false,
    };
    LinuxFacts {
        appimage: paths.appimage.clone(),
        nimbus,
        gateway,
        headless_cli_version,
        wrapper_target_exists,
        rc_markers: rc_markers(&paths.link.home, shell),
        ..empty()
    }
}

/// Runs a `Link` plan: stop, PATH, wrapper, removals. A cut before the wrapper is retried on the
/// next launch; the marker keeps one PATH block. The caller logs an `Err`.
pub fn execute_linux(
    sys: &dyn LinkSystem,
    paths: &LinuxPaths,
    app_version: &str,
    steps: &LinuxSteps,
) -> Result<(), String> {
    if cfg!(not(unix)) {
        return Err("unsupported".to_string());
    }
    let appimage = paths
        .appimage
        .as_deref()
        .ok_or_else(|| "not an AppImage".to_string())?;
    let text = wrapper_text(appimage, app_version).ok_or_else(|| {
        format!(
            "the AppImage path {} cannot be written into a script",
            appimage.display()
        )
    })?;
    if steps.stop_headless {
        stop_headless(sys, &paths.link.headless_gateway_exes())?;
    }
    write_path_blocks(sys, &paths.link, &steps.path_targets);
    write_wrapper(paths, &text)?;
    sys.log(&format!(
        "cli-link: {} now runs {} --cli",
        paths.entry(LINK_NAMES[1]).display(),
        appimage.display()
    ));
    if steps.remove_script_files {
        for name in SCRIPT_FILES {
            remove_known_file(sys, &paths.entry(name));
        }
    }
    Ok(())
}

/// Writes `.nimbus.nimbus-link` (0755) and renames it over `nimbus`, so `nimbus` is never absent
/// or half-written. A stale temp file is replaced.
fn write_wrapper(paths: &LinuxPaths, text: &str) -> Result<(), String> {
    let fail = |what: &str, p: &Path, e: std::io::Error| format!("{what} {}: {e}", p.display());
    let dir = &paths.link.local_bin;
    std::fs::create_dir_all(dir).map_err(|e| fail("cannot create", dir, e))?;
    let tmp = paths.temp_wrapper();
    // The name is ours: a stale file, or an empty folder, from an earlier run is removed.
    let stale_dir = std::fs::symlink_metadata(&tmp).is_ok_and(|m| m.is_dir());
    let removed = if stale_dir {
        std::fs::remove_dir(&tmp)
    } else {
        std::fs::remove_file(&tmp)
    };
    match removed {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            return Err(fail("cannot remove", &tmp, e));
        }
        _ => {}
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o755);
    let mut f = options
        .open(&tmp)
        .map_err(|e| fail("cannot create", &tmp, e))?;
    f.write_all(text.as_bytes())
        .and_then(|()| set_executable(&f))
        .and_then(|()| f.sync_all())
        .map_err(|e| fail("cannot write", &tmp, e))?;
    drop(f);
    let entry = paths.entry(LINK_NAMES[1]);
    std::fs::rename(&tmp, &entry).map_err(|e| fail("cannot replace", &entry, e))
}

/// 0755 whatever the umask, which `mode` at creation is subject to.
#[cfg(unix)]
fn set_executable(f: &std::fs::File) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    f.set_permissions(std::fs::Permissions::from_mode(0o755))
}

#[cfg(not(unix))]
fn set_executable(_f: &std::fs::File) -> std::io::Result<()> {
    Ok(())
}

/// The `cli-link.log` line for a plan; `None` for `Link`, whose execution logs what it did, and
/// for `NotAppImage`.
pub fn linux_plan_line(plan: &LinuxPlan, paths: &LinuxPaths, app_version: &str) -> Option<String> {
    Some(match plan {
        // A `.deb`/`.rpm` app has nothing to do here on any launch: nothing is written.
        LinuxPlan::NotAppImage => return None,
        LinuxPlan::UpToDate { .. } => "cli-link: up to date".to_string(),
        LinuxPlan::LeaveForeign(name) => format!(
            "cli-link: left {} alone: not a Nimbus install file",
            paths.entry(name).display()
        ),
        LinuxPlan::LeaveNewerApp { appimage, version } => format!(
            "cli-link: left {} to the newer {} (v{version})",
            paths.entry(LINK_NAMES[1]).display(),
            appimage.display()
        ),
        LinuxPlan::Refuse { installed } => format!(
            "cli-link: refused: {}",
            refusal_message(installed, app_version)
        ),
        LinuxPlan::Link(_) => return None,
    })
}

/// The plan, and the result of executing it (`Some` only for `Link`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinuxEvaluated {
    pub plan: LinuxPlan,
    pub executed: Option<Result<(), String>>,
}

/// Gathers, plans, logs, and carries out a `Link` (or an `UpToDate` plan's missing PATH
/// blocks). Blocking: it may stop a gateway (R-STOP).
pub fn evaluate_linux(
    sys: &dyn LinkSystem,
    paths: &LinuxPaths,
    app_version: &str,
    shell: Option<&str>,
) -> LinuxEvaluated {
    if !version_parses(app_version) {
        sys.log(&format!(
            "cli-link: app version {app_version} does not parse; no version is compared"
        ));
    }
    let plan = plan_linux_link(&gather_linux_facts(sys, paths, app_version, shell));
    if let Some(line) = linux_plan_line(&plan, paths, app_version) {
        sys.log(&line);
    }
    let executed = match &plan {
        LinuxPlan::Link(steps) => {
            let result = execute_linux(sys, paths, app_version, steps);
            if let Err(e) = &result {
                sys.log(&format!("cli-link: failed: {e}"));
            }
            Some(result)
        }
        LinuxPlan::UpToDate { path_targets } => {
            write_path_blocks(sys, &paths.link, path_targets);
            None
        }
        _ => None,
    };
    LinuxEvaluated { plan, executed }
}

#[cfg(test)]
#[path = "appimage_link_exec_tests.rs"]
mod tests;
