//! Phase 9 slice 3e: how the Linux desktop AppImage takes over `<HOME>/.local/bin` on launch.
//!
//! The AppImage can be anywhere, and its FUSE mount lasts only while it runs, so `~/.local/bin`
//! gets no symlink into it. Instead `nimbus` becomes a small `sh` wrapper that runs
//! `<AppImage> --cli "$@"` ([`wrapper_text`]); `appimage_cli` then runs the CLI from a cached
//! copy. `nimbus-gateway` gets no wrapper: the CLI the wrapper runs names its own gateway.
//!
//! The decisions here are pure: what each `~/.local/bin` entry is ([`classify_linux_entry`]) and
//! the resulting [`LinuxPlan`]. The rule order and the refusal text are the macOS step's
//! (`cli_link.rs`), so both apps agree on what may be replaced.

use std::cmp::Ordering;
use std::path::{Path, PathBuf};

use crate::cli_link::{newest_version, EntryProbe, LINK_NAMES};
use crate::supervisor::compare_versions;

/// The wrapper's second line, byte for byte. `install.sh` matches it (`grep -qxF`) to refuse an
/// install over the desktop app; the `1` is the wrapper format, not the app version.
pub const WRAPPER_MARKER: &str = "# nimbus-desktop-appimage-cli 1";
/// The wrapper line that records the app version that wrote it.
const VERSION_PREFIX: &str = "# version: ";
/// The wrapper line that names the AppImage, single-quoted for `sh`.
const APPIMAGE_PREFIX: &str = "APPIMAGE_PATH=";
/// ELF's magic: install.sh's binaries.
const ELF_MAGIC: [u8; 4] = [0x7f, b'E', b'L', b'F'];
/// The files install.sh puts in `<HOME>/.local/bin` beside `nimbus`, removed with its CLI.
pub const SCRIPT_FILES: [&str; 3] = ["nimbus-gateway", "nimbus-sandbox-helper", "vec0.so"];

/// `s` as one `sh` single-quoted word: each `'` becomes `'\''`.
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// The reverse of [`sh_quote`]; `None` for anything it would not have written.
fn sh_unquote(s: &str) -> Option<String> {
    let inner = s.strip_prefix('\'')?.strip_suffix('\'')?;
    // Every `'` inside must be part of an escaped `'\''`.
    if inner.replace(r"'\''", "").contains('\'') {
        return None;
    }
    Some(inner.replace(r"'\''", "'"))
}

/// The `~/.local/bin/nimbus` wrapper for the AppImage at `appimage`, written by app `version`.
/// `None` when the path cannot be written into one line of the script (not UTF-8, or a newline).
pub fn wrapper_text(appimage: &Path, version: &str) -> Option<String> {
    let path = appimage.to_str()?;
    if path.contains(['\n', '\r']) || version.contains(['\n', '\r']) {
        return None;
    }
    Some(format!(
        "#!/bin/sh\n\
         {WRAPPER_MARKER}\n\
         {VERSION_PREFIX}{version}\n\
         # Written by the Nimbus desktop app. It runs the nimbus command inside the AppImage below.\n\
         {APPIMAGE_PREFIX}{}\n\
         if [ ! -f \"$APPIMAGE_PATH\" ]; then\n  \
           echo \"nimbus: the Nimbus app is no longer at $APPIMAGE_PATH. Open Nimbus once from where it is now, and this command follows it.\" >&2\n  \
           exit 127\n\
         fi\n\
         exec \"$APPIMAGE_PATH\" --cli \"$@\"\n",
        sh_quote(path)
    ))
}

/// What a wrapper records.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrapperInfo {
    pub appimage: PathBuf,
    pub version: String,
}

/// Reads a wrapper back: the marker as line 2, then the version and AppImage lines.
pub fn parse_wrapper(text: &str) -> Option<WrapperInfo> {
    let mut lines = text.lines();
    if lines.next()? != "#!/bin/sh" || lines.next()? != WRAPPER_MARKER {
        return None;
    }
    let version = lines.next()?.strip_prefix(VERSION_PREFIX)?.to_string();
    let quoted = lines.find_map(|l| l.strip_prefix(APPIMAGE_PREFIX))?;
    Some(WrapperInfo {
        appimage: PathBuf::from(sh_unquote(quoted)?),
        version,
    })
}

/// What a `~/.local/bin` entry is on Linux.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinuxEntry {
    Absent,
    /// This app's wrapper (only ever at `nimbus`).
    Wrapper(WrapperInfo),
    /// An install.sh ELF binary, beside its sibling.
    ScriptBinary,
    Foreign,
}

/// Classifies `<HOME>/.local/bin/<name>`. A symlink is never ours: neither this app nor
/// install.sh writes one there on Linux.
pub fn classify_linux_entry(name: &str, probe: Option<&EntryProbe>) -> LinuxEntry {
    let Some(probe) = probe else {
        return LinuxEntry::Absent;
    };
    if probe.is_symlink || !probe.is_file {
        return LinuxEntry::Foreign;
    }
    if name == LINK_NAMES[1] {
        if let Some(info) = parse_wrapper(&String::from_utf8_lossy(&probe.head)) {
            return LinuxEntry::Wrapper(info);
        }
    }
    if probe.sibling_is_file && probe.head.starts_with(&ELF_MAGIC) {
        LinuxEntry::ScriptBinary
    } else {
        LinuxEntry::Foreign
    }
}

/// Everything [`plan_linux_link`] decides from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinuxFacts {
    /// The running AppImage (canonical `$APPIMAGE`); `None` when this is not an AppImage.
    pub appimage: Option<PathBuf>,
    pub nimbus: LinuxEntry,
    pub gateway: LinuxEntry,
    pub app_version: String,
    /// What an install.sh `nimbus --version` printed (asked only for a `ScriptBinary`).
    pub headless_cli_version: Option<String>,
    /// The AppImage another app's wrapper names is still a regular file.
    pub wrapper_target_exists: bool,
    /// Each `rc_targets` entry, in order, with whether it already has the PATH marker.
    pub rc_markers: Vec<(&'static str, bool)>,
}

/// The side effects of a link, in `execute`'s order: stop, PATH, wrapper, removals.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinuxSteps {
    pub stop_headless: bool,
    /// Remove [`SCRIPT_FILES`] after the wrapper is in place.
    pub remove_script_files: bool,
    pub path_targets: Vec<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinuxPlan {
    /// A `.deb`/`.rpm` install (or a dev run): its CLI is on PATH already.
    NotAppImage,
    UpToDate {
        path_targets: Vec<&'static str>,
    },
    LeaveForeign(&'static str),
    LeaveNewerApp {
        appimage: PathBuf,
        version: String,
    },
    Refuse {
        installed: String,
    },
    Link(LinuxSteps),
}

/// The rules, in the macOS order: AppImage, foreign, up to date, newer app, newer headless, link.
pub fn plan_linux_link(f: &LinuxFacts) -> LinuxPlan {
    let Some(current) = &f.appimage else {
        return LinuxPlan::NotAppImage;
    };
    let entries = [(LINK_NAMES[0], &f.gateway), (LINK_NAMES[1], &f.nimbus)];
    if let Some((name, _)) = entries.iter().find(|(_, e)| **e == LinuxEntry::Foreign) {
        return LinuxPlan::LeaveForeign(name);
    }
    let path_targets: Vec<&'static str> = f
        .rc_markers
        .iter()
        .filter(|(_, marked)| !marked)
        .map(|(name, _)| *name)
        .collect();
    let script = entries.iter().any(|(_, e)| **e == LinuxEntry::ScriptBinary);
    if let LinuxEntry::Wrapper(w) = &f.nimbus {
        // Same AppImage, written by this version, and nothing of install.sh left: done. The
        // version is checked so an AppImage updated in place rewrites its recorded version.
        if w.appimage == *current && w.version == f.app_version && !script {
            return LinuxPlan::UpToDate { path_targets };
        }
        if w.appimage != *current
            && f.wrapper_target_exists
            && compare_versions(&w.version, &f.app_version) == Some(Ordering::Greater)
        {
            return LinuxPlan::LeaveNewerApp {
                appimage: w.appimage.clone(),
                version: w.version.clone(),
            };
        }
    }
    if let Some(installed) = newest_version(f.headless_cli_version.as_deref(), None) {
        if compare_versions(&installed, &f.app_version) == Some(Ordering::Greater) {
            return LinuxPlan::Refuse { installed };
        }
    }
    LinuxPlan::Link(LinuxSteps {
        stop_headless: script,
        remove_script_files: script,
        path_targets,
    })
}

#[cfg(test)]
#[path = "appimage_link_tests.rs"]
mod tests;
